import 'dart:async';

import 'package:connectivity_plus/connectivity_plus.dart';
import 'package:path_provider/path_provider.dart';

import '../domain/activate_book.dart';
import '../domain/app_settings.dart';
import '../domain/sleep_timer.dart';
import '../domain/storage_policy.dart';
import 'api_client.dart';
import 'car_browse.dart';
import 'auto_sync_service.dart';
import 'listen_stats_service.dart';
import 'chapter_downloader.dart';
import 'companion_audio_handler.dart';
import 'download_foreground_service.dart';
import 'network_info.dart';
import 'cover_thumbnails.dart';
import 'drift_local_library.dart';
import 'file_store.dart';
import 'just_audio_engine.dart';
import 'library_database.dart';
import 'loopback_proxy.dart';
import 'pairing_service.dart' show Connection;
import 'player_controller.dart';
import 'resume_sync_service.dart';
import 'settings_store.dart';
import 'sync_controller.dart';

/// Un-finish [bookId] when the user comes back to a TRULY finished book (the
/// gate is [DriftLocalLibrary.isBookFinished], never the shelf-hide flag): clear
/// the local finished state and every chapter flag, then tell other devices.
/// Shared by open, replay and the car `play` so no entry point can skip it.
Future<void> releaseBookIfFinished(
    DriftLocalLibrary library, ApiClient api, String bookId) async {
  if (!await library.isBookFinished(bookId)) return;
  await library.clearBookFinished(bookId);
  api.setShelfStatus(bookId, finished: false).catchError((_) {});
}

/// The Android Auto `play` handler: opens [bookId] and plays [uuid], releasing
/// a finished book first (the car never goes through [runActivateBook]).
Future<void> Function(String bookId, String uuid) carPlay(
  PlayerController player,
  DriftLocalLibrary library,
  ApiClient api,
) =>
    (bookId, uuid) async {
      BookSummary? meta;
      for (final b in await library.listBooks()) {
        if (b.bookId == bookId) meta = b;
      }
      await releaseBookIfFinished(library, api, bookId);
      await player.openBook(bookId,
          bookTitle: meta?.title ?? '', artPath: meta?.coverThumbPath);
      await player.playChapter(uuid);
    };

/// Wires the player's finished-tracking streams to the library.
///
/// Returns the two [StreamSubscription]s so the caller can cancel them on
/// dispose. Extracted for testability — the real runtime calls this from
/// [CompanionRuntime.forConnection]; tests call it directly with a fake engine
/// and an in-memory library.
///
/// - `chapterCompletedStream → setChapterFinished(uuid, true)`
/// - `bookCompletedStream → markBookFinished(bookId)` + best-effort
///   `api.setShelfStatus(bookId, finished: true)` push for cross-device sync.
List<StreamSubscription<String>> wireFinishedTracking(
  PlayerController player,
  DriftLocalLibrary library,
  ApiClient api,
) {
  // app-4: mark a chapter finished when it plays to its end.
  final completedSub = player.chapterCompletedStream
      .listen((uuid) => library.setChapterFinished(uuid, true));

  // app-14: when the last chapter is reached, drop the book from the shelf
  // and tick all its chapters. Best-effort POST keeps other devices in sync.
  final bookFinishedSub = player.bookCompletedStream.listen((bookId) {
    library.markBookFinished(bookId);
    api.setShelfStatus(bookId, finished: true).catchError((_) {});
  });

  // Task-5 (app-19 cross-device un-finish): when the user genuinely replays a
  // finished book (backward chapter navigation), clear the local finished flag
  // and push finished:false. Gated on isBookFinished so a mid-book backward
  // skip doesn't accidentally un-finish a not-yet-finished book.
  // Accepted minor: no durable pending-unfinish set (YAGNI per review [I5]) —
  // the POST lands before the library pull on returning to the shelf, so any
  // momentary stale finished:true self-corrects on the next pull.
  final replaySub = player.bookReplayedStream
      .listen((bookId) => releaseBookIfFinished(library, api, bookId));

  return [completedSub, bookFinishedSub, replaySub];
}

/// The AutoSync reachability probe: `GET /api/info` through [api].
///
/// Returns true when the server answers. A **401** means the stored device
/// token no longer authenticates, and a re-pair fixes it, so [onRepairNeeded]
/// fires (an offline-first listener never streams, so this probe is the only
/// place they would learn of it). A **403** is an AUTHORIZATION failure:
/// re-pairing mints a token with the same scope, so prompting would loop. A
/// transport failure (`SocketException`, timeout) is just offline: the probe
/// runs on every network change, so it must not prompt either.
Future<bool> probeServerReachable(
  ApiClient api, {
  required void Function() onRepairNeeded,
}) async {
  try {
    await api.getJson('/api/info');
    return true;
  } on ApiException catch (e) {
    if (e.statusCode == 401) onRepairNeeded();
    return false;
  } catch (_) {
    return false;
  }
}

