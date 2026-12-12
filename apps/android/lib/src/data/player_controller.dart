import 'dart:async';

import 'package:flutter/foundation.dart' show debugPrint, kDebugMode, visibleForTesting;

import '../domain/listen_stats_accumulator.dart';
import '../domain/playback_source.dart';
import '../domain/skip_behavior.dart';
import 'audio_engine.dart';
import 'file_store.dart';
import 'library_database.dart';
import 'loopback_proxy.dart';
import 'playback_store.dart';

/// A book/chapter counts as finished once playback enters this window before
/// the end — covers the user's "last 5–10 seconds" rule and makes ticks robust
/// to skipping/seeking (no need to hit the engine's exact end-of-file event).
const Duration kFinishThreshold = Duration(seconds: 10);

/// One chapter the player can load: its stable `uuid` and local file path,
/// plus display metadata (title/duration) for the media-session notification.
class PlayableChapter {
  const PlayableChapter({
    required this.uuid,
    required this.path,
    this.title = '',
    this.durationSec,
    this.audioUrl,
  });
  final String uuid;
  final String path;
  final String title;
  final double? durationSec;

  /// Full server path for LAN streaming (`app-10`), e.g.
  /// `/api/books/<id>/chapters/<n>/audio.mp3`. Null when the chapter has no
  /// rendered audio (never added to a playlist in that case).
  final String? audioUrl;
}

/// The `app-10` streaming dependencies, bundled so [PlayerController]'s
/// constructor stays backward-compatible: when this is null the controller keeps
/// its exact offline-first behaviour (always `setFilePath`). All-or-nothing —
/// the runtime always supplies every field together.
class StreamingConfig {
  const StreamingConfig({
    required this.fileStore,
    required this.streamOverLan,
    required this.onHomeLan,
    required this.urlResolver,
    required this.proxy,
    required this.onRepairNeeded,
  });

  final FileStore fileStore;
  final bool Function() streamOverLan; // live toggle (re-read per load)
  final Future<bool> Function() onHomeLan;
  final Uri Function(String path) urlResolver;
  final LoopbackProxy proxy;
  final void Function() onRepairNeeded;
}

/// Pure now-playing snapshot; the audio-service handler maps it to a MediaItem
/// for the lock-screen / notification / car display. No audio_service import
/// here keeps [PlayerController] unit-testable.
class NowPlaying {
  const NowPlaying({
    required this.id,
    required this.bookId,
    required this.title,
    required this.album,
    this.artPath,
    this.duration,
  });
  final String id; // chapter uuid
  final String bookId;
  final String title; // chapter title
  final String album; // book title
  final String? artPath; // cover thumbnail file path
  final Duration? duration;
}

/// Resolves a book's ordered, locally-available chapters (built from the
/// `app-4` store). Injectable so the controller unit-tests without drift.
typedef PlaylistLoader = Future<List<PlayableChapter>> Function(String bookId);

/// The player brain (`app-5`): per-book resume + switching, frequent local
/// autosave, and media-key handling — all over an injectable [AudioEngine] and
/// [PlaybackStore]. The native `just_audio`/`audio_service` wiring lives in the
/// real [AudioEngine] adapter + the audio-service handler.
class PlayerController {
  PlayerController({
    required AudioEngine audioEngine,
    required PlaybackStore playbackStore,
    required PlaylistLoader playlistLoader,
    required DateTime Function() clock,
    SkipButtonBehavior skipBehavior = SkipButtonBehavior.seek,
    Duration saveInterval = const Duration(seconds: 10),
    // fs-16: optional listen-stats accumulator wiring.
    this._statsDb,
    this._sessionId,
    this._localDate,
    this._streaming,
    // #5597: monotonic ms source for listen-stats elapsed time; null falls back
    // to [clock] (tests). Production passes a stopwatch so a wall-clock
    // correction mid-play is not credited as listening time.
    int Function()? monotonicMs,
  })  : _monotonicMs = monotonicMs, // ignore: prefer_initializing_formals
        _engine = audioEngine,
        _store = playbackStore,
        _loadPlaylist = playlistLoader,
        _now = clock,
        _autosaveInterval = saveInterval {
    skipBehavior_ = skipBehavior;
    _sub = _engine.positionStream.listen(_onTick);
    _completionSub = _engine.completionStream.listen((_) {
      final finished = currentChapterUuid;
      if (finished != null) _chapterCompleted.add(finished);
      // M1: a short last chapter (duration <= kFinishThreshold) never enters the
      // near-end window, so the near-end path never fires _bookCompleted. Emit it
      // here instead. No isPlaying guard — a genuine engine end-of-file event
      // confirms real playback ended. Dedup with _bookFinishEmitted so the normal
      // long-chapter path (near-end already emitted) doesn't double-fire.
      final book = _bookId;
      if (book != null &&
          _index == _playlist.length - 1 &&
          !_bookFinishEmitted) {
        _bookFinishEmitted = true;
        if (!_bookCompleted.isClosed) _bookCompleted.add(book);
      }
      _advance();
    });
    // Subscribe to playing state to drive the accumulator.
    _playingSub = _engine.playingStream.listen(_onPlayingChanged);
    if (_streaming != null) {
      // Mid-stream failure channel (§6). The handler is keyed on the CONFIRMED
      // stream generation (`_streamingGen`): a local-file playback error carries
      // a null gen and no-ops, a late error from an OUTGOING stream (arriving
      // while the incoming one is still loading) is superseded and ignored, and a
      // single failure can't be routed twice — nulling `_streamingGen` on the
      // first route makes the errorStream event and the initial-load `catch` in
      // `_loadSource` idempotent (#1579).
      _errorSub = _engine.errorStream.listen((_) => _handleStreamFailure(_streamingGen));
    }
  }

