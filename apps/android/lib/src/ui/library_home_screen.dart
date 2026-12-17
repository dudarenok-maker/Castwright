import 'dart:async';

import 'package:flutter/material.dart';

import '../data/companion_runtime.dart';
import '../domain/home_shelf.dart';
import '../domain/library_load.dart';
import '../domain/library_tree.dart';
import '../domain/listen_progress.dart';
import '../domain/paired_server.dart';
import '../domain/window_size.dart';
import 'adaptive_library_shell.dart';
import 'app_settings_screen.dart';
import 'library_pane.dart';
import 'player_screen.dart';

/// Post-pairing home: a cover-art library grouped into author → series
/// sections, with a search/filter, per-book download (with progress) +
/// update-available badge, and tap-to-open the player.
class LibraryHomeScreen extends StatefulWidget {
  const LibraryHomeScreen({
    super.key,
    required this.runtime,
    required this.server,
    required this.onUnpair,
    this.demoMode = false,
  });

  final CompanionRuntime runtime;
  final PairedServer server;
  final Future<void> Function() onUnpair;
  final bool demoMode;

  @override
  State<LibraryHomeScreen> createState() => _LibraryHomeScreenState();
}

class _LibraryHomeScreenState extends State<LibraryHomeScreen> {
  List<LibraryBook> _books = [];
  List<ShelfBook> _continue = []; // app-14: in-progress, most-recent first
  final Map<String, String> _covers = {}; // bookId -> thumb path
  final Map<String, String> _coverUrls = {}; // bookId -> last coverUrl loaded
  final Map<String, String> _progress = {}; // bookId -> "done/total"
  final Map<String, double> _totalSec = {}; // bookId -> total duration (s)
  final Map<String, double> _listened = {}; // bookId -> listened fraction (0..1)
  final Set<String> _collapsed = {}; // collapsed author/series section keys
  String _query = '';
  bool _loading = true;
  bool _offline = false;
  bool _connecting = false; // background server probe in flight
  String? _error;

  /// Single source of truth for which book the detail pane shows (app-21).
  final ActiveBook _activeBook = ActiveBook();

  @override
  void initState() {
    super.initState();
    // #5535: reclaim finished chapters at launch, even offline. Never inside _refresh:
    // _download refreshes straight after its own (just-downloaded-protected) pass.
    // A pass that reclaims audio (this one, or an auto-sync pass later) re-reads the
    // tiles: a reclaimed book must offer Download, not Update/Remove.
    _reclaimedSub = widget.runtime.storageReclaimed.listen((_) {
      if (mounted) _refresh();
    });
    unawaited(widget.runtime.enforceStorageCap().catchError((_) {}));
    _refresh();
  }

  StreamSubscription<void>? _reclaimedSub;

  /// Bumped by every [_refresh]: a superseded refresh (one that read local state
  /// before a newer one started) applies nothing, so it cannot overwrite the newer
  /// result, e.g. with a pre-reclaim list and a false Offline chip.
  int _refreshGen = 0;

  @override
  void dispose() {
    _reclaimedSub?.cancel();
    _activeBook.dispose();
    super.dispose();
  }