/// The wired runtime for a paired server (app-shell integration): builds the
/// cert-pinned [ApiClient], the on-device drift store, the [SyncController]
/// (index + per-book download), the [PlayerController] over `just_audio`, and
/// loads/applies device [AppSettings]. Device glue — exercised on a device, not
/// in unit tests (each piece it wires is unit-tested on its own).
class CompanionRuntime {
  CompanionRuntime._(
    this.api,
    this.library,
    this.sync,
    this.player,
    this.thumbnails,
    this.settingsStore,
    this.settings,
    this.resumeSync,
    this.sleepTimer,
    this.audioHandler,
    this._subs,
  );

  /// Marketing-capture / test factory: build a runtime from already-constructed
  /// (fake) parts, bypassing the network/TLS wiring of [forConnection].
  factory CompanionRuntime.forDemo({
    required ApiClient api,
    required DriftLocalLibrary library,
    required SyncController sync,
    required PlayerController player,
    required ThumbnailCache thumbnails,
    required SettingsStore settingsStore,
    required AppSettings settings,
    required ResumeSyncService resumeSync,
    required SleepTimer sleepTimer,
  }) =>
      CompanionRuntime._(api, library, sync, player, thumbnails, settingsStore,
          settings, resumeSync, sleepTimer, null, const []);

  final ApiClient api;
  final DriftLocalLibrary library;
  final SyncController sync;
  final PlayerController player;
  final ThumbnailCache thumbnails;
  final SettingsStore settingsStore;

  /// Two-way resume sync (app-6): push local position / pull the server's.
  final ResumeSyncService resumeSync;

  /// Bedtime sleep timer (app-13) — pauses the player on expire.
  final SleepTimer sleepTimer;

  /// app-3: foreground service that keeps long downloads alive when backgrounded.
  final ForegroundController foreground = FlutterForegroundController();

  /// Background stream subscriptions (app-8 connectivity, app-4 finished-track).
  final List<StreamSubscription<Object?>> _subs;

  /// Current device settings (mutable — updated via [updateSettings]).
  AppSettings settings;

  /// The media-session handler (lock-screen/Bluetooth/car), null in tests.
  final CompanionAudioHandler? audioHandler;