  final AudioEngine _engine;

  /// The injected engine — exposed for tests that assert demo-engine wiring.
  @visibleForTesting
  AudioEngine get audioEngine => _engine;

  final PlaybackStore _store;
  final PlaylistLoader _loadPlaylist;
  final DateTime Function() _now;
  final int Function()? _monotonicMs;
  final Duration _autosaveInterval;

  // fs-16: listen-stats accumulator — null when no db/sessionId injected.
  final LibraryDatabase? _statsDb;
  final String? _sessionId;
  final String Function()? _localDate;
  StatsAccumulator? _accumulator;

  // app-10: optional LAN-streaming wiring — null keeps the legacy offline-first
  // behaviour (see [StreamingConfig]).
  final StreamingConfig? _streaming;
  StreamSubscription<Object>? _errorSub;

  // app-10 stream-load generations (#1579). `_streamGen` bumps on every source
  // load; `_streamingGen` holds the generation of the CONFIRMED-current stream
  // (null when the loaded source is a local file / needs-download, while a new
  // stream is still loading, or once a failure has been routed). Keying the
  // failure router on these lets a late error from a superseded stream be
  // ignored instead of misattributed to the incoming chapter.
  int _streamGen = 0;
  int? _streamingGen;

  /// The generation of the load whose source the engine took; null once a stream
  /// failure has been routed. See [_holdsChapter].
  int? _heldGen;

  /// The generation of a load whose source is set but whose restore seek has not
  /// run yet: the engine sits at the chapter's start, not at the point being
  /// restored (#4722).
  int? _settlingGen;

  /// True only after the latest [_loadSource] set its source and that load's
  /// restore seek has run: false while it is loading or seeking, when it
  /// returned false or threw, and after a routed stream failure. [_index] alone
  /// names a chapter the engine may not have (#4722).
  bool get _holdsChapter =>
      _heldGen == _streamGen && _settlingGen != _streamGen;

  final StreamController<String> _downloadToPlay =
      StreamController<String>.broadcast();
  /// Emits the uuid of a chapter that must be downloaded first: one picked or
  /// auto-advanced to that cannot load (see [_pickIndex]), or one whose LAN
  /// stream failed for a non-auth reason. [PlayerPane] shows the one-line
  /// "download to play" message.
  Stream<String> get needsDownloadStream => _downloadToPlay.stream;

  /// Skip-button behaviour + seek amounts (driven by `app-13`); mutable so
  /// settings can change them at runtime.
  late SkipButtonBehavior skipBehavior_;
  int skipForwardSeconds_ = 30;
  int skipBackwardSeconds_ = 15;

  StreamSubscription<Duration>? _sub;
  StreamSubscription<void>? _completionSub;
  StreamSubscription<bool>? _playingSub;
  final StreamController<NowPlaying?> _nowPlaying =
      StreamController<NowPlaying?>.broadcast();

  /// Re-broadcasts the engine's playing state so the player UI *and* the media
  /// session can each subscribe independently (the engine stream gets a single
  /// subscriber here). Decoupling this is what lets the in-app transport track
  /// out-of-band stops (headset/Android Auto disconnect, audio-focus loss).
  final StreamController<bool> _playing =
      StreamController<bool>.broadcast();

  /// Emits a chapter's `uuid` when it plays to its end (app-4 finished-tracking).
  final StreamController<String> _chapterCompleted =
      StreamController<String>.broadcast();
  Stream<String> get chapterCompletedStream => _chapterCompleted.stream;

  /// Emits a book's `bookId` once when its LAST chapter enters [kFinishThreshold].
  final StreamController<String> _bookCompleted =
      StreamController<String>.broadcast();
  Stream<String> get bookCompletedStream => _bookCompleted.stream;

  /// Emits a book's `bookId` when the user navigates BACKWARD within its
  /// chapter list — a genuine replay signal. Only fires on `newIndex < prev`
  /// (where `prev >= 0`), so the initial `openBook` restore (prev = -1) and
  /// every forward auto-advance (`newIndex >= prev`) are both excluded. Also
  /// fires on a user seek to a point before the book's finish window
  /// ([_signalReplayIfBeforeFinishWindow]) and on a play press from before it
  /// (`play()`, user presses only: an internal load plays through the engine).
  final StreamController<String> _bookReplayed =
      StreamController<String>.broadcast();
  Stream<String> get bookReplayedStream => _bookReplayed.stream;

  /// Dedup guards so the per-tick near-end check fires at most once per chapter
  /// and once per book; reset on every chapter load.
  String? _nearEndTickedUuid;
  bool _bookFinishEmitted = false;

  /// Numbers each user pick, so a check that resolves late can tell whether a
  /// newer pick has already gone on to load ([_acceptedPick]) (#4991).
  int _pickSeq = 0;
  int _acceptedPick = 0;

  /// The target of the newest pick still being checked: [_index] has not moved
  /// yet, and a second Next must step on from here (#4991).
  int? _pendingPick;