  /// Local-first: paint the downloaded library immediately, then reconcile with
  /// the server in the background. A connection failure never blocks the user —
  /// they stay on the local library with an "Offline" retry chip. The state
  /// machine lives in [loadLibraryLocalFirst] so its ordering is unit-tested.
  Future<void> _refresh() async {
    final gen = ++_refreshGen;
    setState(() => _error = null);
    // app-14: continue-listening rail from local lastPlayedAt (always local).
    // FIX 4: pass finished: here too so an already-finished book does not flash
    // on the shelf during the brief window before the post-pull re-query.
    // FIX 5: one-shot guard so the post-pull re-query runs at most once per _refresh.
    var postPullRequeried = false;
    final local = await widget.runtime.library.listBooks();
    if (gen != _refreshGen) return;
    final shelf = buildContinueListening([
      for (final s in local)
        ShelfBook(
          bookId: s.bookId,
          title: s.title,
          author: s.author,
          lastPlayedAt: s.lastPlayedAt,
          updatedAt: '',
          hidden: s.hidden,
          finished: s.finished,
        ),
    ]);
    await for (final s in loadLibraryLocalFirst(
      loadLocal: widget.runtime.sync.loadLocalLibrary,
      loadServer: widget.runtime.sync.loadLibrary,
    )) {
      if (!mounted || gen != _refreshGen) return;
      setState(() {
        _books = s.books;
        _continue = shelf;
        _offline = s.offline;
        _connecting = s.connecting;
        _loading = s.loading;
        _error = s.error;
      });
      _loadCovers(s.books);
      _loadDurations(s.books);

      // After the pull completes, re-query Drift so that any finished/hidden
      // state persisted by loadIndex→setBookSyncState is reflected in the
      // shelf. The stream payload only carries the library grid, not the shelf
      // rows, so we must re-read listBooks() once the loading phase is done.
      // FIX 5: _postPullRequeried guards against running this block more than
      // once per _refresh — the stream can emit multiple non-loading ticks when
      // a local library exists (local + server ticks both have loading:false).
      if (!s.loading && !postPullRequeried && mounted) {
        postPullRequeried = true;
        final rows = await widget.runtime.library.listBooks();
        if (!mounted || gen != _refreshGen) return;
        final updated = buildContinueListening([
          for (final b in rows)
            ShelfBook(
              bookId: b.bookId,
              title: b.title,
              author: b.author,
              lastPlayedAt: b.lastPlayedAt,
              updatedAt: '',
              hidden: b.hidden,
              finished: b.finished,
            ),
        ]);
        setState(() => _continue = updated);
      }
    }
  }

  /// Whether [path] is the thumbnail for [url]'s cover version. A URL without
  /// a `v` (older server) is satisfied by any cached file.
  bool _isVersion(String? path, String bookId, String url) {
    final v = int.tryParse(Uri.tryParse(url)?.queryParameters['v'] ?? '');
    return path != null && (v == null || path.endsWith('/$bookId-$v.jpg'));
  }

  Future<void> _loadCovers(List<LibraryBook> books) async {
    for (final b in books) {
      final url = b.coverUrl;
      // Reload only a missing cover or a changed URL. A local snapshot (null
      // URL) says nothing about the version, so it never replaces a cover.
      if (_covers.containsKey(b.bookId) &&
          (url == null || _coverUrls[b.bookId] == url)) {
        continue;
      }
      if (url != null) _coverUrls[b.bookId] = url;
      try {
        final path = await widget.runtime.thumbnails
            .ensureThumbnail(b.bookId, coverUrl: url);
        // A newer URL that arrived meanwhile owns the tile.
        final superseded = url == null
            ? _covers.containsKey(b.bookId)
            : _coverUrls[b.bookId] != url;
        if (mounted && path != null && !superseded) {
          setState(() => _covers[b.bookId] = path);
        }
        // A stale file means the fetch failed: forget the URL so the next
        // load retries it.
        if (url != null && !_isVersion(path, b.bookId, url)) {
          if (_coverUrls[b.bookId] == url) _coverUrls.remove(b.bookId);
        }
      } catch (_) {
        /* no cover — show a placeholder */
        if (url != null && _coverUrls[b.bookId] == url) {
          _coverUrls.remove(b.bookId);
        }
      }
    }
  }