  static Future<CompanionRuntime> forConnection(
    Connection connection, {
    CompanionAudioHandler? handler,
    void Function()? onRepairNeeded,
  }) async {
    final docs = await getApplicationDocumentsDirectory();
    final root = '${docs.path}/companion';

    final api = ApiClient(connection);
    final fs = const DiskFileStore();
    final db = LibraryDatabase.open();
    final library = DriftLocalLibrary(db, fs, root: root);
    final downloader = ChapterDownloader(api.pinnedRangeFetch(), fs);

    Uri resolve(String path) => Uri.parse('${connection.server.url}$path');

    final sync = SyncController(
      manifestApi: api.manifestApi,
      localLibrary: library,
      chapterDownloader: downloader,
      urlResolver: resolve,
      peaksFetcher: api.getChapterPeaks,
    );

    // fs-16: per-app-launch session id — a compact ms-epoch string, stable for
    // the process lifetime. Injected into the player so tests can override it.
    final sessionId =
        DateTime.now().millisecondsSinceEpoch.toRadixString(36).toUpperCase();

    // Settings are loaded here (moved up from below the player build) so the
    // `streamOverLan` closure below can read the live value; `runtimeRef` is
    // assigned once the runtime is constructed at the end of this method, so
    // a later `updateSettings` call takes effect on the next chapter load.
    final settingsStore = SettingsStore(fs, path: '$root/settings.json');
    final settings = await settingsStore.load();

    final proxy = LoopbackProxy(api.pinnedRangeStream);
    late final CompanionRuntime runtimeRef;

    // #5597: elapsed listening time comes from a monotonic stopwatch; the wall
    // clock only keys the date, so correcting a 1970 clock mid-play can't dump
    // the whole jump onto the corrected day.
    final listenWatch = Stopwatch()..start();
    final player = PlayerController(
      audioEngine: JustAudioEngine(),
      playbackStore: library,
      playlistLoader: (bookId) async => sync.playlistFor(bookId),
      clock: DateTime.now,
      monotonicMs: () => listenWatch.elapsedMilliseconds,
      statsDb: db,
      sessionId: sessionId,
      localDate: () {
        final n = DateTime.now();
        return '${n.year.toString().padLeft(4, '0')}-'
            '${n.month.toString().padLeft(2, '0')}-'
            '${n.day.toString().padLeft(2, '0')}';
      },
      streaming: StreamingConfig(
        fileStore: fs,
        streamOverLan: () => runtimeRef.settings.streamOverLan,
        onHomeLan: const Reachability(currentNetwork).onHomeLan,
        urlResolver: resolve,
        proxy: proxy,
        onRepairNeeded: onRepairNeeded ?? () {},
      ),
    );

    final thumbnails = ThumbnailCache(
      fs: fs,
      store: library,
      fetch: (bookId) => api.getBytes('/api/books/$bookId/cover'),
      root: root,
    );

    await player.setSpeed(settings.defaultSpeed);
    await player.setVolumeBoost(settings.volumeBoostDb);
    player.skipBehavior_ = settings.skipButtonBehavior;
    player.skipForwardSeconds_ = settings.skipForwardSeconds;
    player.skipBackwardSeconds_ = settings.skipBackwardSeconds;

    final sleepTimer = SleepTimer(onExpire: () => player.pause());

    final resumeSync = ResumeSyncService(
      progressApi: api.listenProgressApi,
      playbackStore: library,
      chapterIdResolver: chapterIdResolverFor(library, sync),
      onPulled: player.applyPulledResume,
    );

    // fs-16: listen-stats flush service — PUTs buffered absolutes to the server.
    final statsFlush = ListenStatsFlushService(api: api.listenStatsApi, db: db);

    // app-8: auto-sync on reconnect — flush resume for all local books when the
    // device returns to a usable, reachable network (gated; token stays on LAN).
    final autoSync = AutoSyncService(
      loadSettings: settingsStore.load,
      currentNetwork: currentNetwork,
      probeReachable: () => probeServerReachable(
        api,
        onRepairNeeded: onRepairNeeded ?? () {},
      ),
      runSync: autoSyncPass(
        library: library,
        resumeSync: resumeSync,
        sync: sync,
        enforceStorageCap: () => runtimeRef.enforceStorageCap(),
      ),
      flushStats: statsFlush.flush,
    );
    final connectivitySub =
        Connectivity().onConnectivityChanged.listen((_) => autoSync.maybeSync());

    // app-4/app-14: wire finished-tracking streams (chapter + book) to the library.
    final finishedSubs = wireFinishedTracking(player, library, api);

    // app-5/app-9: connect the media session (lock-screen / Bluetooth / car) to
    // the live player + a downloaded-only, 2-tab car browse tree (CarBrowse).
    // "current book" = the live player's book, else the most-recently-played one.
    final carBrowse = CarBrowse(
      allBooks: library.listBooks,
      chaptersForBook: library.chaptersForBook,
      current: () async {
        final bid =
            player.currentBookId ?? await library.mostRecentlyPlayedBookId();
        if (bid == null) return const CarCurrent();
        final uuid = player.currentChapterUuid ??
            (await library.loadPlayback(bid))?.chapterUuid;
        return CarCurrent(bookId: bid, chapterUuid: uuid);
      },
      play: carPlay(player, library, api),
    );
    handler?.attach(
      player,
      childrenProvider: carBrowse.getChildren,
      onPlayMediaId: carBrowse.playFromMediaId,
    );

    // Fill waveforms for any chapters downloaded before peaks were persisted.
    // Best-effort + idempotent: a no-op offline (getChapterPeaks swallows the
    // error) and once every chapter has peaks.
    unawaited(sync.backfillMissingPeaks());

    final runtime = CompanionRuntime._(api, library, sync, player, thumbnails,
        settingsStore, settings, resumeSync, sleepTimer, handler,
        [connectivitySub, ...finishedSubs]);
    runtimeRef = runtime;
    return runtime;
  }

  /// Bind [runActivateBook] to this runtime's live collaborators (app-21).
  Future<void> activateBook(String bookId, {required String title, String? artPath}) {
    final leaving = leavingBookBindings(player, resumeSync);
    return runActivateBook(
      bookId: bookId,
      title: title,
      artPath: artPath,
      currentBookId: player.currentBookId,
      ensureDetail: sync.ensureDetail,
      coverThumbPath: library.coverThumbPath,
      saveIfChanged: leaving.saveIfChanged,
      syncBook: resumeSync.syncBook,
      syncLeavingBook: leaving.syncLeavingBook,
      switchBook: (b, t, a) => player.switchBook(b, bookTitle: t, artPath: a),
      openBook: (b, t, a) => player.openBook(b, bookTitle: t, artPath: a),
      markPlayed: (b) => library.markPlayed(b, DateTime.now().toIso8601String()),
    );
  }

  /// [SyncController.downloadBook], with the book listed in [_downloading] while it
  /// runs: a half-fetched book has rows and was never played, so it would sort oldest
  /// and a launch / auto-sync pass would evict it under the download. The post-download
  /// [enforceStorageCap] pass runs here too, before the book leaves [_downloading], so
  /// a concurrent pass never sees the just-finished book unprotected.
  Future<void> downloadBook(
    String bookId, {
    void Function(int done, int total)? onProgress,
  }) async {
    _downloading.add(bookId);
    try {
      await sync.downloadBook(bookId, onProgress: onProgress);
      // Belt-and-braces: the book is already in _downloading for this pass.
      await enforceStorageCap(justDownloadedBookId: bookId);
    } finally {
      _downloading.remove(bookId);
    }
  }