  List<PlayableChapter> _playlist = const [];
  String? _bookId;
  String _bookTitle = '';
  String? _artPath;
  int _index = -1;
  double _speed = 1.0;
  double _boostDb = 0;
  DateTime? _lastSave;

  /// True once the engine has been playing since the last persisted save — the
  /// gate for stamping a fresh `listenedAt` (#4650).
  bool _playedSinceSave = false;

  /// The last moment audio was seen playing (a position tick while playing, or
  /// the play edge — never the stop edge: a late `pause()` after a finished book
  /// or a stall is not when audio stopped). A played save is stamped with this, not with the save's own
  /// time: just_audio can stop itself (headset unplug, focus loss, a finished
  /// book that leaves `playing` true) with nothing saving at that moment, and a
  /// later save must not claim it was listening then (#4650).
  DateTime? _lastPlayingAt;

  /// The `listenedAt` last loaded for / persisted by the open book ('' = never
  /// played). Held here so an idle save keeps the local stamp, not whatever a
  /// resume-sync pull wrote to the store (#4650).
  String _lastListenedAt = '';

  /// The position last written to, restored from or adopted from the store —
  /// what lets [switchBook] skip a save with nothing new in it (#4722).
  ({String book, String uuid, int ms})? _lastSaved;

  /// Bumped by every save that sets [_lastSaved]. A load that restores or
  /// adopts a point adopts it as saved only if no save landed meanwhile (#4722).
  int _saveCount = 0;

  /// One future per chapter load in flight that a pull did not start, completing
  /// when that load ends, successfully or not (see [_trackLoad]).
  final Set<Future<void>> _loads = {};

  /// How many [openBook] calls are in flight (each is in [_loads] too).
  int _openingCount = 0;

  /// True while [applyPulledResume] is loading a pulled chapter.
  bool _loadingPull = false;

  /// Live playback duration of the loaded chapter (null until known).
  Stream<Duration?> get durationStream => _engine.durationStream;
  Duration? get duration => _engine.duration;

  /// Playing/paused for the media session and the in-app transport. Mirrors the
  /// engine via the single [_playingSub] subscription, re-broadcast so multiple
  /// listeners (UI + handler) never multi-subscribe the engine stream.
  Stream<bool> get playingStream => _playing.stream;
  bool get playing => _engine.playing;

  /// Emits on every chapter load (incl. auto-advance) so the media session
  /// updates the lock-screen / car title + artwork.
  Stream<NowPlaying?> get nowPlayingStream => _nowPlaying.stream;

  double get speed => _speed;
  Future<void> setSpeed(double speed) {
    _speed = speed;
    return _engine.setSpeed(speed);
  }

  /// Loudness boost in dB above unity (0 = off), re-applied per chapter.
  double get volumeBoostDb => _boostDb;
  Future<void> setVolumeBoost(double db) {
    _boostDb = db;
    return _engine.setVolumeBoost(db);
  }

  /// Auto-advance to the next chapter when the current one ends.
  Future<void> _advance() async {
    if (_index >= 0 && _index + 1 < _playlist.length) {
      await _loadAndPlay(_index + 1);
    }
  }

  /// [_loadIndex] for a user pick or an auto-advance. Whether the target can
  /// load is settled before [_index] moves: if it cannot, nothing changes, so
  /// saves keep following the chapter the engine holds, and
  /// [needsDownloadStream] emits the target (#4991). A pick made while paused
  /// with nothing ever held has nothing to keep, so it moves as before.
  Future<bool> _pickIndex(int index, {required bool userInitiated}) async {
    final cfg = _streaming;
    if (cfg == null) return _loadIndex(index, userInitiated: userInitiated);
    final playlist = _playlist;
    final book = _bookId;
    final gen = _streamGen;
    final seq = userInitiated ? ++_pickSeq : 0;
    if (userInitiated) _pendingPick = index;
    final c = playlist[index];
    final PlaybackSource source;
    try {
      source = await _resolveSource(cfg, c);
    } finally {
      if (seq == _pickSeq) _pendingPick = null;
    }
    // The book was switched or reopened during the check.
    if (_bookId != book || !identical(_playlist, playlist)) return false;
    // A newer pick got there first; an auto-advance yields to any load.
    if (userInitiated ? seq < _acceptedPick : gen != _streamGen) return false;
    if (!_loadable(source, c) &&
        (!userInitiated || _engine.playing || _heldGen != null)) {
      _notifyDownloadToPlay(c.uuid);
      return false;
    }
    if (userInitiated) _acceptedPick = seq;
    return _loadIndex(index, userInitiated: userInitiated, source: source);
  }

  /// Load a chapter and, if it loaded, play it. The play is part of the tracked
  /// load, so a pull waiting on it already finds the engine playing. It plays
  /// through the engine, not [play]: an internal load is no play press, so an
  /// auto-advance is not a replay (#5110).
  Future<void> _loadAndPlay(int index, {bool userInitiated = false}) =>
      _trackLoad(() async {
        final loaded =
            await _pickIndex(index, userInitiated: userInitiated);
        if (loaded) await _engine.play();
      });

  /// Run a chapter load that a pull did not start, visibly to
  /// [applyPulledResume]. [load] is entered before this returns.
  Future<void> _trackLoad(Future<void> Function() load) async {
    final done = Completer<void>();
    _loads.add(done.future);
    try {
      await load();
    } finally {
      _loads.remove(done.future);
      done.complete();
    }
  }