  /// Fetch each book's detail (cheap JSON, like covers) to show total
  /// duration; for downloaded books, compute the listener-progress fraction
  /// from the stored resume point.
  Future<void> _loadDurations(List<LibraryBook> books) async {
    for (final b in books) {
      try {
        await widget.runtime.sync.ensureDetail(b.bookId);
        final chs = widget.runtime.sync.chaptersOf(b.bookId);
        final durations = [for (final c in chs) c.durationSec];
        final total = durations.fold<double>(0, (s, d) => s + (d ?? 0));
        if (total <= 0) continue;
        double? fraction;
        if (b.downloadState == BookDownloadState.downloaded ||
            b.downloadState == BookDownloadState.updateAvailable) {
          final pb = await widget.runtime.library.loadPlayback(b.bookId);
          if (pb != null) {
            final idx = chs.indexWhere((c) => c.uuid == pb.chapterUuid);
            fraction = listenedFraction(
              durations: durations,
              resumeIndex: idx < 0 ? 0 : idx,
              resumePositionSec: pb.positionMs / 1000.0,
            );
          }
        }
        if (mounted) {
          setState(() {
            _totalSec[b.bookId] = total;
            if (fraction != null) _listened[b.bookId] = fraction;
          });
        }
      } catch (_) {
        /* detail unavailable (older server without durationSec, or offline) */
      }
    }
  }