  final Set<String> _downloading = {};

  /// app-4: enforce the storage cap (auto-delete finished + LRU book eviction).
  /// [downloadBook] runs it after a download lands, while the book is still in
  /// [_downloading], so that is what keeps its audio from being auto-deleted straight
  /// away. It also passes the book as [justDownloadedBookId], which is belt-and-braces:
  /// redundant there, and what protects a caller that runs the pass outside
  /// [_downloading]. Books with a [downloadBook] in flight are protected on every pass,
  /// including one that starts after the plan is made (the apply re-reads [_downloading]
  /// per item).
  Future<void> enforceStorageCap({String? justDownloadedBookId}) async {
    final plan = planStorageEviction(
      books: await library.bookUsages(),
      capBytes: settings.storageCapBytes,
      autoDeleteFinished: settings.autoDeleteFinished,
      keepRecentBooks: settings.keepRecentBooks,
      protectedBookIds: {..._downloading, ?justDownloadedBookId},
      heldBookIds: {?player.currentBookId},
    );
    // heldBookIds and _downloading above are plan-time snapshots; the player can open
    // a book, or a download can start, while the pass runs, so the apply re-reads
    // both per item.
    final removed = await library.applyEviction(plan,
        isHeld: (b) => b == player.currentBookId || _downloading.contains(b));
    if (removed) _storageReclaimed.add(null);
  }

  final StreamController<void> _storageReclaimed = StreamController<void>.broadcast();

  /// Fires after [enforceStorageCap] removed audio, so a mounted library can
  /// re-read its download states (the launch and auto-sync passes have no caller to
  /// refresh after them, #5535).
  Stream<void> get storageReclaimed => _storageReclaimed.stream;

  /// Persist new settings and apply the playback-affecting ones immediately.
  Future<void> updateSettings(AppSettings next) async {
    settings = next;
    await settingsStore.save(next);
    await player.setVolumeBoost(next.volumeBoostDb);
    await player.setSpeed(next.defaultSpeed);
    player.skipBehavior_ = next.skipButtonBehavior;
    player.skipForwardSeconds_ = next.skipForwardSeconds;
    player.skipBackwardSeconds_ = next.skipBackwardSeconds;
  }

  Future<void> dispose() async {
    for (final s in _subs) {
      await s.cancel();
    }
    audioHandler?.detach();
    await _storageReclaimed.close();
    await player.dispose();
    await api.dispose(); // force-close the owned pinned clients (#1579)
    await library.close();
  }
}

/// One auto-sync pass (#5535): flush resume for every local book, backfill waveforms,
/// then run the storage policy so a finished chapter is reclaimed on the next sync
/// (the book the player holds is never touched, see [planStorageEviction]).
Future<void> Function() autoSyncPass({
  required DriftLocalLibrary library,
  required ResumeSyncService resumeSync,
  required SyncController sync,
  required Future<void> Function() enforceStorageCap,
}) =>
    () async {
      final books = await library.listBooks();
      await resumeSync.syncAll([for (final b in books) b.bookId]);
      await sync.backfillMissingPeaks();
      try {
        await enforceStorageCap();
      } catch (_) {
        // best-effort: a storage error must not skip the stats flush that follows the pass
      }
    };

/// [CompanionRuntime.activateBook]'s two outgoing-book bindings, apart so a test
/// can pin them: an unchanged position is not rewritten, and the outgoing
/// book's sync never moves the player (#4722).
({
  Future<void> Function() saveIfChanged,
  Future<void> Function(String bookId) syncLeavingBook,
}) leavingBookBindings(PlayerController player, ResumeSyncService resumeSync) => (
      saveIfChanged: player.saveIfChanged,
      syncLeavingBook: (b) => resumeSync.syncBook(b, applyPull: false),
    );

/// The resume sync's chapter-id lookup (#5536): the local download rows first, then the
/// book detail, so a streamed chapter (no local row) still resolves.
ChapterIdResolver chapterIdResolverFor(DriftLocalLibrary library, SyncController sync) =>
    (bookId, uuid) async {
      for (final c in await library.chaptersForBook(bookId)) {
        if (c.uuid == uuid) return c.chapterId;
      }
      try {
        await sync.ensureServerDetail(bookId); // not a cached offline stand-in
      } catch (_) {
        return null; // no detail reachable: nothing to key the PUT by (unchanged behaviour)
      }
      for (final c in sync.chaptersOf(bookId)) {
        if (c.uuid == uuid) return c.id;
      }
      return null;
    };