  String? get currentBookId => _bookId;
  String? get currentChapterUuid =>
      (_index >= 0 && _index < _playlist.length) ? _playlist[_index].uuid : null;

  /// True only for the chapter currently loaded in the engine — the `app-3`
  /// sync engine uses this as its deferred-swap `isInUse` predicate.
  bool isInUse(String uuid) => uuid == currentChapterUuid;

  /// The loaded playlist (for a chapter-list UI).
  List<PlayableChapter> get chapters => List.unmodifiable(_playlist);

  /// Load + play a specific chapter by its stable `uuid`.
  Future<void> playChapter(String uuid) async {
    final i = _playlist.indexWhere((c) => c.uuid == uuid);
    if (i < 0) return;
    await _loadAndPlay(i, userInitiated: true);
  }

  /// Prepare a book for playback: load its playlist, restore the saved resume
  /// point (or start at the first chapter), and seek there.
  Future<void> openBook(String bookId,
      {String bookTitle = '', String? artPath}) async {
    _openingCount++;
    try {
      await _trackLoad(() =>
          _openBook(bookId, bookTitle: bookTitle, artPath: artPath));
    } finally {
      _openingCount--;
    }
  }

  Future<void> _openBook(String bookId,
      {required String bookTitle, String? artPath}) async {
    // fs-16: create or retarget the accumulator for this book.
    final ld = _localDate;
    if (_statsDb != null && _sessionId != null && ld != null) {
      final acc = _accumulator;
      if (acc == null) {
        // First open — create the accumulator targeting this book.
        _accumulator = StatsAccumulator(
          bookId,
          () => _now().millisecondsSinceEpoch,
          ld,
          _monotonicMs,
        );
      } else if (acc.bookId != bookId) {
        // Book changed via a direct openBook call (e.g. car browse): flush + retarget.
        final handoff = acc.switchBook(bookId);
        await _persistStatsHandoff(handoff);
      }
    }
    // FIX 1: reset _index before changing _bookId so that _loadIndex's
    // backward-nav check (prev >= 0 && index < prev && _bookId == currentBook)
    // cannot see a stale prior-book index when opening a different book.
    // The reset to -1 means _loadIndex captures prev=-1, which is excluded by
    // the `prev >= 0` guard — no spurious bookReplayedStream emit on switch.
    if (_bookId != bookId) {
      _index = -1;
      _pendingPick = null;
      _playedSinceSave = false; // the outgoing book's playback isn't this book's
      _lastPlayingAt = null;
      _lastListenedAt = '';
      _lastSaved = null;
    }
    _bookId = bookId;
    _bookTitle = bookTitle;
    _artPath = artPath;
    _playlist = await _loadPlaylist(bookId);
    final saved = await _store.loadPlayback(bookId);
    _lastListenedAt = saved?.listenedAt ?? '';
    var index = 0;
    if (saved != null) {
      final i = _playlist.indexWhere((c) => c.uuid == saved.chapterUuid);
      if (i >= 0) index = i;
    }
    // Reset the book-level guard so every openBook call (including replay)
    // starts fresh — _loadIndex's own reset only fires on non-last chapters,
    // which misses single-chapter books where index 0 == length-1 always.
    _bookFinishEmitted = false;
    final saves = _saveCount;
    await _loadIndex(index, seekMs: saved?.positionMs ?? 0, userInitiated: true);
    if (saved != null &&
        _bookId == bookId &&
        _saveCount == saves &&
        !_playedSinceSave) {
      _lastSaved =
          (book: bookId, uuid: saved.chapterUuid, ms: saved.positionMs);
    }
  }

  Future<bool> _loadIndex(int index,
      {int seekMs = 0,
      bool userInitiated = false,
      bool signalReplay = true,
      PlaybackSource? source}) async {
    if (index < 0 || index >= _playlist.length) return false;
    // Capture prior index BEFORE reassigning — used for the backward-nav replay signal.
    final prev = _index;
    _index = index;
    // Reset near-end dedup so each new chapter can tick once.
    _nearEndTickedUuid = null;
    // Reset book-finish guard only when loading a non-last chapter: re-seeking
    // within the finished last chapter must not re-emit; replaying loads ch0
    // (non-last) which resets the guard for the new play-through.
    if (index != _playlist.length - 1) _bookFinishEmitted = false;
    final c = _playlist[index];
    _nowPlaying.add(NowPlaying(
      id: c.uuid,
      bookId: _bookId ?? '',
      title: c.title.isEmpty ? 'Chapter ${index + 1}' : c.title,
      album: _bookTitle,
      artPath: _artPath,
      duration: c.durationSec != null
          ? Duration(milliseconds: (c.durationSec! * 1000).round())
          : null,
    ));
    final (:loaded, :gen) = await _loadSource(c,
        userInitiated: userInitiated, settling: seekMs > 0, source: source);
    // A newer load that started meanwhile owns the engine: none of this is
    // for its chapter (#4722).
    try {
      if (loaded && gen == _streamGen) {
        if (_speed != 1.0) await _engine.setSpeed(_speed); // persist across chapters
        if (_boostDb > 0 && gen == _streamGen) {
          await _engine.setVolumeBoost(_boostDb);
        }
        if (seekMs > 0 && gen == _streamGen) {
          await _engine.seek(Duration(milliseconds: seekMs));
        }
      }
    } finally {
      // The engine is at this load's point, or the load is over.
      if (_settlingGen == gen) _settlingGen = null;
    }
    // Measure the autosave interval from load time, so we don't persist on the
    // very first position tick.
    _lastSave = _now();
    // Emit the replay signal when the user navigates BACKWARD (genuine replay).
    // prev=-1 on the initial openBook restore → excluded by `prev >= 0`.
    // forward auto-advance: newIndex > prev → excluded by `index < prev`.
    if (signalReplay && prev >= 0 && index < prev && _bookId != null) {
      _bookReplayed.add(_bookId!);
    }
    // A superseded load is not the one to play (#4722).
    return loaded && gen == _streamGen;
  }