  Future<void> _download(LibraryBook book) async {
    setState(() => _progress[book.bookId] = '…');
    // app-3: run under a foreground service so the OS doesn't kill a long
    // download when the app is backgrounded.
    await widget.runtime.foreground
        .start('Downloading', book.title)
        .catchError((_) {});
    try {
      await widget.runtime.downloadBook(
        book.bookId,
        onProgress: (d, t) {
          setState(() => _progress[book.bookId] = t > 0 ? '$d/$t' : '…');
          if (t > 0) {
            widget.runtime.foreground
                .update('${book.title} — $d/$t')
                .catchError((_) {});
          }
        },
      );
      if (mounted) setState(() => _progress.remove(book.bookId));
      // app-4: downloadBook already kept the library under the cap (not deleting
      // the book that just landed)
      await _refresh();
    } catch (e) {
      if (mounted) {
        setState(() => _progress.remove(book.bookId));
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text('Download failed: $e')));
      }
    } finally {
      await widget.runtime.foreground.stop().catchError((_) {});
    }
  }

  /// Layout-aware selection (app-21). The freshly-keyed [PlayerPane] self-activates
  /// its book (engine + persistence + reconcile) in its own `initState`, so selection
  /// here only updates [ActiveBook] and, in single-pane/medium, pushes [PlayerScreen].
  /// The exception is a two-pane re-tap of the shown book: no new pane mounts, so
  /// `select` is a no-op and this awaits `activateBook` itself when the player holds
  /// another book (#5393).
  /// A book with nothing on the phone first needs its detail (`ensureDetail`);
  /// if that throws, the book cannot open and a snackbar says so. A book with
  /// local chapters never waits on the server (ensureDetail falls back to them
  /// offline), and while one selection is in flight further taps are ignored.
  /// Not gating on `activateBook` means the two-pane detail pane appears immediately
  /// (with its loading spinner) instead of after a possibly-slow server reconcile.
  ///
  /// Opening a finished book is a replay, so every selection releases it here,
  /// before the pane reads its ticks (#5110). Activation itself never releases:
  /// a pane that merely mounts (rotating, unfolding) has no user action behind it.
  Future<void> _onSelect(String bookId, String title) async {
    if (_selecting) return;
    _selecting = true;
    try {
      await _select(bookId, title);
    } finally {
      _selecting = false;
    }
  }

  bool _selecting = false;

  Future<void> _select(String bookId, String title) async {
    final rt = widget.runtime;
    try {
      if ((await rt.library.chaptersForBook(bookId)).isEmpty) {
        await rt.sync.ensureDetail(bookId);
      }
    } catch (_) {
      // #5325: the server cannot be reached and the book has nothing on the
      // phone, so the player would have nothing to play.
      if (!mounted) return;
      ScaffoldMessenger.of(context)
        ..hideCurrentSnackBar()
        ..showSnackBar(const SnackBar(
            key: Key('book-unavailable'),
            content: Text(
                'To play this book, connect to your server or download the book first.')));
      return;
    }
    if (!mounted) return;
    await releaseBookIfFinished(rt.library, rt.api, bookId);
    if (!mounted) return;
    final reselect = _activeBook.bookId == bookId;
    _activeBook.select(bookId, title: title);
    final twoPane = libraryLayoutFor(
            windowSizeClassFor(MediaQuery.of(context).size.width)) ==
        LibraryLayout.twoPane;
    // #5393: re-selecting the shown book is the user's tap, so it activates a
    // book the player does not hold (select is a no-op for the same id).
    if (twoPane && reselect && rt.player.currentBookId != bookId) {
      await rt.activateBook(bookId, title: title);
      if (!mounted) return;
    }
    if (!twoPane) {
      Navigator.of(context)
          .push(MaterialPageRoute(
            builder: (_) => PlayerScreen(
                runtime: widget.runtime, bookId: bookId, title: title),
          ))
          .then((_) {
        // Returning from the player: the book was just played (markPlayed), so
        // refresh to surface it in the "Continue listening" rail + update progress.
        // (Two-pane has no such return moment; its rail self-heals on next sync.)
        if (mounted) _refresh();
      });
    }
  }

  Future<void> _handleRemoveFromShelf(ShelfBook b) async {
    await widget.runtime.library.setBookHidden(b.bookId, true);
    widget.runtime.api.setShelfStatus(b.bookId, hidden: true).catchError((_) {});
    if (mounted) await _refresh();
  }

  Future<void> _handleRemoveDownload(LibraryBook book) async {
    await widget.runtime.library.evictBook(book.bookId);
    await _refresh();
    if (mounted) {
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text('Removed "${book.title}".')));
    }
  }

  void _toggle(String key) => setState(
      () => _collapsed.contains(key) ? _collapsed.remove(key) : _collapsed.add(key));

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: const Text('Library'),
        actions: [
          if (widget.demoMode)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 8, horizontal: 4),
              child: Chip(
                key: Key('demo-badge'),
                label: Text('Demo'),
                visualDensity: VisualDensity.compact,
              ),
            ),
          if (_offline)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 8, horizontal: 4),
              child: ActionChip(
                key: const Key('offline-chip'),
                avatar: Icon(Icons.cloud_off,
                    size: 18, color: Theme.of(context).colorScheme.onErrorContainer),
                label: const Text('Offline'),
                backgroundColor: Theme.of(context).colorScheme.errorContainer,
                labelStyle: TextStyle(
                    color: Theme.of(context).colorScheme.onErrorContainer),
                onPressed: _refresh, // tap to retry
              ),
            )
          else
            IconButton(
              key: const Key('library-sync'),
              tooltip: _connecting ? 'Connecting…' : 'Sync',
              icon: const Icon(Icons.sync),
              onPressed: (_loading || _connecting) ? null : _refresh,
            ),
          IconButton(
            key: const Key('open-settings'),
            tooltip: 'Settings',
            icon: const Icon(Icons.settings_outlined),
            // #5325: re-read Stream over LAN when Settings pops, so the
            // Not downloaded tiles open/close without a restart.
            onPressed: () => Navigator.of(context)
                .push(MaterialPageRoute(
                  builder: (_) => AppSettingsScreen(
                    runtime: widget.runtime,
                    server: widget.server,
                    onUnpair: widget.onUnpair,
                    onLibraryCleared: _refresh,
                    demoMode: widget.demoMode,
                  ),
                ))
                .then((_) {
              if (mounted) setState(() {});
            }),
          ),
        ],
      ),
      body: AdaptiveLibraryShell(
        runtime: widget.runtime,
        activeBook: _activeBook,
        libraryPane: LibraryPane(
          books: _books,
          continueBooks: _continue,
          covers: _covers,
          progress: _progress,
          totalSec: _totalSec,
          listened: _listened,
          collapsedKeys: _collapsed,
          query: _query,
          loading: _loading,
          error: _error,
          currentBookId: widget.runtime.player.currentBookId,
          onQueryChanged: (v) => setState(() => _query = v),
          onToggleCollapse: _toggle,
          onSelect: (bookId, title) => _onSelect(bookId, title),
          onDownload: _download,
          onRemoveDownload: _handleRemoveDownload,
          onRemoveFromShelf: _handleRemoveFromShelf,
          streamOverLan: widget.runtime.settings.streamOverLan,
        ),
      ),
    );
  }
}