  /// Loads the chapter's playback source. `loaded` is true iff a source was
  /// actually set on the engine (local file or a live stream); false for
  /// `needsDownload`, a null `audioUrl`, or a failed stream — callers skip
  /// `play()` on false. `gen` is this load's stream generation. [settling]: a
  /// restore seek follows, so the chapter is not held until it has run.
  /// [source]: already resolved by the caller, so the check it passed is the
  /// one the load acts on.
  Future<({bool loaded, int gen})> _loadSource(PlayableChapter c,
      {required bool userInitiated,
      required bool settling,
      PlaybackSource? source}) async {
    // Every load opens a new stream generation and provisionally clears the
    // confirmed-stream marker: a LATE error from the OUTGOING stream (arriving
    // while this source loads) then reads a null/superseded gen and is ignored,
    // rather than misrouted as this load's failure (#1579). It's re-set only once
    // THIS stream load actually confirms.
    final gen = ++_streamGen;
    _streamingGen = null;
    final cfg = _streaming;
    if (cfg == null) {
      await _engine.setFilePath(c.path); // legacy: offline-first only
      _markHeld(gen, settling);
      return (loaded: true, gen: gen);
    }
    switch (source ?? await _resolveSource(cfg, c)) {
      case PlaybackSource.localFile:
        await _engine.setFilePath(c.path);
        _markHeld(gen, settling);
        return (loaded: true, gen: gen);
      case PlaybackSource.lanStream:
        final audioUrl = c.audioUrl;
        if (audioUrl == null) {
          if (userInitiated) _notifyDownloadToPlay(c.uuid);
          return (loaded: false, gen: gen);
        }
        await cfg.proxy.start(); // first bind, on demand
        final loopback = cfg.proxy.register(upstream: cfg.urlResolver(audioUrl));
        try {
          // The player only ever sees http://127.0.0.1/… and NO headers.
          await _engine.setStreamUrl(loopback.toString());
          // Confirm as the current stream only if no newer load superseded us
          // during the await.
          if (gen == _streamGen) _streamingGen = gen;
          _markHeld(gen, settling);
          return (loaded: true, gen: gen);
        } catch (_) {
          _handleStreamFailure(gen); // initial-load throw channel (§6/§7)
          return (loaded: false, gen: gen);
        }
      case PlaybackSource.needsDownload:
        if (userInitiated) _notifyDownloadToPlay(c.uuid);
        return (loaded: false, gen: gen);
    }
  }

  /// The engine took load [gen]'s source — unless a newer load superseded it.
  /// [settling]: not held until that load's restore seek has run.
  void _markHeld(int gen, bool settling) {
    if (gen != _streamGen) return;
    _heldGen = gen;
    if (settling) _settlingGen = gen;
  }

  Future<PlaybackSource> _resolveSource(
          StreamingConfig cfg, PlayableChapter c) async =>
      resolvePlaybackSource(
        localFileExists: await cfg.fileStore.exists(c.path),
        onHomeLan: await cfg.onHomeLan(),
        streamingEnabled: cfg.streamOverLan(),
      );

  /// Whether [_loadSource] would try to set a source for [c], by the same rules
  /// and with no side effects.
  Future<bool> _canLoad(PlayableChapter c) async {
    final cfg = _streaming;
    if (cfg == null) return true;
    return _loadable(await _resolveSource(cfg, c), c);
  }

  bool _loadable(PlaybackSource source, PlayableChapter c) => switch (source) {
        PlaybackSource.localFile => true,
        PlaybackSource.lanStream => c.audioUrl != null,
        PlaybackSource.needsDownload => false,
      };

  /// The single §7 failure router, shared by the initial-load throw (which passes
  /// its own load [gen]) and the mid-stream errorStream event (which passes the
  /// confirmed [_streamingGen]). Ignores the call when [gen] is null (not a live
  /// stream load — e.g. a local-file playback error) or has been superseded by a
  /// newer load (`gen != _streamGen`) — the latter is what stops a LATE error
  /// from an OUTGOING stream being misattributed to the incoming chapter (#1579).
  /// Nulling [_streamingGen] makes it idempotent: a second error for the same
  /// load reads null and no-ops. Reads the proxy's upstream-status side-channel,
  /// clears the mapping, and either re-pairs (fresh 401 only) or surfaces "download
  /// to play" (everything else, incl. 403 and null). No auto-retry.
  void _handleStreamFailure(int? gen) {
    final cfg = _streaming;
    if (cfg == null) return;
    if (gen == null || gen != _streamGen) return; // not current, or superseded
    _streamingGen = null;
    _heldGen = null;
    final status = cfg.proxy.lastUpstreamStatus;
    cfg.proxy.clearMapping();
    // 401 = authentication: a re-pair mints a fresh token and fixes it. 403 =
    // authorization (#898 scope denial): a re-pair mints the SAME scope, so it
    // would loop deny -> re-pair -> deny; offer download-to-play instead.
    if (status == 401) {
      cfg.onRepairNeeded();
    } else {
      final uuid = currentChapterUuid;
      if (uuid != null) _notifyDownloadToPlay(uuid);
    }
  }

  void _notifyDownloadToPlay(String uuid) {
    if (!_downloadToPlay.isClosed) _downloadToPlay.add(uuid);
  }

  /// The single entry for every user seek (slider/waveform, lock-screen and car
  /// seeks via [seekTo]; the skip buttons via [skip]). The restore seeks in
  /// [_loadIndex] and [_pull] call the engine directly and are not user seeks.
  Future<void> _userSeek(Duration position) {
    final target = position < Duration.zero ? Duration.zero : position;
    _signalReplayIfBeforeFinishWindow(target);
    return _engine.seek(target);
  }

  /// A seek to a point before the book's finish window is a replay (#5110):
  /// signal it (the runtime releases the book only if it is finished) and reset
  /// the near-end dedup guards so the book can be marked finished again. The
  /// window is the last chapter's final [kFinishThreshold], where [_onTick]
  /// emits `bookCompleted`, widened by one skip-back ([skipBackwardSeconds_]) so
  /// that skipping back once from the point the book finished, to re-hear the
  /// end, is not a replay. A last chapter no longer than that is all window.
  void _signalReplayIfBeforeFinishWindow(Duration target) {
    final book = _bookId;
    final dur = _engine.duration;
    if (book == null || dur == null || _index < 0) return;
    final isLast = _index == _playlist.length - 1;
    final window = kFinishThreshold + Duration(seconds: skipBackwardSeconds_);
    if (isLast && (dur <= window || dur - target <= window)) return;
    _nearEndTickedUuid = null;
    _bookFinishEmitted = false;
    if (!_bookReplayed.isClosed) _bookReplayed.add(book);
  }

  /// A play press resumes from the current position, so it is a replay only
  /// when that position is before the finish window (#5110): the same rule as a
  /// seek to it. Pressing play inside the window leaves the book finished.
  /// [play] applies it, so the pane, the lock screen, a headset and the car all
  /// do; the internal chapter loads play without it ([_loadAndPlay]).
  void _signalReplayOnPlay() =>
      _signalReplayIfBeforeFinishWindow(_engine.position);

  Future<void> seekTo(Duration position) => _userSeek(position);

  /// Live playback position (for the player UI).
  Stream<Duration> get positionStream => _engine.positionStream;
  Duration get position => _engine.position;

  Future<void> play() {
    _signalReplayOnPlay();
    return _engine.play();
  }

  Future<void> pause() async {
    await _engine.pause();
    await saveNow();
  }

  /// Persist the current position immediately (e.g. on pause / app background).
  Future<void> saveNow() async {
    final book = _bookId;
    final uuid = currentChapterUuid;
    if (book == null || uuid == null) return;
    await _persist(book, uuid, _engine.position.inMilliseconds, _now());
    _lastSave = _now();
  }

  /// Write the resume point. `listenedAt` (the resume-sync last-write-wins key)
  /// advances only when playback actually ran since the previous save (#4650);
  /// an idle save — close the player, app background, re-pair flush, or a seek
  /// while paused — writes the stamp this controller holds (loaded when the book
  /// opened, updated by played saves) so it can never win a sync it hasn't
  /// earned. The position is saved either way. A played save is stamped with the
  /// last time audio was actually playing ([_lastPlayingAt]), not the save's own
  /// time, so a save long after an out-of-band stop doesn't claim fresh listening.
  ///
  /// The idle stamp is the held [_lastListenedAt], never a store read-back: a
  /// resume-sync pull may have put a remote stamp in the store, and re-stamping
  /// the local position with it would make the next sync a tie. No await before
  /// the write, so call order is preserved.
  ///
  /// Nothing is written while the engine does not hold the current chapter
  /// (a load in flight, one not yet at the point it restores, or one that
  /// failed): its position belongs to another source or point, and [uuid]
  /// would label it wrongly (#4722).
  Future<void> _persist(
      String book, String uuid, int positionMs, DateTime now) async {
    if (!_holdsChapter) return;
    final played = _playedSinceSave;
    final prevStamp = _lastListenedAt;
    final iso =
        played ? (_lastPlayingAt ?? now).toUtc().toIso8601String() : prevStamp;
    if (played) {
      _playedSinceSave = false;
      _lastListenedAt = iso;
    }
    try {
      await _store.savePlayback(book, uuid, positionMs, iso);
    } catch (_) {
      // A failed write must not lose "played since the last save".
      // Only for the book this save was for — it may have been switched away.
      if (played && _bookId == book) {
        _playedSinceSave = true;
        _lastListenedAt = prevStamp;
      }
      rethrow;
    }
    if (_bookId == book) {
      _lastSaved = (book: book, uuid: uuid, ms: positionMs);
      _saveCount++;
    }
  }

  /// [saveNow], unless nothing has changed since the last save — so a pulled
  /// row the player could not adopt is not overwritten (#4722).
  Future<void> saveIfChanged() async {
    if (!_unchangedSinceSave()) await saveNow();
  }

  /// True only when nothing has played since the last save and the engine still
  /// sits exactly at [_lastSaved]. Anything unknown reads as changed.
  bool _unchangedSinceSave() {
    final last = _lastSaved;
    return !_playedSinceSave &&
        last != null &&
        last.book == _bookId &&
        last.uuid == currentChapterUuid &&
        last.ms == _engine.position.inMilliseconds;
  }

  /// Save the active book's position if it has changed, then restore another
  /// book at its own resume point — per-book state is preserved across
  /// switches. An unchanged position is not rewritten, so a pulled row the
  /// player could not adopt survives the switch (#4722). [bookTitle]/
  /// [artPath] flow to the media session so the lock-screen/car metadata
  /// updates on every switch (app-21).
  Future<void> switchBook(String bookId, {String bookTitle = '', String? artPath}) async {
    await saveIfChanged();
    // fs-16: flush the prior book's accumulated stats before retargeting.
    final acc = _accumulator;
    if (acc != null) {
      final handoff = acc.switchBook(bookId);
      await _persistStatsHandoff(handoff);
    }
    await openBook(bookId, bookTitle: bookTitle, artPath: artPath);
  }

  /// Adopt a resume point that a resume-sync pull has just written for the open
  /// book: seek to it and take on its `listenedAt`, so the next save doesn't
  /// put the stale local position back over it (#4722). A chapter the engine
  /// does not hold is loaded first; one that cannot load is left alone, and a
  /// load that fails is undone.
  ///
  /// Only while paused — owner decision (2026-11-27): a pull never makes playing
  /// audio jump. A pull for any other book is left for its next [openBook].
  /// Never starts playback.
  Future<void> applyPulledResume(String bookId) async {
    PlaybackPoint saved;
    int i;
    // Goes round again if a chapter load started while this was looking.
    do {
      if (_engine.playing) return;
      // A load in flight would land over the seek: let each one finish first.
      while (_loads.isNotEmpty) {
        await _loads.first;
        if (_engine.playing) return;
      }
      if (_bookId != bookId) return;
      final row = await _store.loadPlayback(bookId);
      if (row == null) return;
      saved = row;
      // The user may have pressed play or switched book during the read.
      if (_bookId != bookId || _engine.playing) return;
      i = _playlist.indexWhere((c) => c.uuid == saved.chapterUuid);
      if (i < 0) return;
      if (i != _index || !_holdsChapter) {
        // Nothing moves for a chapter that cannot load: no prompt either, as
        // the user did nothing.
        if (!await _canLoad(_playlist[i])) return;
        if (_bookId != bookId || _engine.playing) return;
      }
      // An open, or another pull's load, that started meanwhile owns the player.
      if (_openingCount > 0 || _loadingPull) return;
    } while (_loads.isNotEmpty);
    // No await between that last check and the action.
    if (i != _index || !_holdsChapter) {
      return _loadPulledChapter(bookId, i, saved);
    }
    // Adopted before the seek, so a save its position tick triggers carries the
    // pulled stamp. Unsaved local listening is older than the pulled point.
    _lastListenedAt = saved.listenedAt;
    _playedSinceSave = false;
    await _engine.seek(Duration(milliseconds: saved.positionMs));
    if (_bookId == bookId) {
      _lastSaved =
          (book: bookId, uuid: saved.chapterUuid, ms: saved.positionMs);
    }
  }

  /// Load a pulled point in another chapter. Its stamp is adopted only once the
  /// engine is there, so a save during the load cannot write it; a load that
  /// fails puts the player back where it was (#4722).
  Future<void> _loadPulledChapter(
      String bookId, int index, PlaybackPoint saved) async {
    final fromIndex = _index;
    final fromMs = _engine.position.inMilliseconds;
    final played = _playedSinceSave;
    final lastSaved = _lastSaved;
    final saves = _saveCount;
    // So a save during the load writes the held stamp. Audio playing meanwhile
    // sets this again.
    _playedSinceSave = false;
    _loadingPull = true;
    try {
      var loaded = false;
      final loading = _loadIndex(index,
          seekMs: saved.positionMs, signalReplay: false);
      final gen = _streamGen; // this load's, taken before any newer one
      try {
        loaded = await loading;
      } catch (e) {
        if (kDebugMode) debugPrint('pulled chapter load failed: $e');
      }
      // Switched away: the flags now belong to the other book.
      if (_bookId != bookId) return;
      // A reopen or a newer load: the player is theirs now.
      final superseded = _openingCount > 0 || gen != _streamGen;
      // A save or play since the load began is newer than the record taken
      // before it: keep what that save left, so switchBook does not skip.
      bool untouched() => _saveCount == saves && !_playedSinceSave;
      // A stream that failed since it loaded was not taken either.
      if (loaded && !superseded && _holdsChapter) {
        if (untouched()) {
          _lastListenedAt = saved.listenedAt;
          _lastSaved =
              (book: bookId, uuid: saved.chapterUuid, ms: saved.positionMs);
        }
        if (index < fromIndex) _bookReplayed.add(bookId);
        return;
      }
      if (!superseded) {
        // Loading again the chapter that just failed is no way back.
        if (index != fromIndex) {
          await _loadIndex(fromIndex, seekMs: fromMs, signalReplay: false);
          if (_bookId != bookId) return;
        }
        if (untouched()) _lastSaved = lastSaved;
      }
      _playedSinceSave = _playedSinceSave || played;
    } finally {
      _loadingPull = false;
    }
  }

  Future<void> skip({required bool forward}) async {
    final action = resolveSkipAction(skipBehavior_,
        forward: forward,
        forwardSeconds: skipForwardSeconds_,
        backwardSeconds: skipBackwardSeconds_);
    switch (action) {
      case SeekBy(:final delta):
        await _userSeek(_engine.position + delta);
      case ChapterStep(:final direction):
        final next = (_pendingPick ?? _index) + direction;
        if (next >= 0 && next < _playlist.length) {
          await _trackLoad(() => _pickIndex(next, userInitiated: true));
        }
    }
  }

  // fs-16: drive the accumulator from the engine's playing-state stream.
  void _onPlayingChanged(bool isPlaying) {
    // Re-broadcast first so the UI/media session update even when no accumulator
    // is wired (the early-return below is stats-only).
    if (!_playing.isClosed) _playing.add(isPlaying);
    // Playing while a chapter loads is not listening to it (#4722).
    if (isPlaying && _holdsChapter) {
      _playedSinceSave = true;
      _lastPlayingAt = _now();
    }
    // Accrual is gated on play/pause intent only. With app-10 LAN streaming
    // (setStreamUrl), a network stall can leave `playing` true while buffering,
    // slightly over-counting listen time — accepted as negligible for brief
    // LAN stalls (spec fs-16 m7).
    final acc = _accumulator;
    if (acc == null) return;
    if (isPlaying) {
      acc.onPlay();
    } else {
      acc.onPause();
    }
  }

  void _onTick(Duration position) {
    // ── Near-end check (runs every tick, before the autosave-throttle block) ──
    final book = _bookId;
    final uuid = currentChapterUuid;
    final dur = _engine.duration;
    // Chapters shorter than kFinishThreshold rely on completionStream exclusively for ticks.
    if (book != null && uuid != null && dur != null && dur > kFinishThreshold) {
      final remaining = dur - position;
      if (remaining <= kFinishThreshold) {
        if (_nearEndTickedUuid != uuid) {
          _nearEndTickedUuid = uuid;
          if (!_chapterCompleted.isClosed) _chapterCompleted.add(uuid);
        }
        final isLast = _index == _playlist.length - 1;
        // I2: only emit the book-finish event while actually playing — a scrub/seek
        // while paused (engine emits a position on seek) must NOT hide the book.
        if (isLast && !_bookFinishEmitted && _engine.playing) {
          _bookFinishEmitted = true;
          if (!_bookCompleted.isClosed) _bookCompleted.add(book);
        }
      }
    }
    // Listening since the last save, whether or not this tick autosaves — so a
    // pause/saveNow between autosaves stamps its own time (#4650).
    if (_engine.playing && book != null && _holdsChapter) {
      _playedSinceSave = true;
      _lastPlayingAt = _now();
    }
    // ── Autosave-throttle block (unchanged) ──────────────────────────────────
    final last = _lastSave;
    final now = _now();
    if (last == null || now.difference(last) >= _autosaveInterval) {
      final book = _bookId;
      final uuid = currentChapterUuid;
      if (book != null && uuid != null) {
        _lastSave = now;
        // Fire-and-forget; _persist reaches the store write with no await first,
        // so call order matches the order of the saves.
        // A failed write is logged, not leaked: _persist already restored
        // "played", so the next save retries (#4650). saveNow still rethrows.
        // debugPrint logs in release builds too, and a drift error carries the
        // write's parameters, so it is gated on kDebugMode.
        _persist(book, uuid, position.inMilliseconds, now).catchError((Object e) {
          if (kDebugMode) debugPrint('autosave failed (will retry): $e');
        });
        // fs-16: tick the accumulator and buffer any drained days.
        _tickStats(book);
      }
    }
  }

  /// Tick the stats accumulator and upsert drained days into the offline buffer.
  void _tickStats(String bookId) {
    final acc = _accumulator;
    final db = _statsDb;
    final session = _sessionId;
    if (acc == null || db == null || session == null) return;
    acc.tick();
    final result = acc.drain();
    for (final day in result.days) {
      db.upsertListenStatAccrual(
        sessionId: session,
        bookId: bookId,
        date: day.date,
        seconds: day.seconds,
      );
    }
  }

  /// Persist the prior book's accumulated stats to the offline buffer.
  Future<void> _persistStatsHandoff(BookHandoff handoff) async {
    final db = _statsDb;
    final session = _sessionId;
    if (db == null || session == null || handoff.days.isEmpty) return;
    for (final day in handoff.days) {
      await db.upsertListenStatAccrual(
        sessionId: session,
        bookId: handoff.bookId,
        date: day.date,
        seconds: day.seconds,
      );
    }
  }

  Future<void> dispose() async {
    await _sub?.cancel();
    await _completionSub?.cancel();
    await _playingSub?.cancel();
    await _playing.close();
    await _nowPlaying.close();
    await _chapterCompleted.close();
    await _bookCompleted.close();
    await _bookReplayed.close();
    await _errorSub?.cancel();
    await _downloadToPlay.close();
    await _streaming?.proxy.dispose();
    await _engine.dispose();
  }
}
