import 'dart:async';

import 'package:drift/native.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:castwright/src/data/audio_engine.dart';
import 'package:castwright/src/data/companion_runtime.dart';
import 'package:castwright/src/data/file_store.dart';
import 'package:castwright/src/data/library_database.dart';
import 'package:castwright/src/data/loopback_proxy.dart';
import 'package:castwright/src/data/player_controller.dart';
import 'package:castwright/src/data/playback_store.dart';
import 'package:castwright/src/data/resume_sync_service.dart';
import 'package:castwright/src/domain/activate_book.dart';
import 'package:castwright/src/domain/resume_reconcile.dart';
import 'package:castwright/src/domain/skip_behavior.dart';

class FakeAudioEngine implements AudioEngine {
  final List<String> calls = [];
  final StreamController<Duration> _pos = StreamController<Duration>.broadcast();
  Duration _position = Duration.zero;
  String? loadedPath;

  /// When true, [setStreamUrl] throws instead of succeeding — simulates the
  /// initial-load throw channel (app-10 §6/§7) that the real `just_audio`
  /// adapter can hit (e.g. a bad loopback connect) before any error-stream
  /// event fires.
  bool throwOnStream = false;

  // Mutable duration so tests can inject a known chapter length.
  Duration? _duration;
  final StreamController<Duration?> _durationCtl =
      StreamController<Duration?>.broadcast();

  @override
  Duration get position => _position;
  @override
  Stream<Duration> get positionStream => _pos.stream;
  @override
  Duration? get duration => _duration;
  @override
  Stream<Duration?> get durationStream => _durationCtl.stream;

  /// Inject a chapter duration (mirrors how [emitCompletion] works).
  void emitDuration(Duration d) {
    _duration = d;
    _durationCtl.add(d);
  }

  /// Alias used by the near-end tests — same as [emit] but named for clarity.
  void emitPosition(Duration p) => emit(p);

  final _completionCtl = StreamController<void>.broadcast();
  @override
  Stream<void> get completionStream => _completionCtl.stream;
  void emitCompletion() => _completionCtl.add(null);

  final _errorCtl = StreamController<Object>.broadcast();
  @override
  Stream<Object> get errorStream => _errorCtl.stream;
  void emitError(Object e) => _errorCtl.add(e);

  @override
  Future<void> setFilePath(String path) async {
    loadedPath = path;
    _position = Duration.zero;
    calls.add('set:$path');
  }

  /// When set, [setStreamUrl] suspends on this gate before it confirms — lets a
  /// test fire a late error from the OUTGOING stream *while* the incoming stream
  /// is still loading (the app-10 misattribution window, #1579).
  Completer<void>? streamGate;

  @override
  Future<void> setStreamUrl(String url, {Map<String, String>? headers}) async {
    if (throwOnStream) {
      throw Exception('stream load failed');
    }
    final gate = streamGate;
    if (gate != null) await gate.future;
    loadedPath = url;
    _position = Duration.zero;
    calls.add('stream:$url');
  }

  bool _playing = false;
  final _playingCtl = StreamController<bool>.broadcast();
  @override
  bool get playing => _playing;
  @override
  Stream<bool> get playingStream => _playingCtl.stream;
  @override
  Future<void> play() async {
    _playing = true;
    _playingCtl.add(true);
    calls.add('play');
  }

  @override
  Future<void> pause() async {
    _playing = false;
    _playingCtl.add(false);
    calls.add('pause');
  }
  @override
  Future<void> seek(Duration p) async {
    _position = p;
    calls.add('seek:${p.inMilliseconds}');
  }

  @override
  Future<void> setSpeed(double s) async => calls.add('speed:$s');
  @override
  Future<void> setVolumeBoost(double db) async => calls.add('boost:$db');
  @override
  Future<void> dispose() async {
    await _pos.close();
    await _playingCtl.close();
    await _completionCtl.close();
    await _durationCtl.close();
    await _errorCtl.close();
  }

  void emit(Duration p) {
    _position = p;
    _pos.add(p);
  }
}

/// Reports a stream error while the next seek is still in progress.
class SeekErrorEngine extends FakeAudioEngine {
  bool errorOnNextSeek = false;

  @override
  Future<void> seek(Duration p) async {
    await super.seek(p);
    if (errorOnNextSeek) {
      errorOnNextSeek = false;
      emitError(Exception('stream dropped'));
      await Future<void>.delayed(Duration.zero);
    }
  }
}

class FakeProxy implements LoopbackProxy {
  int starts = 0;
  final List<Uri> registered = [];
  @override
  int? lastUpstreamStatus;
  int clears = 0;
  bool disposed = false;

  @override
  Future<void> start() async => starts++;
  @override
  Uri register({required Uri upstream}) {
    registered.add(upstream);
    return Uri.parse('http://127.0.0.1:9/s/id');
  }
  @override
  void clearMapping() => clears++;
  @override
  Future<void> dispose() async => disposed = true;
}

class MemPlaybackStore implements PlaybackStore {
  final Map<String, PlaybackPoint> map = {};
  @override
  Future<void> savePlayback(String b, String u, int ms, String iso) async =>
      map[b] = PlaybackPoint(chapterUuid: u, positionMs: ms, listenedAt: iso);
  @override
  Future<PlaybackPoint?> loadPlayback(String b) async => map[b];
}

/// Store with a held read and an optional failing write, logging the write
/// order — for the #4650 ordering / failure tests.
class GatedStore extends MemPlaybackStore {
  Completer<void>? gate;
  final List<String> writes = [];
  bool failNextSave = false;

  /// When set, the NEXT write waits on this, then throws.
  Completer<void>? holdThenFail;
  @override
  Future<PlaybackPoint?> loadPlayback(String b) async {
    final snap = map[b];
    final g = gate;
    if (g != null) await g.future;
    return snap;
  }

  @override
  Future<void> savePlayback(String b, String u, int ms, String iso) async {
    final hold = holdThenFail;
    if (hold != null) {
      holdThenFail = null;
      await hold.future;
      throw StateError('disk full');
    }
    if (failNextSave) {
      failNextSave = false;
      throw StateError('disk full');
    }
    writes.add('$ms@$iso');
    map[b] = PlaybackPoint(chapterUuid: u, positionMs: ms, listenedAt: iso);
  }
}

class FakeProgressApi implements ListenProgressApi {
  FakeProgressApi(this.remote);
  RemoteProgress? remote;
  @override
  Future<RemoteProgress?> getListenProgress(String bookId) async => remote;
  @override
  Future<void> putListenProgress(String bookId,
      {required int chapterId,
      required double currentSec,
      required String listenedAt}) async {}
}

/// Records every PUT, so a test can see what a sync pushed.
class RecordingProgressApi extends FakeProgressApi {
  RecordingProgressApi(super.remote);
  final List<String> puts = [];
  @override
  Future<void> putListenProgress(String bookId,
      {required int chapterId,
      required double currentSec,
      required String listenedAt}) async {
    puts.add('$bookId|$chapterId|$currentSec|$listenedAt');
  }
}

/// Holds the next [setSpeed] on [speedGate], once.
class SpeedGateEngine extends FakeAudioEngine {
  Completer<void>? speedGate;
  @override
  Future<void> setSpeed(double s) async {
    final g = speedGate;
    speedGate = null;
    if (g != null) await g.future;
    await super.setSpeed(s);
  }
}

/// Holds the next [setSpeed] or [setVolumeBoost] (per [gateBoost]) on [gate],
/// once, completing [holding] when the hold begins — the window after a load's
/// source is set and before its restore seek (#4722).
class PostLoadGateEngine extends FakeAudioEngine {
  PostLoadGateEngine({required this.gateBoost});
  final bool gateBoost;
  Completer<void>? gate;
  final Completer<void> holding = Completer<void>();

  Future<void> _hold() async {
    final g = gate;
    gate = null;
    if (g == null) return;
    holding.complete();
    await g.future;
  }

  @override
  Future<void> setSpeed(double s) async {
    if (!gateBoost) await _hold();
    await super.setSpeed(s);
  }

  @override
  Future<void> setVolumeBoost(double db) async {
    if (gateBoost) await _hold();
    await super.setVolumeBoost(db);
  }
}

/// Holds each [setSpeed] on the next of [speedGates], in call order.
class QueuedSpeedGateEngine extends FakeAudioEngine {
  final List<Completer<void>> speedGates = [];
  @override
  Future<void> setSpeed(double s) async {
    if (speedGates.isNotEmpty) await speedGates.removeAt(0).future;
    await super.setSpeed(s);
  }
}

/// Throws from the next [setVolumeBoost] once, when [failBoostOnce] is set.
class BoostThrowsOnceEngine extends FakeAudioEngine {
  bool failBoostOnce = false;
  @override
  Future<void> setVolumeBoost(double db) async {
    if (failBoostOnce) {
      failBoostOnce = false;
      throw Exception('boost failed');
    }
    await super.setVolumeBoost(db);
  }
}

/// Holds the next write on [hold], then lets it succeed.
class HeldWriteStore extends MemPlaybackStore {
  Completer<void>? hold;
  @override
  Future<void> savePlayback(String b, String u, int ms, String iso) async {
    final h = hold;
    hold = null;
    if (h != null) await h.future;
    await super.savePlayback(b, u, ms, iso);
  }
}

List<PlayableChapter> playlistB1 = const [
  PlayableChapter(uuid: 'u1', path: '/b1/u1/audio.mp3'),
  PlayableChapter(uuid: 'u2', path: '/b1/u2/audio.mp3'),
  PlayableChapter(uuid: 'u3', path: '/b1/u3/audio.mp3'),
];

PlayerController make(
  FakeAudioEngine engine,
  MemPlaybackStore store, {
  SkipButtonBehavior behavior = SkipButtonBehavior.seek,
  DateTime Function()? now,
  Map<String, List<PlayableChapter>>? playlists,
}) {
  final lists = playlists ?? {'b1': playlistB1};
  return PlayerController(
    audioEngine: engine,
    playbackStore: store,
    playlistLoader: (bookId) async => lists[bookId] ?? const [],
    skipBehavior: behavior,
    clock: now ?? () => DateTime.utc(2026, 6, 6, 12),
    saveInterval: const Duration(seconds: 10),
  );
}

/// Build a player wired to the stats accumulator. [nowMs] is a mutable box —
/// the caller changes it between steps to advance the injected clock.
PlayerController makeWithStats(
  FakeAudioEngine engine,
  MemPlaybackStore store,
  LibraryDatabase db,
  List<int> nowMs, {
  String sessionId = 'sess1',
  String localDate = '2026-06-14',
  Map<String, List<PlayableChapter>>? playlists,
}) {
  final lists = playlists ?? {'b1': playlistB1};
  return PlayerController(
    audioEngine: engine,
    playbackStore: store,
    playlistLoader: (bookId) async => lists[bookId] ?? const [],
    clock: () => DateTime.fromMillisecondsSinceEpoch(nowMs[0]),
    saveInterval: const Duration(seconds: 10),
    statsDb: db,
    sessionId: sessionId,
    localDate: () => localDate,
  );
}

void main() {
  group('PlayerController', () {
    test('openBook with no saved point prepares the first chapter at 0', () async {
      final engine = FakeAudioEngine();
      final pc = make(engine, MemPlaybackStore());
      await pc.openBook('b1');
      expect(engine.loadedPath, '/b1/u1/audio.mp3');
      expect(pc.currentChapterUuid, 'u1');
      await pc.dispose();
    });

    test('openBook restores the saved chapter + position', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()
        ..map['b1'] = const PlaybackPoint(chapterUuid: 'u2', positionMs: 5000);
      final pc = make(engine, store);
      await pc.openBook('b1');
      expect(engine.loadedPath, '/b1/u2/audio.mp3');
      expect(engine.calls, contains('seek:5000'));
      expect(pc.currentChapterUuid, 'u2');
      await pc.dispose();
    });

    test('switchBook saves the current position then restores the other book', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore();
      final pc = make(engine, store, playlists: {
        'b1': playlistB1,
        'b2': const [PlayableChapter(uuid: 'x1', path: '/b2/x1/audio.mp3')],
      });
      await pc.openBook('b1');
      engine.emit(const Duration(milliseconds: 4200));
      await pc.switchBook('b2');
      // b1's position was persisted on switch.
      expect(store.map['b1']!.chapterUuid, 'u1');
      expect(store.map['b1']!.positionMs, 4200);
      // b2 is now active.
      expect(engine.loadedPath, '/b2/x1/audio.mp3');
      expect(pc.currentBookId, 'b2');
      await pc.dispose();
    });

    test('switchBook forwards bookTitle + artPath to openBook (media metadata)', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore();
      final pc = make(engine, store, playlists: {
        'A': const [PlayableChapter(uuid: 'A-c1', path: '/x/A-c1.mp3')],
        'B': const [PlayableChapter(uuid: 'B-c1', path: '/x/B-c1.mp3')],
      });
      await pc.openBook('A', bookTitle: 'Book A', artPath: '/art/a.jpg');
      NowPlaying? np;
      final sub = pc.nowPlayingStream.listen((n) => np = n);
      await pc.switchBook('B', bookTitle: 'Book B', artPath: '/art/b.jpg');
      await Future<void>.delayed(Duration.zero);
      expect(np?.album, 'Book B');
      expect(np?.artPath, '/art/b.jpg');
      await sub.cancel();
      await pc.dispose();
    });

    test('autosave persists at most once per interval', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore();
      var t = DateTime.utc(2026, 6, 6, 12);
      final pc = make(engine, store, now: () => t);
      await pc.openBook('b1');

      engine.emit(const Duration(seconds: 3)); // +3s since open, no save yet
      await Future<void>.delayed(Duration.zero);
      expect(store.map['b1'], isNull);

      t = t.add(const Duration(seconds: 11)); // cross the 10s interval
      engine.emit(const Duration(seconds: 14));
      await Future<void>.delayed(Duration.zero);
      expect(store.map['b1']!.positionMs, 14000);
      await pc.dispose();
    });

    // #4650: listenedAt is the resume-sync last-write-wins key, so only real
    // playback may advance it.
    test('a save after playback advances listenedAt', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()
        ..map['b1'] = const PlaybackPoint(
            chapterUuid: 'u1', positionMs: 0, listenedAt: '2026-06-01T00:00:00Z');
      var t = DateTime.utc(2026, 6, 6, 12);
      final pc = make(engine, store, now: () => t);
      await pc.openBook('b1');
      await pc.play();
      await Future<void>.delayed(Duration.zero);
      engine.emit(const Duration(seconds: 5));
      await pc.saveNow();
      expect(store.map['b1']!.listenedAt, '2026-06-06T12:00:00.000Z');
      expect(store.map['b1']!.positionMs, 5000);
      await pc.dispose();
    });

    test('a second save with no playback keeps the previous listenedAt',
        () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore();
      var t = DateTime.utc(2026, 6, 6, 12);
      final pc = make(engine, store, now: () => t);
      await pc.openBook('b1');
      await pc.play();
      await Future<void>.delayed(Duration.zero);
      await pc.pause(); // played since open -> stamps
      final stamped = store.map['b1']!.listenedAt;
      expect(stamped, '2026-06-06T12:00:00.000Z');

      t = t.add(const Duration(hours: 3)); // idle: background / close / re-pair
      engine.emit(const Duration(seconds: 42)); // paused seek moves the position
      await pc.saveNow();
      expect(store.map['b1']!.listenedAt, stamped);
      expect(store.map['b1']!.positionMs, 42000,
          reason: 'the position is still saved');
      await pc.dispose();
    });

    test('a pause after an autosave tick stamps the pause time, not the tick',
        () async {
      final engine = FakeAudioEngine();
      final store = GatedStore();
      var t = DateTime.utc(2026, 6, 6, 12);
      final pc = make(engine, store, now: () => t);
      await pc.openBook('b1');
      await pc.play();
      await Future<void>.delayed(Duration.zero);
      t = t.add(const Duration(seconds: 10));
      engine.emit(const Duration(seconds: 10)); // autosave tick while playing
      await Future<void>.delayed(Duration.zero);
      t = t.add(const Duration(seconds: 9));
      engine.emit(const Duration(seconds: 19)); // under the throttle: no save
      await Future<void>.delayed(Duration.zero);
      await pc.pause();
      expect(store.map['b1']!.listenedAt, '2026-06-06T12:00:19.000Z');
      await pc.dispose();
    });

    test('saveNow while still playing (background) stamps now', () async {
      final engine = FakeAudioEngine();
      final store = GatedStore();
      var t = DateTime.utc(2026, 6, 6, 12);
      final pc = make(engine, store, now: () => t);
      await pc.openBook('b1');
      await pc.play();
      await Future<void>.delayed(Duration.zero);
      t = t.add(const Duration(seconds: 10));
      engine.emit(const Duration(seconds: 10));
      await Future<void>.delayed(Duration.zero);
      t = t.add(const Duration(seconds: 5));
      engine.emit(const Duration(seconds: 15));
      await Future<void>.delayed(Duration.zero);
      await pc.saveNow();
      expect(store.map['b1']!.listenedAt, '2026-06-06T12:00:15.000Z');
      await pc.dispose();
    });

    test('a failed save keeps "played since save" for the next save', () async {
      final engine = FakeAudioEngine();
      final store = GatedStore()
        ..map['b1'] = const PlaybackPoint(
            chapterUuid: 'u1', positionMs: 0, listenedAt: '2026-06-01T00:00:00Z');
      var t = DateTime.utc(2026, 6, 6, 12);
      final pc = make(engine, store, now: () => t);
      await pc.openBook('b1');
      await pc.play();
      await Future<void>.delayed(Duration.zero);
      store.failNextSave = true;
      await expectLater(pc.saveNow(), throwsStateError);
      t = t.add(const Duration(seconds: 5));
      engine.emit(const Duration(seconds: 5)); // still playing, as real playback
      await Future<void>.delayed(Duration.zero);
      await pc.saveNow();
      expect(store.map['b1']!.listenedAt, '2026-06-06T12:00:05.000Z');
      await pc.dispose();
    });

    // Re-opening the same book re-reads the stamp from the store, so only the
    // restored "played" flag (not the held stamp) can make the next save stamp.
    test('a failed save keeps "played" across a same-book reopen', () async {
      final engine = FakeAudioEngine();
      final store = GatedStore()
        ..map['b1'] = const PlaybackPoint(
            chapterUuid: 'u1', positionMs: 0, listenedAt: '2026-06-01T00:00:00Z');
      var t = DateTime.utc(2026, 6, 6, 12);
      final pc = make(engine, store, now: () => t);
      await pc.openBook('b1');
      await pc.play();
      await Future<void>.delayed(Duration.zero);
      store.failNextSave = true;
      await expectLater(pc.saveNow(), throwsStateError);
      await pc.openBook('b1');
      await pc.saveNow();
      expect(store.map['b1']!.listenedAt, '2026-06-06T12:00:00.000Z');
      await pc.dispose();
    });

    test('a failed autosave tick leaks no unhandled error and keeps "played" '
        'for the next save', () async {
      final engine = FakeAudioEngine();
      final store = GatedStore();
      var t = DateTime.utc(2026, 6, 6, 12);
      final uncaught = <Object>[];
      final pc = runZonedGuarded(
          () => make(engine, store, now: () => t), (e, _) => uncaught.add(e))!;
      await pc.openBook('b1');
      await pc.play();
      await Future<void>.delayed(Duration.zero);
      store.failNextSave = true;
      t = t.add(const Duration(seconds: 10));
      engine.emit(const Duration(seconds: 10)); // autosave tick, write fails
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);
      expect(uncaught, isEmpty);
      await pc.saveNow(); // still marked played, so this stamps
      expect(store.map['b1']!.listenedAt, '2026-06-06T12:00:10.000Z');
      await pc.dispose();
    });

    // just_audio pauses itself (headset unplug, Bluetooth / car disconnect,
    // focus loss) without PlayerController.pause(), so nothing saves at the stop.
    test('an out-of-band engine stop, then a much later save, stamps the time '
        'audio stopped — so a sync does not push over a newer remote', () async {
      final engine = FakeAudioEngine();
      final store = GatedStore()
        ..map['b1'] = const PlaybackPoint(
            chapterUuid: 'u1', positionMs: 0, listenedAt: '2026-06-01T00:00:00Z');
      final sync = ResumeSyncService(
          progressApi: FakeProgressApi(const RemoteProgress(
              chapterUuid: 'u1',
              chapterId: 1,
              currentSec: 3000,
              updatedAt: '2026-06-06T19:00:00.000Z')),
          playbackStore: store,
          chapterIdResolver: (_, _) async => 1);
      var t = DateTime.utc(2026, 6, 6, 18);
      final pc = make(engine, store, now: () => t);
      await pc.openBook('b1');
      await pc.play();
      await Future<void>.delayed(Duration.zero);
      t = t.add(const Duration(seconds: 10));
      engine.emit(const Duration(seconds: 10)); // autosave 18:00:10
      await Future<void>.delayed(Duration.zero);
      t = t.add(const Duration(seconds: 5));
      engine.emit(const Duration(seconds: 15)); // still listening at 18:00:15
      await Future<void>.delayed(Duration.zero);
      await engine.pause(); // out-of-band stop at 18:00:15
      await Future<void>.delayed(Duration.zero);
      t = DateTime.utc(2026, 6, 6, 19, 30); // app opened + backgrounded later
      await pc.saveNow();
      expect(store.map['b1']!.listenedAt, '2026-06-06T18:00:15.000Z');
      expect(await sync.syncBook('b1'), ResumeAction.pullRemote);
      await pc.dispose();
    });

    // just_audio leaves `playing` true after the last chapter ends and the
    // position stream is distinct(), so no tick arrives after the end.
    test('a save hours after the book finished stamps the end time', () async {
      final engine = FakeAudioEngine();
      final store = GatedStore();
      var t = DateTime.utc(2026, 6, 6, 18);
      final pc = make(engine, store,
          now: () => t,
          playlists: {
            'b1': const [PlayableChapter(uuid: 'u1', path: '/b1/u1/audio.mp3')],
          });
      await pc.openBook('b1');
      await pc.play();
      await Future<void>.delayed(Duration.zero);
      t = t.add(const Duration(seconds: 10));
      engine.emit(const Duration(seconds: 10)); // autosave 18:00:10
      await Future<void>.delayed(Duration.zero);
      t = t.add(const Duration(seconds: 4));
      engine.emit(const Duration(seconds: 14)); // last tick before the end
      await Future<void>.delayed(Duration.zero);
      engine.emitCompletion(); // `playing` stays true, no further ticks
      await Future<void>.delayed(Duration.zero);
      t = DateTime.utc(2026, 6, 6, 21);
      await pc.saveNow();
      expect(store.map['b1']!.listenedAt, '2026-06-06T18:00:14.000Z');
      await pc.dispose();
    });

    // The `false` edge of a late pause() is not when listening ended: the engine
    // reports `playing` until something pauses it, so the stamp stays the last tick.
    test('a pause() hours after the book finished stamps the last tick, not '
        'the pause', () async {
      final engine = FakeAudioEngine();
      final store = GatedStore();
      var t = DateTime.utc(2026, 6, 6, 18);
      final pc = make(engine, store,
          now: () => t,
          playlists: {
            'b1': const [PlayableChapter(uuid: 'u1', path: '/b1/u1/audio.mp3')],
          });
      await pc.openBook('b1');
      await pc.play();
      await Future<void>.delayed(Duration.zero);
      t = t.add(const Duration(seconds: 10));
      engine.emit(const Duration(seconds: 10)); // autosave 18:00:10
      await Future<void>.delayed(Duration.zero);
      t = t.add(const Duration(seconds: 4));
      engine.emit(const Duration(seconds: 14)); // last tick before the end
      await Future<void>.delayed(Duration.zero);
      engine.emitCompletion(); // `playing` stays true, no further ticks
      await Future<void>.delayed(Duration.zero);
      t = DateTime.utc(2026, 6, 6, 21);
      await pc.pause(); // e.g. leaving the player pane: pause, then sync
      expect(store.map['b1']!.listenedAt, '2026-06-06T18:00:14.000Z');
      await pc.dispose();
    });

    // The play edge dates a play that has no tick yet; without it a resume would
    // reuse the previous session's `_lastPlayingAt`.
    test('a save after a resume but before its first tick stamps the play time',
        () async {
      final engine = FakeAudioEngine();
      final store = GatedStore();
      var t = DateTime.utc(2026, 6, 6, 18);
      final pc = make(engine, store, now: () => t);
      await pc.openBook('b1');
      await pc.play();
      await Future<void>.delayed(Duration.zero);
      t = t.add(const Duration(seconds: 5));
      engine.emit(const Duration(seconds: 5));
      await Future<void>.delayed(Duration.zero);
      await pc.pause();
      expect(store.map['b1']!.listenedAt, '2026-06-06T18:00:05.000Z');
      t = DateTime.utc(2026, 6, 6, 20);
      await pc.play(); // buffering: no tick yet
      await Future<void>.delayed(Duration.zero);
      await pc.saveNow(); // e.g. the app is backgrounded
      expect(store.map['b1']!.listenedAt, '2026-06-06T20:00:00.000Z');
      await pc.dispose();
    });

    test('a failed save of a switched-away book does not mark the new book '
        'played', () async {
      final engine = FakeAudioEngine();
      final store = GatedStore();
      var t = DateTime.utc(2026, 6, 6, 12);
      // Built in a guarded zone so a leaked tick-save error is collected
      // (and asserted absent) rather than failing the test run.
      final uncaught = <Object>[];
      final pc = runZonedGuarded(
          () => make(engine, store, now: () => t, playlists: {
                'b1': playlistB1,
                'b2': const [
                  PlayableChapter(uuid: 'v1', path: '/b2/v1/audio.mp3')
                ],
              }),
          (e, _) => uncaught.add(e))!;
      await pc.openBook('b1');
      await pc.play();
      await Future<void>.delayed(Duration.zero);
      final hold = Completer<void>();
      store.holdThenFail = hold;
      t = t.add(const Duration(seconds: 10));
      engine.emit(const Duration(seconds: 10)); // autosave for b1, held
      await Future<void>.delayed(Duration.zero);
      await engine.pause();
      await pc.openBook('b2'); // car browse: no saveNow on the outgoing book
      hold.complete(); // b1's write now fails
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);
      expect(uncaught, isEmpty);
      expect(store.writes, isEmpty, reason: 'b1\'s write really failed');
      t = t.add(const Duration(hours: 1));
      await pc.saveNow(); // b2 was never played
      expect(store.map['b2']!.listenedAt, isEmpty);
      await pc.dispose();
    });

    test('opening another book clears the outgoing book\'s played state',
        () async {
      final engine = FakeAudioEngine();
      final store = GatedStore();
      final pc = make(engine, store, playlists: {
        'b1': playlistB1,
        'b2': const [PlayableChapter(uuid: 'v1', path: '/b2/v1/audio.mp3')],
      });
      await pc.openBook('b1');
      await pc.play();
      await Future<void>.delayed(Duration.zero);
      await engine.pause();
      await Future<void>.delayed(Duration.zero);
      await pc.openBook('b2'); // no saveNow on the outgoing book
      await pc.saveNow();
      expect(store.map['b2']!.listenedAt, isEmpty);
      await pc.dispose();
    });

    test('an idle save after a resume-sync pull keeps the local stamp, so the '
        'next sync still pulls', () async {
      final engine = FakeAudioEngine();
      final store = GatedStore()
        ..map['b1'] = const PlaybackPoint(
            chapterUuid: 'u1',
            positionMs: 100000,
            listenedAt: '2026-06-01T10:00:00.000Z');
      final sync = ResumeSyncService(
          progressApi: FakeProgressApi(const RemoteProgress(
              chapterUuid: 'u1',
              chapterId: 1,
              currentSec: 900,
              updatedAt: '2026-06-02T20:00:00.000Z')),
          playbackStore: store,
          chapterIdResolver: (_, _) async => 1);
      final pc = make(engine, store, now: () => DateTime.utc(2026, 6, 3, 9));
      await pc.openBook('b1');
      expect(await sync.syncBook('b1'), ResumeAction.pullRemote);
      await pc.saveNow(); // background, never pressed play
      expect(await sync.syncBook('b1'), ResumeAction.pullRemote,
          reason: 'the idle save must not carry the remote stamp');
      await pc.dispose();
    });

    test('a paused tick then play + saveNow: the later save is written last',
        () async {
      final engine = FakeAudioEngine();
      final store = GatedStore()
        ..map['b1'] = const PlaybackPoint(
            chapterUuid: 'u1', positionMs: 0, listenedAt: '2026-06-01T00:00:00Z');
      var t = DateTime.utc(2026, 6, 6, 12);
      final pc = make(engine, store, now: () => t);
      await pc.openBook('b1');
      t = t.add(const Duration(seconds: 11));
      store.gate = Completer<void>(); // a held read must not reorder writes
      engine.emit(const Duration(seconds: 3)); // paused tick past the throttle
      await Future<void>.delayed(Duration.zero);
      await pc.play();
      await Future<void>.delayed(Duration.zero);
      final save = pc.saveNow();
      await Future<void>.delayed(Duration.zero);
      store.gate!.complete();
      await save;
      await Future<void>.delayed(Duration.zero);
      expect(store.writes.last, '3000@2026-06-06T12:00:11.000Z');
      await pc.dispose();
    });

    test('an idle save of a never-played book stamps nothing', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore();
      final pc = make(engine, store);
      await pc.openBook('b1');
      await pc.saveNow();
      expect(store.map['b1']!.listenedAt, isEmpty);
      await pc.dispose();
    });

    test('skip in seek mode seeks +30s forward', () async {
      final engine = FakeAudioEngine();
      final pc = make(engine, MemPlaybackStore());
      await pc.openBook('b1');
      engine.emit(const Duration(seconds: 20));
      await pc.skip(forward: true);
      expect(engine.calls, contains('seek:50000')); // 20s + 30s
      await pc.dispose();
    });

    test('skip honours the configured forward seconds (app-13)', () async {
      final engine = FakeAudioEngine();
      final pc = make(engine, MemPlaybackStore());
      pc.skipForwardSeconds_ = 45;
      await pc.openBook('b1');
      engine.emit(const Duration(seconds: 10));
      await pc.skip(forward: true);
      expect(engine.calls, contains('seek:55000')); // 10s + 45s
      await pc.dispose();
    });

    test('skip back never seeks below zero', () async {
      final engine = FakeAudioEngine();
      final pc = make(engine, MemPlaybackStore());
      await pc.openBook('b1');
      engine.emit(const Duration(seconds: 5));
      await pc.skip(forward: false); // -15s -> clamp to 0
      expect(engine.calls, contains('seek:0'));
      await pc.dispose();
    });

    test('skip in chapter mode advances to the next chapter', () async {
      final engine = FakeAudioEngine();
      final pc = make(engine, MemPlaybackStore(),
          behavior: SkipButtonBehavior.chapter);
      await pc.openBook('b1'); // u1
      await pc.skip(forward: true);
      expect(pc.currentChapterUuid, 'u2');
      expect(engine.loadedPath, '/b1/u2/audio.mp3');
      await pc.dispose();
    });

    test('volume boost is applied and re-applied on each chapter load', () async {
      final engine = FakeAudioEngine();
      final pc = make(engine, MemPlaybackStore(),
          behavior: SkipButtonBehavior.chapter);
      await pc.openBook('b1');
      await pc.setVolumeBoost(8);
      expect(engine.calls, contains('boost:8.0'));
      expect(pc.volumeBoostDb, 8.0);
      engine.calls.clear();
      await pc.skip(forward: true); // next chapter
      expect(engine.calls, contains('boost:8.0')); // persisted across chapters
      await pc.dispose();
    });

    test('nowPlayingStream emits chapter + book metadata on load', () async {
      final engine = FakeAudioEngine();
      final pc = make(engine, MemPlaybackStore(), playlists: {
        'b1': const [
          PlayableChapter(
              uuid: 'u1', path: '/b1/u1/a.mp3', title: 'Intro', durationSec: 60),
        ],
      });
      final events = <NowPlaying?>[];
      final sub = pc.nowPlayingStream.listen(events.add);
      await pc.openBook('b1', bookTitle: 'My Book', artPath: '/art.jpg');
      await Future<void>.delayed(Duration.zero);
      final np = events.whereType<NowPlaying>().last;
      expect(np.title, 'Intro');
      expect(np.album, 'My Book');
      expect(np.artPath, '/art.jpg');
      expect(np.duration, const Duration(seconds: 60));
      await sub.cancel();
      await pc.dispose();
    });

    test('emits the finished chapter uuid on completion (app-4)', () async {
      final engine = FakeAudioEngine();
      final pc = make(engine, MemPlaybackStore());
      final done = <String>[];
      final sub = pc.chapterCompletedStream.listen(done.add);
      await pc.openBook('b1'); // u1
      engine.emitCompletion();
      await Future<void>.delayed(Duration.zero);
      expect(done, contains('u1'));
      await sub.cancel();
      await pc.dispose();
    });

    test('isInUse is true only for the currently-loaded chapter', () async {
      final engine = FakeAudioEngine();
      final pc = make(engine, MemPlaybackStore());
      await pc.openBook('b1');
      expect(pc.isInUse('u1'), isTrue);
      expect(pc.isInUse('u2'), isFalse);
      await pc.dispose();
    });

    test('near-end position ticks the chapter without waiting for completion',
        () async {
      // 2-chapter book so 'u2' is the last chapter; we play chapter 1 (u1).
      final engine = FakeAudioEngine();
      final pc = make(engine, MemPlaybackStore(), playlists: {
        'b1': const [
          PlayableChapter(uuid: 'u1', path: '/b1/u1/audio.mp3'),
          PlayableChapter(uuid: 'u2', path: '/b1/u2/audio.mp3'),
        ],
      });
      final done = <String>[];
      final sub = pc.chapterCompletedStream.listen(done.add);
      await pc.openBook('b1'); // starts at u1 (non-last)
      engine.emitDuration(const Duration(seconds: 60));
      engine.emitPosition(const Duration(seconds: 51)); // remaining 9s <= 10s
      await Future<void>.delayed(Duration.zero);
      expect(done, ['u1']);
      // A second near-end tick must NOT re-emit for the same chapter.
      engine.emitPosition(const Duration(seconds: 52));
      await Future<void>.delayed(Duration.zero);
      expect(done, ['u1']);
      await sub.cancel();
      await pc.dispose();
    });

    test('last chapter near-end emits bookCompleted once', () async {
      // 2-chapter book — play chapter 2 (u2 = last).
      final engine = FakeAudioEngine();
      final pc = make(engine, MemPlaybackStore(), playlists: {
        'b1': const [
          PlayableChapter(uuid: 'u1', path: '/b1/u1/audio.mp3'),
          PlayableChapter(uuid: 'u2', path: '/b1/u2/audio.mp3'),
        ],
      });
      final books = <String>[];
      final sub = pc.bookCompletedStream.listen(books.add);
      await pc.openBook('b1');
      await pc.playChapter('u2'); // u2 = last chapter in this 2-chapter list
      engine.emitDuration(const Duration(seconds: 60));
      engine.emitPosition(const Duration(seconds: 55)); // remaining 5s
      await Future<void>.delayed(Duration.zero);
      engine.emitPosition(const Duration(seconds: 56)); // second tick — no re-emit
      await Future<void>.delayed(Duration.zero);
      expect(books, ['b1']);
      await sub.cancel();
      await pc.dispose();
    });

    test('non-last chapter near-end does NOT emit bookCompleted', () async {
      // 2-chapter book, start at u1 (non-last).
      final engine = FakeAudioEngine();
      final pc = make(engine, MemPlaybackStore(), playlists: {
        'b1': const [
          PlayableChapter(uuid: 'u1', path: '/b1/u1/audio.mp3'),
          PlayableChapter(uuid: 'u2', path: '/b1/u2/audio.mp3'),
        ],
      });
      final books = <String>[];
      final sub = pc.bookCompletedStream.listen(books.add);
      await pc.openBook('b1'); // starts at u1 (not last)
      engine.emitDuration(const Duration(seconds: 60));
      engine.emitPosition(const Duration(seconds: 55)); // within threshold
      await Future<void>.delayed(Duration.zero);
      expect(books, isEmpty);
      await sub.cancel();
      await pc.dispose();
    });

    // ── I2: scrub/seek while paused must NOT emit bookCompleted ─────────────

    test(
        'scrub to near-end while paused does NOT emit bookCompleted (I2)',
        () async {
      // Last chapter loaded, engine paused.
      final engine = FakeAudioEngine();
      final pc = make(engine, MemPlaybackStore(), playlists: {
        'b1': const [
          PlayableChapter(uuid: 'u1', path: '/b1/u1/audio.mp3'),
          PlayableChapter(uuid: 'u2', path: '/b1/u2/audio.mp3'),
        ],
      });
      final books = <String>[];
      final sub = pc.bookCompletedStream.listen(books.add);
      await pc.openBook('b1');
      // Load the last chapter (playChapter calls play() internally via
      // PlayerController.play → engine.play). Immediately pause so the engine
      // is in the "paused" state when the scrub position arrives.
      await pc.playChapter('u2'); // sets engine.playing = true
      await engine.pause();       // set engine.playing = false
      engine.emitDuration(const Duration(seconds: 60));
      // Scrub emits a position into the near-end window while paused.
      engine.emitPosition(const Duration(seconds: 55));
      await Future<void>.delayed(Duration.zero);
      expect(books, isEmpty,
          reason: 'scrub while paused must not emit bookCompleted');

      // Now resume playing — same near-end zone must now emit once.
      await engine.play();
      engine.emitPosition(const Duration(seconds: 56)); // still in near-end zone
      await Future<void>.delayed(Duration.zero);
      expect(books, ['b1'],
          reason: 'first tick while playing should emit bookCompleted');

      await sub.cancel();
      await pc.dispose();
    });

    // ── M1: short last chapter emits bookCompleted via completionStream ──────

    test(
        'short last chapter (<= kFinishThreshold) emits bookCompleted via completionStream (M1)',
        () async {
      // Single short chapter: duration 6 s <= kFinishThreshold (10 s).
      // The near-end guard `dur > kFinishThreshold` is never satisfied,
      // so bookCompleted must come from the completionStream handler instead.
      final engine = FakeAudioEngine();
      final pc = make(engine, MemPlaybackStore(), playlists: {
        'b1': const [
          PlayableChapter(uuid: 'u1', path: '/b1/u1/audio.mp3'),
        ],
      });
      final books = <String>[];
      final sub = pc.bookCompletedStream.listen(books.add);
      await pc.openBook('b1');
      engine.emitDuration(const Duration(seconds: 6)); // short chapter
      // No position tick into near-end zone — fire the engine's end-of-file event.
      engine.emitCompletion();
      await Future<void>.delayed(Duration.zero);
      expect(books, ['b1'],
          reason: 'short last chapter must emit bookCompleted via completionStream');
      // Must not double-fire.
      expect(books.length, 1);

      await sub.cancel();
      await pc.dispose();
    });

    // ── M1+I2 interaction: long chapter dedup — completionStream must not ────
    // ── double-fire when near-end already emitted _bookFinishEmitted=true. ───

    test(
        'long last chapter: near-end emit dedups completionStream (no double-fire)',
        () async {
      final engine = FakeAudioEngine();
      final pc = make(engine, MemPlaybackStore(), playlists: {
        'b1': const [
          PlayableChapter(uuid: 'u1', path: '/b1/u1/audio.mp3'),
        ],
      });
      final books = <String>[];
      final sub = pc.bookCompletedStream.listen(books.add);
      await pc.openBook('b1');
      await engine.play();
      engine.emitDuration(const Duration(seconds: 60));
      // Near-end tick fires bookCompleted first.
      engine.emitPosition(const Duration(seconds: 55));
      await Future<void>.delayed(Duration.zero);
      expect(books, ['b1']);
      // Engine fires completionStream — must NOT double-fire.
      engine.emitCompletion();
      await Future<void>.delayed(Duration.zero);
      expect(books.length, 1, reason: 'completionStream must not double-fire after near-end');

      await sub.cancel();
      await pc.dispose();
    });

    test(
        'single-chapter book: replay re-emits chapterCompleted and bookCompleted',
        () async {
      // The only chapter (u1) is also the last (index 0 == length-1).
      // Before the fix, _bookFinishEmitted is never cleared by _loadIndex
      // (because `index != _playlist.length - 1` is always false), so a
      // replay never fires bookCompletedStream a second time.
      final engine = FakeAudioEngine();
      final pc = make(engine, MemPlaybackStore(), playlists: {
        'b1': const [
          PlayableChapter(uuid: 'u1', path: '/b1/u1/audio.mp3'),
        ],
      });
      final chapters = <String>[];
      final books = <String>[];
      final chSub = pc.chapterCompletedStream.listen(chapters.add);
      final bkSub = pc.bookCompletedStream.listen(books.add);

      // ── First play-through ──────────────────────────────────────────────
      await pc.openBook('b1');
      await engine.play(); // must be playing for the near-end gate (I2)
      engine.emitDuration(const Duration(seconds: 60));
      engine.emitPosition(const Duration(seconds: 55)); // remaining 5s <= 10s
      await Future<void>.delayed(Duration.zero);
      expect(chapters, ['u1'], reason: 'first play: chapterCompleted once');
      expect(books, ['b1'], reason: 'first play: bookCompleted once');

      // ── Replay (simulate user tapping "play again" → openBook called again) ─
      await pc.openBook('b1');
      await engine.play(); // must be playing for the near-end gate (I2)
      engine.emitDuration(const Duration(seconds: 60));
      engine.emitPosition(const Duration(seconds: 55));
      await Future<void>.delayed(Duration.zero);
      expect(chapters, ['u1', 'u1'],
          reason: 'replay: chapterCompleted a second time');
      expect(books, ['b1', 'b1'],
          reason: 'replay: bookCompleted a second time');

      await chSub.cancel();
      await bkSub.cancel();
      await pc.dispose();
    });
  });

  // ── Task 5: bookReplayedStream — un-finish on genuine replay ─────────────

  group('applyPulledResume (#4722)', () {
    const localStamp = '2026-06-01T10:00:00.000Z';
    const pulledStamp = '2026-06-02T20:00:00.000Z';
    const local = PlaybackPoint(
        chapterUuid: 'u1', positionMs: 100000, listenedAt: localStamp);
    PlaybackPoint pulled(String uuid) => PlaybackPoint(
        chapterUuid: uuid, positionMs: 900000, listenedAt: pulledStamp);

    test(
        'paused, same chapter: seeks to the pulled position, and the next idle '
        'save keeps the pulled position and stamp', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = make(engine, store);
      await pc.openBook('b1');
      // Listening that nothing has saved yet: the pulled point is newer, so it
      // must not re-stamp the next save.
      await pc.play();
      await Future<void>.delayed(Duration.zero);
      await engine.pause();
      await Future<void>.delayed(Duration.zero);
      store.map['b1'] = pulled('u1'); // what a resume-sync pull writes
      engine.calls.clear();
      await pc.applyPulledResume('b1');
      expect(engine.position, const Duration(seconds: 900));
      expect(engine.calls, ['seek:900000'],
          reason: 'same chapter: no reload, and no play()');
      await pc.saveNow(); // idle save, e.g. app background
      expect(store.map['b1']!.positionMs, 900000);
      expect(store.map['b1']!.listenedAt, pulledStamp);
      await pc.dispose();
    });

    test('paused, different chapter: loads it and seeks to the pulled position',
        () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = make(engine, store);
      await pc.openBook('b1');
      store.map['b1'] = pulled('u2');
      engine.calls.clear();
      await pc.applyPulledResume('b1');
      expect(pc.currentChapterUuid, 'u2');
      expect(engine.loadedPath, '/b1/u2/audio.mp3');
      expect(engine.position, const Duration(seconds: 900));
      expect(engine.calls, ['set:/b1/u2/audio.mp3', 'seek:900000']);
      await pc.saveNow();
      expect(store.map['b1']!.chapterUuid, 'u2');
      expect(store.map['b1']!.positionMs, 900000);
      expect(store.map['b1']!.listenedAt, pulledStamp);
      await pc.dispose();
    });

    // The pull arrived while playing, so it stays ignored even if the user
    // pauses before a store read could have returned.
    test(
        'engine playing: nothing changes, and a later played save stamps its '
        'own time', () async {
      final engine = FakeAudioEngine();
      final store = GatedStore()..map['b1'] = local;
      var t = DateTime.utc(2026, 6, 6, 12);
      final pc = make(engine, store, now: () => t);
      await pc.openBook('b1');
      await pc.play();
      await Future<void>.delayed(Duration.zero);
      t = t.add(const Duration(seconds: 5));
      engine.emit(const Duration(seconds: 105)); // under the throttle: no save
      await Future<void>.delayed(Duration.zero);
      store.map['b1'] = pulled('u2');
      engine.calls.clear();
      store.gate = Completer<void>(); // holds any read the call makes
      final apply = pc.applyPulledResume('b1');
      await engine.pause();
      store.gate!.complete();
      await apply;
      expect(engine.calls, ['pause'], reason: 'no load, no seek');
      expect(pc.currentChapterUuid, 'u1');
      expect(engine.position, const Duration(seconds: 105));
      await pc.saveNow();
      expect(store.map['b1']!.chapterUuid, 'u1');
      expect(store.map['b1']!.positionMs, 105000);
      expect(store.map['b1']!.listenedAt, '2026-06-06T12:00:05.000Z');
      await pc.dispose();
    });

    test('a book that is not the open one: nothing changes', () async {
      final engine = FakeAudioEngine();
      // b2's row names a chapter the open playlist has, so acting on it would
      // be visible.
      final store = MemPlaybackStore()
        ..map['b1'] = local
        ..map['b2'] = pulled('u2');
      final pc = make(engine, store);
      await pc.openBook('b1');
      engine.calls.clear();
      await pc.applyPulledResume('b2');
      expect(engine.calls, isEmpty);
      expect(pc.currentBookId, 'b1');
      expect(pc.currentChapterUuid, 'u1');
      await pc.saveNow();
      expect(store.map['b1']!.listenedAt, localStamp);
      await pc.dispose();
    });

    test('book switched while the store read is awaiting: nothing changes',
        () async {
      final engine = FakeAudioEngine();
      final store = GatedStore()..map['b1'] = local;
      // b2 shares the pulled uuid, so only the book re-check (not the playlist
      // lookup) can stop the stale read being applied to it.
      final pc = make(engine, store, playlists: {
        'b1': playlistB1,
        'b2': const [
          PlayableChapter(uuid: 'v1', path: '/b2/v1/audio.mp3'),
          PlayableChapter(uuid: 'u2', path: '/b2/u2/audio.mp3'),
        ],
      });
      await pc.openBook('b1');
      store.map['b1'] = pulled('u2');
      final gate = Completer<void>();
      store.gate = gate; // holds this call's read only
      final apply = pc.applyPulledResume('b1');
      store.gate = null;
      await pc.openBook('b2');
      engine.calls.clear();
      gate.complete();
      await apply;
      expect(engine.calls, isEmpty);
      expect(pc.currentBookId, 'b2');
      expect(pc.currentChapterUuid, 'v1');
      await pc.saveNow();
      expect(store.map['b2']!.listenedAt, isEmpty);
      await pc.dispose();
    });

    test('play started while the store read is awaiting: nothing changes',
        () async {
      final engine = FakeAudioEngine();
      final store = GatedStore()..map['b1'] = local;
      final pc = make(engine, store);
      await pc.openBook('b1');
      store.map['b1'] = pulled('u2');
      engine.calls.clear();
      store.gate = Completer<void>();
      final apply = pc.applyPulledResume('b1');
      await pc.play();
      store.gate!.complete();
      await apply;
      expect(engine.calls, ['play'], reason: 'no load, no seek');
      expect(pc.currentChapterUuid, 'u1');
      await pc.saveNow();
      expect(store.map['b1']!.chapterUuid, 'u1');
      expect(store.map['b1']!.listenedAt, '2026-06-06T12:00:00.000Z');
      await pc.dispose();
    });

    test('pulled chapter not in the playlist: nothing changes, no throw',
        () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = make(engine, store);
      await pc.openBook('b1');
      store.map['b1'] = pulled('gone');
      engine.calls.clear();
      await pc.applyPulledResume('b1');
      expect(engine.calls, isEmpty);
      expect(pc.currentChapterUuid, 'u1');
      expect(store.map['b1']!.chapterUuid, 'gone',
          reason: 'the pulled row is left for the next open');
      await pc.saveNow();
      expect(store.map['b1']!.listenedAt, localStamp,
          reason: 'an unapplied pull must not lend its stamp to this position');
      await pc.dispose();
    });
  });

  // The real service wired to the real controller, as CompanionRuntime does it.
  group('resume-sync pull reaches the open player (#4722)', () {
    const local = PlaybackPoint(
        chapterUuid: 'u1',
        positionMs: 100000,
        listenedAt: '2026-06-01T10:00:00.000Z');

    ResumeSyncService syncFor(PlayerController pc, MemPlaybackStore store) =>
        ResumeSyncService(
            // Newer than both the saved row and the test clock.
            progressApi: FakeProgressApi(const RemoteProgress(
                chapterUuid: 'u1',
                chapterId: 1,
                currentSec: 900,
                updatedAt: '2026-06-07T20:00:00.000Z')),
            playbackStore: store,
            chapterIdResolver: (_, _) async => 1,
            onPulled: pc.applyPulledResume);

    test('paused: re-seeks, and the next play + pause saves from there',
        () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = make(engine, store);
      final sync = syncFor(pc, store);
      await pc.openBook('b1');
      expect(engine.position, const Duration(seconds: 100));

      expect(await sync.syncBook('b1'), ResumeAction.pullRemote);

      expect(engine.position, const Duration(seconds: 900));
      await pc.play();
      await Future<void>.delayed(Duration.zero);
      await pc.pause();
      expect(store.map['b1']!.positionMs, greaterThanOrEqualTo(900000));
      await pc.dispose();
    });

    test('playing: the position is left alone, local listening wins', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = make(engine, store);
      final sync = syncFor(pc, store);
      await pc.openBook('b1');
      await pc.play();
      await Future<void>.delayed(Duration.zero);
      engine.emit(const Duration(seconds: 105));
      await Future<void>.delayed(Duration.zero);
      engine.calls.clear();

      expect(await sync.syncBook('b1'), ResumeAction.pullRemote);

      expect(engine.calls, isEmpty, reason: 'no load, no seek');
      expect(engine.position, const Duration(seconds: 105));
      await pc.pause();
      expect(store.map['b1']!.positionMs, 105000);
      await pc.dispose();
    });
  });

  group('a pulled point the player did not take is never saved (#4722)', () {
    const oldStamp = '2026-06-01T10:00:00.000Z';
    const pulledStamp = '2026-06-07T20:00:00.000Z';
    const playTime = '2026-06-06T12:00:00.000Z'; // make()'s fixed clock
    const local = PlaybackPoint(
        chapterUuid: 'u1', positionMs: 100000, listenedAt: oldStamp);
    const chapters = [
      PlayableChapter(
          uuid: 'u1',
          path: '/b1/u1.mp3',
          audioUrl: '/api/books/b1/chapters/1/audio.mp3'),
      PlayableChapter(
          uuid: 'u2',
          path: '/b1/u2.mp3',
          audioUrl: '/api/books/b1/chapters/2/audio.mp3'),
    ];
    const other = [PlayableChapter(uuid: 'v1', path: '/b2/v1.mp3')];

    Future<PlayerController> player(
      FakeAudioEngine engine,
      MemPlaybackStore store, {
      required bool streamOn,
      Set<String> downloaded = const {'/b1/u1.mp3'},
      Future<bool> Function()? onHomeLan,
      PlaylistLoader? loader,
      InMemoryFileStore? files,
    }) async {
      final fs = files ?? InMemoryFileStore();
      for (final p in downloaded) {
        await fs.writeBytes(p, const [0]); // seed as "exists"
      }
      return PlayerController(
        audioEngine: engine,
        playbackStore: store,
        playlistLoader:
            loader ?? (bookId) async => bookId == 'b1' ? chapters : other,
        clock: () => DateTime.utc(2026, 6, 6, 12),
        streaming: StreamingConfig(
          fileStore: fs,
          streamOverLan: () => streamOn,
          onHomeLan: onHomeLan ?? () async => true,
          urlResolver: (path) => Uri.parse('https://lan:8443$path'),
          proxy: FakeProxy(),
          onRepairNeeded: () {},
        ),
      );
    }

    // The web listened to [uuid] at 900 s, later than the local row.
    ResumeSyncService syncFor(
            PlayerController pc, MemPlaybackStore store, String uuid) =>
        ResumeSyncService(
            progressApi: FakeProgressApi(RemoteProgress(
                chapterUuid: uuid,
                chapterId: 2,
                currentSec: 900,
                updatedAt: pulledStamp)),
            playbackStore: store,
            chapterIdResolver: (_, _) async => 2,
            onPulled: pc.applyPulledResume);

    String row(MemPlaybackStore store) {
      final p = store.map['b1']!;
      return '${p.chapterUuid}/${p.positionMs}/${p.listenedAt}';
    }

    Future<void> settle() => Future<void>.delayed(Duration.zero);

    test(
        'chapter not downloaded, streaming off: nothing moves, the next save '
        'keeps the old point, and the next sync pulls again', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store, streamOn: false);
      await pc.openBook('b1');
      final shown = <String>[];
      final prompts = <String>[];
      pc.nowPlayingStream.listen((n) => shown.add(n!.id));
      pc.needsDownloadStream.listen(prompts.add);
      engine.calls.clear();
      final sync = syncFor(pc, store, 'u2');

      expect(await sync.syncBook('b1'), ResumeAction.pullRemote);
      await settle();

      expect(pc.currentChapterUuid, 'u1');
      expect(engine.calls, isEmpty);
      expect(shown, isEmpty);
      expect(prompts, isEmpty);
      await pc.saveNow();
      expect(row(store), 'u1/100000/$oldStamp');
      expect(await sync.syncBook('b1'), ResumeAction.pullRemote);
      await pc.dispose();
    });

    test('streaming on but the chapter has no audio url: not touched', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store,
          streamOn: true,
          loader: (_) async => [
                chapters.first,
                const PlayableChapter(uuid: 'u2', path: '/b1/u2.mp3'),
              ]);
      await pc.openBook('b1');
      engine.calls.clear();
      await syncFor(pc, store, 'u2').syncBook('b1');
      expect(pc.currentChapterUuid, 'u1');
      expect(engine.calls, isEmpty);
      await pc.saveNow();
      expect(row(store), 'u1/100000/$oldStamp');
      await pc.dispose();
    });

    test('chapter cannot load: switchBook leaves the pulled row untouched',
        () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store, streamOn: false);
      await pc.openBook('b1');
      await syncFor(pc, store, 'u2').syncBook('b1');
      await pc.switchBook('b2');
      expect(row(store), 'u2/900000/$pulledStamp');
      await pc.dispose();
    });

    test('chapter cannot load: play + pause saves the old chapter', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store, streamOn: false);
      await pc.openBook('b1');
      await syncFor(pc, store, 'u2').syncBook('b1');
      await pc.play();
      await settle();
      await pc.pause();
      expect(row(store), 'u1/100000/$playTime');
      await pc.dispose();
    });

    test('play pressed during the can-load check: nothing changes', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      Completer<bool>? lan;
      final pc = await player(engine, store,
          streamOn: true, onHomeLan: () => lan?.future ?? Future.value(true));
      await pc.openBook('b1');
      store.map['b1'] = const PlaybackPoint(
          chapterUuid: 'u2', positionMs: 900000, listenedAt: pulledStamp);
      lan = Completer<bool>();
      engine.calls.clear();
      final apply = pc.applyPulledResume('b1');
      await settle();
      await pc.play();
      lan.complete(true);
      await apply;
      expect(engine.calls, ['play']);
      expect(pc.currentChapterUuid, 'u1');
      await pc.dispose();
    });

    test(
        'stream load of a later chapter throws: back on the previous chapter '
        'and ms, old stamp, no replay signal', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store, streamOn: true);
      await pc.openBook('b1');
      final replays = <String>[];
      pc.bookReplayedStream.listen(replays.add);
      engine.throwOnStream = true;

      await syncFor(pc, store, 'u2').syncBook('b1');
      await settle();

      expect(pc.currentChapterUuid, 'u1');
      expect(engine.loadedPath, '/b1/u1.mp3');
      expect(engine.position, const Duration(seconds: 100));
      expect(replays, isEmpty);
      await pc.switchBook('b2');
      expect(row(store), 'u2/900000/$pulledStamp',
          reason: 'nothing changed since the last save');
      await pc.dispose();
    });

    test('a failed load keeps the held stamp for the next save', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store, streamOn: true);
      await pc.openBook('b1');
      engine.throwOnStream = true;
      await syncFor(pc, store, 'u2').syncBook('b1');
      await pc.saveNow();
      expect(row(store), 'u1/100000/$oldStamp');
      await pc.dispose();
    });

    test('stream load of an earlier chapter throws: no replay signal', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()
        ..map['b1'] = const PlaybackPoint(
            chapterUuid: 'u2', positionMs: 100000, listenedAt: oldStamp);
      final pc = await player(engine, store,
          streamOn: true, downloaded: {'/b1/u2.mp3'});
      await pc.openBook('b1');
      final replays = <String>[];
      pc.bookReplayedStream.listen(replays.add);
      engine.throwOnStream = true;
      await syncFor(pc, store, 'u1').syncBook('b1');
      await settle();
      expect(pc.currentChapterUuid, 'u2');
      expect(engine.position, const Duration(seconds: 100));
      expect(replays, isEmpty);
      await pc.dispose();
    });

    test('an earlier chapter that does load still signals a replay', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()
        ..map['b1'] = const PlaybackPoint(
            chapterUuid: 'u2', positionMs: 100000, listenedAt: oldStamp);
      final pc = await player(engine, store,
          streamOn: true, downloaded: {'/b1/u2.mp3'});
      await pc.openBook('b1');
      final replays = <String>[];
      pc.bookReplayedStream.listen(replays.add);
      await syncFor(pc, store, 'u1').syncBook('b1');
      await settle();
      expect(pc.currentChapterUuid, 'u1');
      expect(replays, ['b1']);
      await pc.dispose();
    });

    test(
        'saveNow while the pulled chapter is loading writes nothing; once '
        'loaded, it saves the pulled point', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store, streamOn: true);
      await pc.openBook('b1');
      engine.streamGate = Completer<void>();
      final syncing = syncFor(pc, store, 'u2').syncBook('b1');
      await settle();
      expect(pc.currentChapterUuid, 'u2', reason: 'the load is in flight');

      await pc.saveNow();
      expect(row(store), 'u2/900000/$pulledStamp',
          reason: 'still the row the pull wrote');

      engine.streamGate!.complete();
      await syncing;
      expect(engine.position, const Duration(seconds: 900));
      await pc.saveNow();
      expect(row(store), 'u2/900000/$pulledStamp');
      await pc.dispose();
    });

    test(
        'unsaved listening: a save during the load writes nothing, and after '
        'a failed load the next save stamps the listening', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store, streamOn: true);
      await pc.openBook('b1');
      await pc.play();
      await settle();
      await engine.pause(); // out-of-band stop: nothing saved
      await settle();
      engine.streamGate = Completer<void>();
      final syncing = syncFor(pc, store, 'u2').syncBook('b1');
      await settle();

      await pc.saveNow();
      expect(row(store), 'u2/900000/$pulledStamp',
          reason: 'still the row the pull wrote');

      engine.streamGate!.completeError(Exception('stream load failed'));
      await syncing;
      await pc.saveNow();
      expect(row(store), 'u1/100000/$playTime');
      await pc.dispose();
    });

    test('a second pull during a load that then fails adopts nothing', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store, streamOn: true);
      await pc.openBook('b1');
      store.map['b1'] = const PlaybackPoint(
          chapterUuid: 'u2', positionMs: 900000, listenedAt: pulledStamp);
      engine.streamGate = Completer<void>();
      final first = pc.applyPulledResume('b1');
      await settle();
      final second = pc.applyPulledResume('b1');
      await settle();
      engine.streamGate!.completeError(Exception('stream load failed'));
      await first;
      await second;
      await pc.saveNow();
      expect(row(store), 'u1/100000/$oldStamp');
      await pc.dispose();
    });

    test('a failed load the user has since overtaken is not undone', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store, streamOn: true);
      await pc.openBook('b1');
      engine.streamGate = Completer<void>();
      final syncing = syncFor(pc, store, 'u2').syncBook('b1');
      await settle();
      await pc.playChapter('u1'); // the user picks a chapter meanwhile
      engine.calls.clear();
      engine.streamGate!.completeError(Exception('interrupted'));
      await syncing;
      expect(engine.calls, isEmpty, reason: 'no way back over the user');
      expect(pc.currentChapterUuid, 'u1');
      await pc.dispose();
    });

    test('a pull during a held openBook is applied after it', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store, streamOn: true, downloaded: {});
      engine.streamGate = Completer<void>();
      final opening = pc.openBook('b1');
      await settle();
      // Not awaited before the gate opens: the pull waits for the open.
      final syncing = syncFor(pc, store, 'u1').syncBook('b1');
      await settle();
      engine.streamGate!.complete();
      await opening;
      expect(await syncing, ResumeAction.pullRemote);

      expect(engine.position, const Duration(seconds: 900));
      await pc.saveNow();
      expect(row(store), 'u1/900000/$pulledStamp');
      await pc.dispose();
    });

    test('an open that fails does not fail the pull waiting on it', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final playlist = Completer<List<PlayableChapter>>();
      final pc = await player(engine, store,
          streamOn: true, loader: (_) => playlist.future);
      final opening = expectLater(pc.openBook('b1'), throwsStateError);
      final apply = pc.applyPulledResume('b1');
      playlist.completeError(StateError('no playlist'));
      await opening;
      await expectLater(apply, completes);
      await pc.dispose();
    });

    test('an open that starts during the pull\'s store read takes over',
        () async {
      final engine = FakeAudioEngine();
      final store = GatedStore()..map['b1'] = local;
      Completer<void>? loaderGate;
      final pc = await player(engine, store, streamOn: true, loader: (_) async {
        await loaderGate?.future;
        return chapters;
      });
      await pc.openBook('b1');
      store.map['b1'] = const PlaybackPoint(
          chapterUuid: 'u1', positionMs: 900000, listenedAt: pulledStamp);
      final readGate = Completer<void>();
      store.gate = readGate;
      final apply = pc.applyPulledResume('b1');
      store.gate = null;
      loaderGate = Completer<void>();
      final reopening = pc.openBook('b1');
      engine.calls.clear();
      readGate.complete();
      await apply;
      expect(engine.calls, isEmpty, reason: 'the open owns the player');
      loaderGate.complete();
      await reopening;
      expect(engine.position, const Duration(seconds: 900));
      await pc.dispose();
    });

    const stream = 'stream:http://127.0.0.1:9/s/id';
    // The local row already points at the streamed chapter.
    const localU2 = PlaybackPoint(
        chapterUuid: 'u2', positionMs: 100000, listenedAt: oldStamp);
    const pulledU2 = PlaybackPoint(
        chapterUuid: 'u2', positionMs: 900000, listenedAt: pulledStamp);

    test('a pull during a skip waits for the chapter to load, then applies',
        () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store, streamOn: true);
      pc.skipBehavior_ = SkipButtonBehavior.chapter;
      await pc.openBook('b1');
      engine.streamGate = Completer<void>();
      final skipping = pc.skip(forward: true);
      await settle();
      engine.calls.clear();
      // Not awaited before the gate opens: the pull waits for the load.
      final syncing = syncFor(pc, store, 'u2').syncBook('b1');
      await settle();
      expect(engine.calls, isEmpty, reason: 'no seek over a load in flight');

      engine.streamGate!.complete();
      await skipping;
      await syncing;

      expect(engine.calls, [stream, 'seek:900000']);
      expect(engine.position, const Duration(seconds: 900));
      await pc.saveNow();
      expect(row(store), 'u2/900000/$pulledStamp');
      await pc.dispose();
    });

    test('a pull that waited behind playChapter changes nothing once it plays',
        () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store, streamOn: true);
      await pc.openBook('b1');
      engine.streamGate = Completer<void>();
      final choosing = pc.playChapter('u2');
      await settle();
      engine.calls.clear();
      final syncing = syncFor(pc, store, 'u2').syncBook('b1');
      await settle();

      engine.streamGate!.complete();
      await choosing;
      await syncing;

      expect(pc.playing, isTrue);
      expect(engine.calls, [stream, 'play'], reason: 'no seek');
      expect(engine.position, Duration.zero);
      await pc.dispose();
    });

    test('a pull that waited behind auto-advance changes nothing once it plays',
        () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store, streamOn: true);
      await pc.openBook('b1');
      engine.streamGate = Completer<void>();
      engine.emitCompletion();
      await settle();
      expect(pc.currentChapterUuid, 'u2', reason: 'the advance is loading');
      engine.calls.clear();
      final syncing = syncFor(pc, store, 'u2').syncBook('b1');
      await settle();

      engine.streamGate!.complete();
      await syncing;
      await settle();

      expect(engine.calls, [stream, 'play'], reason: 'no seek');
      expect(engine.position, Duration.zero);
      await pc.dispose();
    });

    test('a pull waits for every load in flight, not only the latest one',
        () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store, streamOn: true);
      pc.skipBehavior_ = SkipButtonBehavior.chapter;
      await pc.openBook('b1');
      engine.streamGate = Completer<void>();
      final forward = pc.skip(forward: true); // held
      await settle();
      await pc.skip(forward: false); // a local file: done at once
      engine.calls.clear();
      final syncing = syncFor(pc, store, 'u1').syncBook('b1');
      await settle();
      expect(engine.calls, isEmpty, reason: 'the first load is still in flight');

      engine.streamGate!.complete();
      await forward;
      await syncing;
      expect(engine.calls, contains('seek:900000'));
      await pc.dispose();
    });

    test('a load that starts during the pull\'s store read is not overlapped',
        () async {
      final engine = FakeAudioEngine();
      final store = GatedStore()..map['b1'] = local;
      final pc = await player(engine, store, streamOn: true);
      pc.skipBehavior_ = SkipButtonBehavior.chapter;
      await pc.openBook('b1');
      store.map['b1'] = pulledU2;
      final readGate = Completer<void>();
      store.gate = readGate;
      final apply = pc.applyPulledResume('b1');
      store.gate = null;
      engine.streamGate = Completer<void>();
      final skipping = pc.skip(forward: true);
      await settle();
      engine.calls.clear();
      readGate.complete();
      await settle();
      expect(engine.calls, isEmpty, reason: 'no seek over a load in flight');

      engine.streamGate!.complete();
      await skipping;
      await apply;
      expect(engine.calls, [stream, 'seek:900000']);
      await pc.dispose();
    });

    test('a load that starts during the can-load check is not overlapped',
        () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      Completer<bool>? lan;
      final pc = await player(engine, store,
          streamOn: true, onHomeLan: () => lan?.future ?? Future.value(true));
      pc.skipBehavior_ = SkipButtonBehavior.chapter;
      await pc.openBook('b1');
      store.map['b1'] = pulledU2;
      final check = lan = Completer<bool>();
      final apply = pc.applyPulledResume('b1');
      await settle();
      lan = null; // only the pull's check is held
      engine.streamGate = Completer<void>();
      final skipping = pc.skip(forward: true);
      await settle();
      engine.calls.clear();
      check.complete(true);
      await settle();
      expect(engine.calls, isEmpty, reason: 'no seek over a load in flight');

      engine.streamGate!.complete();
      await skipping;
      await apply;
      expect(engine.calls, [stream, 'seek:900000']);
      await pc.dispose();
    });

    test('a load that throws does not fail or strand the pull waiting on it',
        () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      Completer<bool>? lan;
      final pc = await player(engine, store,
          streamOn: true, onHomeLan: () => lan?.future ?? Future.value(true));
      pc.skipBehavior_ = SkipButtonBehavior.chapter;
      await pc.openBook('b1');
      final held = lan = Completer<bool>();
      final skipping =
          expectLater(pc.skip(forward: true), throwsStateError);
      await settle();
      lan = null;
      store.map['b1'] = pulledU2;
      engine.calls.clear();
      final apply = pc.applyPulledResume('b1');
      await settle();
      expect(engine.calls, isEmpty, reason: 'the load is still in flight');

      held.completeError(StateError('no lan'));
      await skipping;
      await expectLater(apply, completes);
      expect(engine.calls, [stream, 'seek:900000']);
      await pc.dispose();
    });

    test(
        'current chapter cannot load (switched onto it from another book): the '
        'pull leaves the engine alone and the next sync pulls again', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = localU2;
      final pc = await player(engine, store,
          streamOn: false, downloaded: {'/b2/v1.mp3'});
      await pc.openBook('b2');
      await pc.switchBook('b1');
      expect(pc.currentChapterUuid, 'u2');
      expect(engine.loadedPath, '/b2/v1.mp3');
      final shown = <String>[];
      final prompts = <String>[];
      pc.nowPlayingStream.listen((n) => shown.add(n!.id));
      pc.needsDownloadStream.listen(prompts.add);
      engine.calls.clear();
      final sync = syncFor(pc, store, 'u2');

      expect(await sync.syncBook('b1'), ResumeAction.pullRemote);
      await settle();

      expect(engine.calls, isEmpty);
      expect(shown, isEmpty);
      expect(prompts, isEmpty);
      // The engine still holds b2's v1, so a save would label its position u2.
      await pc.saveNow();
      expect(row(store), 'u2/900000/$pulledStamp',
          reason: 'still the row the pull wrote');
      expect(await sync.syncBook('b1'), ResumeAction.noop);
      await pc.dispose();
    });

    test(
        'current chapter failed to load but is loadable now: the pull loads it '
        'and seeks', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = localU2;
      final files = InMemoryFileStore();
      final pc = await player(engine, store,
          streamOn: false, downloaded: {}, files: files);
      await pc.openBook('b1'); // needs download: nothing loaded
      await files.writeBytes('/b1/u2.mp3', const [0]);
      engine.calls.clear();

      await syncFor(pc, store, 'u2').syncBook('b1');

      expect(engine.calls, ['set:/b1/u2.mp3', 'seek:900000']);
      await pc.saveNow();
      expect(row(store), 'u2/900000/$pulledStamp');
      await pc.dispose();
    });

    test(
        'current chapter failed to load and fails again: tried once, nothing '
        'adopted', () async {
      final engine = FakeAudioEngine()..throwOnStream = true;
      final store = MemPlaybackStore()..map['b1'] = localU2;
      final pc =
          await player(engine, store, streamOn: true, downloaded: {});
      await pc.openBook('b1');
      await settle();
      final prompts = <String>[];
      pc.needsDownloadStream.listen(prompts.add);
      final sync = syncFor(pc, store, 'u2');

      await sync.syncBook('b1');
      await settle();

      expect(prompts, ['u2'], reason: 'no second try as a way back');
      await pc.saveNow();
      expect(row(store), 'u2/900000/$pulledStamp',
          reason: 'still the row the pull wrote');
      expect(await sync.syncBook('b1'), ResumeAction.noop);
      await pc.dispose();
    });

    test('a stream that failed mid-way is reloaded by a pull, not just sought',
        () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = localU2;
      final pc =
          await player(engine, store, streamOn: true, downloaded: {});
      await pc.openBook('b1');
      engine.emitError(Exception('stream dropped'));
      await settle();
      engine.calls.clear();

      await syncFor(pc, store, 'u2').syncBook('b1');

      expect(engine.calls, [stream, 'seek:900000']);
      await pc.saveNow();
      expect(row(store), 'u2/900000/$pulledStamp');
      await pc.dispose();
    });

    test('a stream that fails during the pulled load: nothing adopted',
        () async {
      final engine = SeekErrorEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store, streamOn: true);
      await pc.openBook('b1');
      engine.errorOnNextSeek = true;

      await syncFor(pc, store, 'u2').syncBook('b1');

      expect(pc.currentChapterUuid, 'u1');
      await pc.saveNow();
      expect(row(store), 'u1/100000/$oldStamp');
      await pc.dispose();
    });
  });

  // While a chapter loads, [currentChapterUuid] already names it but the engine
  // still holds the outgoing source: a save then would label the old position
  // with the new chapter, and switchBook's unchanged-skip would keep it.
  group('a save during a chapter load (#4722)', () {
    const oldStamp = '2026-06-01T10:00:00.000Z';
    const pulledStamp = '2026-06-07T20:00:00.000Z';
    const local = PlaybackPoint(
        chapterUuid: 'u1', positionMs: 100000, listenedAt: oldStamp);
    const pulled = PlaybackPoint(
        chapterUuid: 'u2', positionMs: 900000, listenedAt: pulledStamp);
    const chapters = [
      PlayableChapter(
          uuid: 'u1',
          path: '/b1/u1.mp3',
          audioUrl: '/api/books/b1/chapters/1/audio.mp3'),
      PlayableChapter(
          uuid: 'u2',
          path: '/b1/u2.mp3',
          audioUrl: '/api/books/b1/chapters/2/audio.mp3'),
    ];
    const other = [PlayableChapter(uuid: 'v1', path: '/b2/v1.mp3')];

    // u1 and v1 are downloaded, u2 streams. The phone's clock is after the
    // web's listen, the real-world order.
    Future<PlayerController> player(
        FakeAudioEngine engine, MemPlaybackStore store) async {
      final fs = InMemoryFileStore();
      await fs.writeBytes('/b1/u1.mp3', const [0]);
      await fs.writeBytes('/b2/v1.mp3', const [0]);
      return PlayerController(
        audioEngine: engine,
        playbackStore: store,
        playlistLoader: (bookId) async => bookId == 'b1' ? chapters : other,
        clock: () => DateTime.utc(2026, 6, 8, 9),
        streaming: StreamingConfig(
          fileStore: fs,
          streamOverLan: () => true,
          onHomeLan: () async => true,
          urlResolver: (path) => Uri.parse('https://lan:8443$path'),
          proxy: FakeProxy(),
          onRepairNeeded: () {},
        ),
      );
    }

    // The web listened to u2 at 900 s, later than the local row.
    RecordingProgressApi web() => RecordingProgressApi(const RemoteProgress(
        chapterUuid: 'u2',
        chapterId: 2,
        currentSec: 900,
        updatedAt: pulledStamp));

    ResumeSyncService syncFor(PlayerController pc, MemPlaybackStore store,
            RecordingProgressApi api) =>
        ResumeSyncService(
            progressApi: api,
            playbackStore: store,
            chapterIdResolver: (_, uuid) async => uuid == 'u2' ? 2 : 1,
            onPulled: pc.applyPulledResume);

    String row(MemPlaybackStore store) {
      final p = store.map['b1']!;
      return '${p.chapterUuid}/${p.positionMs}/${p.listenedAt}';
    }

    Future<void> settle() => Future<void>.delayed(Duration.zero);

    test(
        'A: play and pause while a pulled chapter loads, then switchBook: the '
        'pulled row stays and the next sync pushes nothing', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store);
      final api = web();
      final sync = syncFor(pc, store, api);
      await pc.openBook('b1');
      engine.streamGate = Completer<void>();
      final syncing = sync.syncBook('b1');
      await settle();
      await pc.play();
      await settle();
      await pc.pause();
      expect(row(store), 'u2/900000/$pulledStamp',
          reason: 'the engine did not hold u2 yet');
      engine.streamGate!.complete();
      await syncing;
      expect(pc.currentChapterUuid, 'u2');
      expect(engine.position, const Duration(seconds: 900));
      await pc.switchBook('b2');
      expect(row(store), 'u2/900000/$pulledStamp');
      expect(await sync.syncBook('b1'), isNot(ResumeAction.pushLocal));
      expect(api.puts, isEmpty);
      await pc.dispose();
    });

    test(
        'B: saveNow while a pulled chapter loads, the load fails, then '
        'switchBook: the pulled row stays', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store);
      final sync = syncFor(pc, store, web());
      await pc.openBook('b1');
      engine.streamGate = Completer<void>();
      final syncing = sync.syncBook('b1');
      await settle();
      await pc.saveNow(); // app background, or the activation's save
      expect(row(store), 'u2/900000/$pulledStamp',
          reason: 'the engine did not hold u2 yet');
      engine.streamGate!.completeError(Exception('stream load failed'));
      await syncing;
      expect(pc.currentChapterUuid, 'u1');
      expect(engine.position, const Duration(seconds: 100));
      await pc.switchBook('b2');
      expect(row(store), 'u2/900000/$pulledStamp');
      await pc.dispose();
    });

    test(
        'C: play and pause while a pulled chapter loads, the load fails, then '
        'switchBook: the next sync pushes nothing', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store);
      final api = web();
      final sync = syncFor(pc, store, api);
      await pc.openBook('b1');
      engine.streamGate = Completer<void>();
      final syncing = sync.syncBook('b1');
      await settle();
      await pc.play();
      await settle();
      await pc.pause();
      engine.streamGate!.completeError(Exception('stream load failed'));
      await syncing;
      expect(pc.currentChapterUuid, 'u1');
      await pc.switchBook('b2');
      expect(row(store), 'u2/900000/$pulledStamp');
      expect(await sync.syncBook('b1'), isNot(ResumeAction.pushLocal));
      expect(api.puts, isEmpty);
      await pc.dispose();
    });

    test(
        'D: saveNow while openBook restores a streamed chapter, then '
        'switchBook: the restored row stays', () async {
      final engine = FakeAudioEngine();
      const restored = PlaybackPoint(
          chapterUuid: 'u2', positionMs: 900000, listenedAt: oldStamp);
      final store = MemPlaybackStore()..map['b1'] = restored;
      final pc = await player(engine, store);
      await pc.openBook('b2'); // a local file at 0
      await pc.seekTo(const Duration(seconds: 42));
      engine.streamGate = Completer<void>();
      final opening = pc.switchBook('b1'); // restores u2 by stream
      await settle();
      await pc.saveNow(); // app background while b1 loads
      expect(row(store), 'u2/900000/$oldStamp',
          reason: 'the engine still held b2 at 42 s');
      engine.streamGate!.complete();
      await opening;
      expect(engine.position, const Duration(seconds: 900));
      await pc.switchBook('b2');
      expect(row(store), 'u2/900000/$oldStamp');
      await pc.dispose();
    });

    // A save that started before the load and landed during it: the restored
    // or pulled point is not what the store holds any more.
    test(
        'a save that lands during a pulled load is not forgotten: switchBook '
        'saves the point the player is at', () async {
      final engine = FakeAudioEngine();
      final store = HeldWriteStore()..map['b1'] = local;
      final pc = await player(engine, store);
      await pc.openBook('b1');
      await pc.seekTo(const Duration(seconds: 130));
      final hold = store.hold = Completer<void>();
      final saving = pc.saveNow();
      store.map['b1'] = pulled; // what a resume-sync pull writes
      engine.streamGate = Completer<void>();
      final applying = pc.applyPulledResume('b1');
      await settle();
      hold.complete();
      await saving;
      expect(row(store), 'u1/130000/$oldStamp');
      engine.streamGate!.complete();
      await applying;
      expect(pc.currentChapterUuid, 'u2');
      expect(engine.position, const Duration(seconds: 900));
      await pc.switchBook('b2');
      expect(row(store), startsWith('u2/900000/'));
      await pc.dispose();
    });

    test(
        'a save that lands during a pulled load that fails is not forgotten: '
        'switchBook saves the point the player is back at', () async {
      final engine = FakeAudioEngine();
      final store = HeldWriteStore()..map['b1'] = local;
      final pc = await player(engine, store);
      await pc.openBook('b1');
      await pc.seekTo(const Duration(seconds: 130));
      final hold = store.hold = Completer<void>();
      final saving = pc.saveNow(); // writes 130 s, held
      await pc.seekTo(const Duration(seconds: 100)); // back to the opened point
      store.map['b1'] = pulled;
      engine.streamGate = Completer<void>();
      final applying = pc.applyPulledResume('b1');
      await settle();
      hold.complete();
      await saving;
      expect(row(store), 'u1/130000/$oldStamp');
      engine.streamGate!.completeError(Exception('stream load failed'));
      await applying;
      expect(pc.currentChapterUuid, 'u1');
      expect(engine.position, const Duration(seconds: 100));
      await pc.switchBook('b2');
      expect(row(store), 'u1/100000/$oldStamp');
      await pc.dispose();
    });

    test(
        'a save that lands during openBook\'s load is not forgotten: '
        'switchBook saves the point the player is at', () async {
      final engine = FakeAudioEngine();
      final store = HeldWriteStore()..map['b1'] = local;
      final pc = await player(engine, store);
      await pc.openBook('b1');
      await pc.seekTo(const Duration(seconds: 130));
      final hold = store.hold = Completer<void>();
      final saving = pc.saveNow();
      store.map['b1'] = pulled;
      engine.streamGate = Completer<void>();
      final opening = pc.openBook('b1'); // a re-open, e.g. from car browse
      await settle();
      hold.complete();
      await saving;
      expect(row(store), 'u1/130000/$oldStamp');
      engine.streamGate!.complete();
      await opening;
      expect(pc.currentChapterUuid, 'u2');
      expect(engine.position, const Duration(seconds: 900));
      await pc.switchBook('b2');
      expect(row(store), startsWith('u2/900000/'));
      await pc.dispose();
    });

    test(
        'a pulled load superseded during its setSpeed does not seek the '
        'chapter the user started', () async {
      final engine = SpeedGateEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store);
      await pc.setSpeed(1.25);
      final sync = syncFor(pc, store, web());
      await pc.openBook('b1');
      final gate = engine.speedGate = Completer<void>();
      final syncing = sync.syncBook('b1');
      await settle();
      expect(pc.currentChapterUuid, 'u2', reason: 'the pulled load is held');
      await pc.playChapter('u1'); // the user starts chapter 1 from the top
      expect(pc.playing, isTrue);
      engine.calls.clear();
      gate.complete();
      await syncing;
      expect(engine.calls.where((c) => c.startsWith('seek')), isEmpty);
      expect(pc.currentChapterUuid, 'u1');
      expect(engine.position, Duration.zero);
      await pc.dispose();
    });

    test(
        'A, with position ticks: playing while a pulled chapter loads is not '
        'listening, so switchBook keeps the pulled row', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store);
      final api = web();
      final sync = syncFor(pc, store, api);
      await pc.openBook('b1');
      engine.streamGate = Completer<void>();
      final syncing = sync.syncBook('b1');
      await settle();
      await pc.play();
      await settle();
      // just_audio's position timer runs whenever `playing` is true.
      engine.emit(const Duration(seconds: 101));
      engine.emit(const Duration(seconds: 102));
      await settle();
      await pc.pause();
      engine.streamGate!.complete();
      await syncing;
      expect(pc.currentChapterUuid, 'u2');
      await pc.switchBook('b2');
      expect(row(store), 'u2/900000/$pulledStamp');
      expect(await sync.syncBook('b1'), isNot(ResumeAction.pushLocal));
      expect(api.puts, isEmpty);
      await pc.dispose();
    });

    // The source is set but the restore seek has not run yet: the engine sits
    // at the chapter's start, not at the point being restored.
    for (final boost in [false, true]) {
      final held = boost ? 'setVolumeBoost' : 'setSpeed';
      for (final played in [false, true]) {
        final action = played ? 'play and pause' : 'saveNow';
        test(
            '$action while a pulled load is in $held: the pulled row stays '
            'and the next sync pushes nothing', () async {
          final store = MemPlaybackStore()..map['b1'] = local;
          final api = web();
          final engine = PostLoadGateEngine(gateBoost: boost);
          final pc = await player(engine, store);
          if (boost) {
            await pc.setVolumeBoost(3);
          } else {
            await pc.setSpeed(1.25);
          }
          final sync = syncFor(pc, store, api);
          await pc.openBook('b1');
          final gate = engine.gate = Completer<void>();
          final syncing = sync.syncBook('b1');
          await engine.holding.future;
          if (played) {
            await pc.play();
            await settle();
            await pc.pause();
          } else {
            await pc.saveNow();
          }
          expect(row(store), 'u2/900000/$pulledStamp',
              reason: 'the engine was not at the pulled point yet');
          gate.complete();
          await syncing;
          expect(pc.currentChapterUuid, 'u2');
          expect(engine.position, const Duration(seconds: 900));
          await pc.switchBook('b2');
          expect(row(store), 'u2/900000/$pulledStamp');
          expect(await sync.syncBook('b1'), isNot(ResumeAction.pushLocal));
          expect(api.puts, isEmpty);
          await pc.dispose();
        });

        test(
            '$action while openBook\'s restore is in $held: the restored row '
            'stays', () async {
          const restored = PlaybackPoint(
              chapterUuid: 'u2', positionMs: 900000, listenedAt: oldStamp);
          final store = MemPlaybackStore()..map['b1'] = restored;
          final engine = PostLoadGateEngine(gateBoost: boost);
          final pc = await player(engine, store);
          if (boost) {
            await pc.setVolumeBoost(3);
          } else {
            await pc.setSpeed(1.25);
          }
          final gate = engine.gate = Completer<void>();
          final opening = pc.openBook('b1'); // restores u2 by stream
          await engine.holding.future;
          if (played) {
            await pc.play();
            await settle();
            await pc.pause();
          } else {
            await pc.saveNow();
          }
          expect(row(store), 'u2/900000/$oldStamp',
              reason: 'the engine was not at the restored point yet');
          gate.complete();
          await opening;
          expect(engine.position, const Duration(seconds: 900));
          await pc.switchBook('b2');
          expect(row(store), 'u2/900000/$oldStamp');
          await pc.dispose();
        });
      }
    }

    // A newer load owns the settling mark: a superseded load finishing must
    // not clear it, or set it, for the chapter the engine now holds.
    for (final heldInSpeed in [true, false]) {
      final where = heldInSpeed ? 'setSpeed' : 'setStreamUrl';
      test(
          'a pulled load superseded by switchBook while held in $where '
          'leaves the new book settling: saveNow keeps its row', () async {
        const restored = PlaybackPoint(
            chapterUuid: 'v1', positionMs: 50000, listenedAt: oldStamp);
        final store = MemPlaybackStore()
          ..map['b1'] = local
          ..map['b2'] = restored;
        final engine = QueuedSpeedGateEngine();
        final pc = await player(engine, store);
        await pc.setSpeed(1.25);
        final sync = syncFor(pc, store, web());
        await pc.openBook('b1');
        final pulledGate = Completer<void>();
        if (heldInSpeed) {
          engine.speedGates.add(pulledGate);
        } else {
          engine.streamGate = pulledGate;
        }
        final syncing = sync.syncBook('b1');
        await settle();
        expect(pc.currentChapterUuid, 'u2', reason: 'the pulled load is held');
        final restoreGate = Completer<void>();
        engine.speedGates.add(restoreGate);
        final switching = pc.switchBook('b2'); // v1@50000, held in setSpeed
        await settle();
        await settle();
        expect(pc.currentChapterUuid, 'v1');
        pulledGate.complete();
        await syncing;
        await pc.saveNow();
        final b2 = store.map['b2']!;
        expect('${b2.chapterUuid}/${b2.positionMs}/${b2.listenedAt}',
            'v1/50000/$oldStamp',
            reason: 'the engine was not at the restored point yet');
        restoreGate.complete();
        await switching;
        expect(engine.position, const Duration(seconds: 50));
        await pc.dispose();
      });
    }

    test(
        'a post-load step that throws still ends the settling window: the '
        'next play and pause saves', () async {
      const restored = PlaybackPoint(
          chapterUuid: 'u2', positionMs: 900000, listenedAt: oldStamp);
      final store = MemPlaybackStore()..map['b1'] = restored;
      final engine = BoostThrowsOnceEngine();
      final pc = await player(engine, store);
      await pc.setVolumeBoost(3);
      engine.failBoostOnce = true;
      await expectLater(pc.openBook('b1'), throwsException);
      await pc.play();
      await settle();
      engine.emit(const Duration(seconds: 5));
      await settle();
      await pc.pause();
      expect(row(store), startsWith('u2/5000/'),
          reason: 'a failed step must not leave the chapter unsaved');
      await pc.dispose();
    });

    test(
        'an auto-advance superseded by switchBook during its setSpeed does '
        'not start the new book', () async {
      final engine = SpeedGateEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store);
      await pc.setSpeed(1.25);
      await pc.openBook('b1');
      await pc.play();
      final gate = engine.speedGate = Completer<void>();
      await pc.pause();
      engine.emitCompletion(); // auto-advance to u2, which streams
      await settle();
      await settle();
      expect(pc.currentChapterUuid, 'u2', reason: 'the advance is held');
      await pc.switchBook('b2');
      engine.calls.clear();
      gate.complete();
      await settle();
      await settle();
      expect(pc.currentBookId, 'b2');
      expect(pc.playing, isFalse);
      expect(engine.calls, isNot(contains('play')));
      await pc.dispose();
    });
  });

  // runActivateBook's switch path, over a real player and sync service, bound
  // as CompanionRuntime.activateBook binds it (leavingBookBindings).
  group('switching book after a pull (#4722)', () {
    const oldStamp = '2026-06-01T10:00:00.000Z';
    const pulledStamp = '2026-06-07T20:00:00.000Z';
    const local = PlaybackPoint(
        chapterUuid: 'u1', positionMs: 100000, listenedAt: oldStamp);
    const chapters = [
      PlayableChapter(uuid: 'u1', path: '/b1/u1.mp3'),
      PlayableChapter(
          uuid: 'u2',
          path: '/b1/u2.mp3',
          audioUrl: '/api/books/b1/chapters/2/audio.mp3'),
    ];
    const other = [PlayableChapter(uuid: 'v1', path: '/b2/v1.mp3')];

    Future<PlayerController> player(FakeAudioEngine engine,
        MemPlaybackStore store, {required bool streamOn}) async {
      final fs = InMemoryFileStore();
      await fs.writeBytes('/b1/u1.mp3', const [0]);
      await fs.writeBytes('/b2/v1.mp3', const [0]);
      return PlayerController(
        audioEngine: engine,
        playbackStore: store,
        playlistLoader: (bookId) async => bookId == 'b1' ? chapters : other,
        clock: () => DateTime.utc(2026, 6, 8, 9),
        streaming: StreamingConfig(
          fileStore: fs,
          streamOverLan: () => streamOn,
          onHomeLan: () async => true,
          urlResolver: (path) => Uri.parse('https://lan:8443$path'),
          proxy: FakeProxy(),
          onRepairNeeded: () {},
        ),
      );
    }

    ResumeSyncService syncFor(PlayerController pc, MemPlaybackStore store) =>
        ResumeSyncService(
            progressApi: FakeProgressApi(const RemoteProgress(
                chapterUuid: 'u2',
                chapterId: 2,
                currentSec: 900,
                updatedAt: pulledStamp)),
            playbackStore: store,
            chapterIdResolver: (_, uuid) async => uuid == 'u2' ? 2 : 1,
            onPulled: pc.applyPulledResume);

    Future<void> activate(PlayerController pc, String bookId,
            {required Future<void> Function(String) syncBook,
            required Future<void> Function(String) syncLeavingBook,
            required Future<void> Function() saveIfChanged}) =>
        runActivateBook(
          bookId: bookId,
          title: '',
          artPath: '',
          currentBookId: pc.currentBookId,
          ensureDetail: (_) async {},
          coverThumbPath: (_) async => null,
          saveIfChanged: saveIfChanged,
          syncBook: syncBook,
          syncLeavingBook: syncLeavingBook,
          switchBook: (b, t, a) => pc.switchBook(b, bookTitle: t, artPath: a),
          openBook: (b, t, a) => pc.openBook(b, bookTitle: t, artPath: a),
          markPlayed: (_) async {},
        );

    String row(MemPlaybackStore store) {
      final p = store.map['b1']!;
      return '${p.chapterUuid}/${p.positionMs}/${p.listenedAt}';
    }

    test(
        'offline, a pulled row the player could not adopt survives the '
        'switch', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store, streamOn: false);
      await pc.openBook('b1');
      await syncFor(pc, store).syncBook('b1'); // u2 cannot load
      expect(pc.currentChapterUuid, 'u1');
      Future<void> offline(String _) async => throw Exception('offline');

      await activate(pc, 'b2',
          syncBook: offline,
          syncLeavingBook: offline,
          saveIfChanged:
              leavingBookBindings(pc, syncFor(pc, store)).saveIfChanged);

      expect(pc.currentBookId, 'b2');
      expect(row(store), 'u2/900000/$pulledStamp');
      await pc.dispose();
    });

    test(
        'the outgoing book\'s sync writes its pulled row but never loads it '
        'into the player', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()..map['b1'] = local;
      final pc = await player(engine, store, streamOn: true);
      await pc.openBook('b1');
      final sync = syncFor(pc, store);
      final shown = <String>[];
      pc.nowPlayingStream.listen((n) => shown.add(n!.id));
      engine.calls.clear();

      final leaving = leavingBookBindings(pc, sync);
      await activate(pc, 'b2',
          syncBook: sync.syncBook,
          syncLeavingBook: leaving.syncLeavingBook,
          saveIfChanged: leaving.saveIfChanged);
      await Future<void>.delayed(Duration.zero);

      expect(engine.calls, ['set:/b2/v1.mp3']);
      expect(shown, ['v1']);
      expect(row(store), 'u2/900000/$pulledStamp');
      await pc.dispose();
    });
  });

  group('saveIfChanged (#4722)', () {
    const localStamp = '2026-06-01T10:00:00.000Z';
    const local = PlaybackPoint(
        chapterUuid: 'u1', positionMs: 100000, listenedAt: localStamp);

    test('unchanged since the open: writes nothing', () async {
      final engine = FakeAudioEngine();
      final store = GatedStore()..map['A'] = local;
      final pc = make(engine, store, playlists: {'A': playlistB1});
      await pc.openBook('A');
      await pc.saveIfChanged();
      expect(store.writes, isEmpty);
      await pc.dispose();
    });

    test('moved since the open: saves', () async {
      final engine = FakeAudioEngine();
      final store = GatedStore()..map['A'] = local;
      final pc = make(engine, store, playlists: {'A': playlistB1});
      await pc.openBook('A');
      await pc.seekTo(const Duration(seconds: 130));
      await pc.saveIfChanged();
      expect(store.writes, ['130000@$localStamp']);
      await pc.dispose();
    });
  });

  group('switchBook skips an unchanged save (#4722)', () {
    const localStamp = '2026-06-01T10:00:00.000Z';
    const pulledStamp = '2026-06-02T20:00:00.000Z';
    const local = PlaybackPoint(
        chapterUuid: 'u1', positionMs: 100000, listenedAt: localStamp);
    // A chapter the loaded playlist does not have, so it cannot be adopted.
    const unadoptable = PlaybackPoint(
        chapterUuid: 'gone', positionMs: 900000, listenedAt: pulledStamp);
    final books = {
      'A': playlistB1,
      'B': const [PlayableChapter(uuid: 'v1', path: '/b/v1/audio.mp3')],
    };

    test(
        'unchanged since the open: a pulled row the player could not adopt is '
        'not overwritten', () async {
      final engine = FakeAudioEngine();
      final store = GatedStore()..map['A'] = local;
      final pc = make(engine, store, playlists: books);
      await pc.openBook('A');
      store.map['A'] = unadoptable; // what a resume-sync pull writes
      await pc.applyPulledResume('A');
      await pc.switchBook('B');
      expect(store.map['A']!.chapterUuid, 'gone',
          reason: 'the row is still the pulled one');
      expect(store.map['A']!.positionMs, 900000);
      expect(store.map['A']!.listenedAt, pulledStamp);
      expect(store.writes, isEmpty);
      expect(pc.currentBookId, 'B');
      await pc.dispose();
    });

    // The runActivateBook order: saveNow, then the sync pull, then switchBook.
    test('unchanged since a saveNow: the pull that followed it survives',
        () async {
      final engine = FakeAudioEngine();
      final store = GatedStore();
      final pc = make(engine, store, playlists: books);
      await pc.openBook('A');
      await pc.seekTo(const Duration(seconds: 42));
      await pc.saveNow();
      store.map['A'] = unadoptable;
      await pc.applyPulledResume('A');
      await pc.switchBook('B');
      expect(store.map['A']!.chapterUuid, 'gone',
          reason: 'the row is still the pulled one');
      expect(store.writes, ['42000@'], reason: 'only the explicit saveNow');
      await pc.dispose();
    });

    // The position is back where the row has it, so only "played" can force
    // the save.
    test('played since the last save: saves with the played stamp', () async {
      final engine = FakeAudioEngine();
      final store = GatedStore()..map['A'] = local;
      var t = DateTime.utc(2026, 6, 6, 12);
      final pc = make(engine, store, playlists: books, now: () => t);
      await pc.openBook('A');
      await pc.play();
      await Future<void>.delayed(Duration.zero);
      t = t.add(const Duration(seconds: 5));
      engine.emit(const Duration(seconds: 100)); // under the throttle: no save
      await Future<void>.delayed(Duration.zero);
      await engine.pause(); // out-of-band stop
      await Future<void>.delayed(Duration.zero);
      expect(store.writes, isEmpty);
      t = t.add(const Duration(hours: 1));
      await pc.switchBook('B');
      expect(store.writes, ['100000@2026-06-06T12:00:05.000Z']);
      await pc.dispose();
    });

    test('position moved while paused: saves', () async {
      final engine = FakeAudioEngine();
      final store = GatedStore()..map['A'] = local;
      final pc = make(engine, store, playlists: books);
      await pc.openBook('A');
      await pc.seekTo(const Duration(seconds: 130));
      await pc.switchBook('B');
      expect(store.writes, ['130000@$localStamp']);
      await pc.dispose();
    });

    test('chapter changed while paused, same position: saves', () async {
      final engine = FakeAudioEngine();
      final store = GatedStore()
        ..map['A'] = const PlaybackPoint(
            chapterUuid: 'u1', positionMs: 0, listenedAt: localStamp);
      final pc = make(engine, store,
          playlists: books, behavior: SkipButtonBehavior.chapter);
      await pc.openBook('A');
      await pc.skip(forward: true);
      await pc.switchBook('B');
      expect(store.writes, ['0@$localStamp']);
      expect(store.map['A']!.chapterUuid, 'u2');
      await pc.dispose();
    });

    test('a failed save does not count as saved: switchBook writes again',
        () async {
      final engine = FakeAudioEngine();
      final store = GatedStore()..map['A'] = local;
      final pc = make(engine, store, playlists: books);
      await pc.openBook('A');
      await pc.seekTo(const Duration(seconds: 130));
      store.failNextSave = true;
      await expectLater(pc.saveNow(), throwsStateError);
      await pc.switchBook('B');
      expect(store.writes, ['130000@$localStamp']);
      await pc.dispose();
    });

    for (final uuid in ['u1', 'u2']) {
      test('after adopting a pulled $uuid point: does not rewrite the row',
          () async {
        final engine = FakeAudioEngine();
        final store = GatedStore()..map['A'] = local;
        final pc = make(engine, store, playlists: books);
        await pc.openBook('A');
        final pulled = PlaybackPoint(
            chapterUuid: uuid, positionMs: 900000, listenedAt: pulledStamp);
        store.map['A'] = pulled;
        await pc.applyPulledResume('A');
        expect(pc.currentChapterUuid, uuid);
        expect(engine.position, const Duration(seconds: 900));
        await pc.switchBook('B');
        expect(store.writes, isEmpty);
        expect(store.map['A'], same(pulled));
        await pc.dispose();
      });
    }

    test('first open with no stored row: still saves', () async {
      final engine = FakeAudioEngine();
      final store = GatedStore();
      final pc = make(engine, store, playlists: books);
      await pc.openBook('A');
      await pc.switchBook('B');
      expect(store.writes, ['0@']);
      expect(store.map['A']!.chapterUuid, 'u1');
      await pc.dispose();
    });

    // B's position equals A's last save, so only a per-book record keeps them
    // apart.
    test('one book\'s record never excuses another book\'s save', () async {
      final engine = FakeAudioEngine();
      final store = GatedStore()
        ..map['A'] = const PlaybackPoint(
            chapterUuid: 'v1', positionMs: 0, listenedAt: localStamp);
      final pc = make(engine, store, playlists: {
        'A': books['B']!,
        'B': books['B']!,
      });
      await pc.openBook('A');
      await pc.switchBook('B'); // B has no row
      await pc.switchBook('A');
      expect(store.map['B']?.chapterUuid, 'v1');
      expect(store.writes, ['0@']);
      await pc.dispose();
    });
  });

  group('bookReplayedStream', () {
    test(
        'forward navigation ch0→ch1→ch2 does NOT emit bookReplayedStream',
        () async {
      final engine = FakeAudioEngine();
      final pc = make(engine, MemPlaybackStore());
      final replays = <String>[];
      final sub = pc.bookReplayedStream.listen(replays.add);
      await pc.openBook('b1'); // loads ch0 (u1); prev=-1 → no emit
      await pc.playChapter('u2'); // forward ch0→ch1 → no emit
      await pc.playChapter('u3'); // forward ch1→ch2 → no emit
      await Future<void>.delayed(Duration.zero);
      expect(replays, isEmpty,
          reason: 'forward navigation must not emit bookReplayedStream');
      await sub.cancel();
      await pc.dispose();
    });

    test(
        'jumping back (ch2→ch0) emits bookReplayedStream exactly once',
        () async {
      final engine = FakeAudioEngine();
      final pc = make(engine, MemPlaybackStore());
      final replays = <String>[];
      final sub = pc.bookReplayedStream.listen(replays.add);
      await pc.openBook('b1'); // ch0; prev=-1 → no emit
      await pc.playChapter('u2'); // forward → no emit
      await pc.playChapter('u3'); // forward → no emit
      await pc.playChapter('u1'); // backward ch2→ch0 → emits 'b1'
      await Future<void>.delayed(Duration.zero);
      expect(replays, ['b1'],
          reason: 'backward jump must emit bookReplayedStream once');
      await sub.cancel();
      await pc.dispose();
    });

    test(
        'initial openBook restore (no prior index) does NOT emit bookReplayedStream',
        () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore()
        ..map['b1'] = const PlaybackPoint(chapterUuid: 'u3', positionMs: 0);
      final pc = make(engine, store);
      final replays = <String>[];
      final sub = pc.bookReplayedStream.listen(replays.add);
      // openBook restores to u3 (index 2) — _index starts at -1 so prev=-1 < 0 → no emit
      await pc.openBook('b1');
      await Future<void>.delayed(Duration.zero);
      expect(replays, isEmpty,
          reason: 'initial openBook restore must not emit bookReplayedStream');
      await sub.cancel();
      await pc.dispose();
    });

    // ── FIX 1: cross-book _index carryover must NOT emit bookReplayedStream ──

    test(
        'FIX-1: opening a second book after playing the first at a high index does '
        'NOT emit bookReplayedStream for the second book',
        () async {
      // Regression: PlayerController is a long-lived singleton. After playing
      // Book A up to chapter 6 (index 5), opening Book B that restores at
      // index 0 would see prev=5 and 0<5 → spurious bookReplayed emit for B.
      // The fix: _index is reset to -1 before the book changes, so prev=-1
      // which is excluded by `prev >= 0`.
      final engine = FakeAudioEngine();
      final pc = make(engine, MemPlaybackStore(), playlists: {
        'bookA': const [
          PlayableChapter(uuid: 'a1', path: '/a/a1.mp3'),
          PlayableChapter(uuid: 'a2', path: '/a/a2.mp3'),
          PlayableChapter(uuid: 'a3', path: '/a/a3.mp3'),
          PlayableChapter(uuid: 'a4', path: '/a/a4.mp3'),
          PlayableChapter(uuid: 'a5', path: '/a/a5.mp3'),
          PlayableChapter(uuid: 'a6', path: '/a/a6.mp3'),
          PlayableChapter(uuid: 'a7', path: '/a/a7.mp3'),
        ],
        'bookB': const [
          PlayableChapter(uuid: 'b1', path: '/b/b1.mp3'),
          PlayableChapter(uuid: 'b2', path: '/b/b2.mp3'),
        ],
      });

      final replays = <String>[];
      final sub = pc.bookReplayedStream.listen(replays.add);

      // Simulate user playing Book A up to chapter 6 (index 5).
      await pc.openBook('bookA');   // loads index 0
      await pc.playChapter('a2');   // → index 1
      await pc.playChapter('a3');   // → index 2
      await pc.playChapter('a4');   // → index 3
      await pc.playChapter('a5');   // → index 4
      await pc.playChapter('a6');   // → index 5
      // _index is now 5 for bookA
      expect(replays, isEmpty, reason: 'no backward nav yet');

      // Now open Book B which has no saved resume → restores at index 0.
      // Before the fix, _index was still 5 (from bookA) → _loadIndex(0) saw
      // prev=5, 0 < 5, bookId=bookB → spurious emit.
      await pc.openBook('bookB');
      await Future<void>.delayed(Duration.zero);

      expect(replays, isEmpty,
          reason: 'FIX-1: switching to a fresh book must NOT emit bookReplayedStream');

      await sub.cancel();
      await pc.dispose();
    });
  });

  // ── fs-16: listen-stats accumulator wiring ────────────────────────────────

  group('PlayerController stats accumulator (fs-16)', () {
    test('autosave tick upserts accrual when playing', () async {
      final engine = FakeAudioEngine();
      final db = LibraryDatabase(NativeDatabase.memory());
      final nowMs = [0]; // mutable clock box
      final pc = makeWithStats(engine, MemPlaybackStore(), db, nowMs);

      await pc.openBook('b1');
      // Start playing (triggers onPlay via playingStream).
      await engine.play();
      await Future<void>.delayed(Duration.zero);

      // Advance clock by 15 s and fire the position stream to cross the autosave
      // interval. The stats tick should drain ~15 s into the buffer.
      nowMs[0] = 15000;
      engine.emit(const Duration(seconds: 15));
      await Future<void>.delayed(Duration.zero);

      final pending = await db.pendingByBook();
      expect(pending.containsKey('b1'), isTrue);
      final days = pending['b1']!['sess1']!;
      expect(days.length, 1);
      expect(days.single.date, '2026-06-14');
      expect(days.single.seconds, greaterThan(0));

      await pc.dispose();
      await db.close();
    });

    test('buffering (not playing) does not accrue', () async {
      final engine = FakeAudioEngine();
      final db = LibraryDatabase(NativeDatabase.memory());
      final nowMs = [0];
      final pc = makeWithStats(engine, MemPlaybackStore(), db, nowMs);

      await pc.openBook('b1');
      // Do NOT call engine.play() — engine stays paused.
      nowMs[0] = 15000;
      engine.emit(const Duration(seconds: 15));
      await Future<void>.delayed(Duration.zero);

      // No stats should have been buffered.
      expect(await db.pendingByBook(), isEmpty);

      await pc.dispose();
      await db.close();
    });

    test('book switch persists prior book stats before retargeting', () async {
      final engine = FakeAudioEngine();
      final db = LibraryDatabase(NativeDatabase.memory());
      final nowMs = [0];
      final pc = makeWithStats(
        engine,
        MemPlaybackStore(),
        db,
        nowMs,
        playlists: {
          'b1': playlistB1,
          'b2': const [PlayableChapter(uuid: 'x1', path: '/b2/x1/audio.mp3')],
        },
      );

      await pc.openBook('b1');
      await engine.play();
      await Future<void>.delayed(Duration.zero);

      // Advance 20 s, fire tick to accrue b1 stats.
      nowMs[0] = 20000;
      engine.emit(const Duration(seconds: 20));
      await Future<void>.delayed(Duration.zero);

      // Switch to b2 — should flush b1 stats into the buffer.
      await pc.switchBook('b2');

      final pending = await db.pendingByBook();
      expect(pending.containsKey('b1'), isTrue,
          reason: 'b1 stats must be flushed to buffer on switch');
      expect(pending['b1']!['sess1']!.single.seconds, greaterThan(0));

      await pc.dispose();
      await db.close();
    });

    test('monotonicMs wiring: a wall-clock jump is not credited as listening',
        () async {
      // #5597: guards the PlayerController -> StatsAccumulator wiring of
      // `monotonicMs` (companion_runtime passes a stopwatch in production).
      final engine = FakeAudioEngine();
      final db = LibraryDatabase(NativeDatabase.memory());
      var wallMs = 300000; // phone booted at 1970-01-01T00:05Z
      var monoMs = 0;
      var date = '1970-01-01';
      final pc = PlayerController(
        audioEngine: engine,
        playbackStore: MemPlaybackStore(),
        playlistLoader: (bookId) async => playlistB1,
        clock: () => DateTime.fromMillisecondsSinceEpoch(wallMs),
        saveInterval: const Duration(seconds: 10),
        statsDb: db,
        sessionId: 'sess1',
        localDate: () => date,
        monotonicMs: () => monoMs,
      );

      await pc.openBook('b1');
      await engine.play();
      await Future<void>.delayed(Duration.zero);

      // The wall clock is corrected to the real date; only 15 s really passed.
      wallMs = 1796029200000; // 2026-12-12T09:00Z
      monoMs = 15000;
      date = '2026-12-12';
      engine.emit(const Duration(seconds: 15));
      await Future<void>.delayed(Duration.zero);

      final days = (await db.pendingByBook())['b1']!['sess1']!;
      expect({for (final d in days) d.date: d.seconds}, {'2026-12-12': 15});

      await pc.dispose();
      await db.close();
    });
  });

  // ── app-10: LAN streaming + failure fallback ──────────────────────────────

  group('app-10 streaming', () {
    Future<StreamingConfig> cfg(
      FakeProxy proxy, {
      required bool streamOn,
      required bool onLan,
      Set<String> downloaded = const {},
      void Function()? onRepair,
    }) async {
      final fs = InMemoryFileStore();
      for (final p in downloaded) {
        await fs.writeBytes(p, const [0]); // seed as "exists"
      }
      return StreamingConfig(
        fileStore: fs,
        streamOverLan: () => streamOn,
        onHomeLan: () async => onLan,
        urlResolver: (path) => Uri.parse('https://lan:8443$path'),
        proxy: proxy,
        onRepairNeeded: onRepair ?? () {},
      );
    }

    List<PlayableChapter> list = const [
      PlayableChapter(uuid: 'u1', path: '/b1/u1/audio.mp3', audioUrl: '/api/books/b1/chapters/1/audio.mp3'),
    ];

    test('downloaded chapter plays the local file (proxy never starts)', () async {
      final engine = FakeAudioEngine();
      final proxy = FakeProxy();
      final pc = PlayerController(
        audioEngine: engine,
        playbackStore: MemPlaybackStore(),
        playlistLoader: (_) async => list,
        clock: () => DateTime.utc(2026, 6, 6),
        streaming: await cfg(proxy, streamOn: true, onLan: true, downloaded: {'/b1/u1/audio.mp3'}),
      );
      await pc.openBook('b1');
      expect(engine.calls, contains('set:/b1/u1/audio.mp3'));
      expect(proxy.starts, 0);
    });

    test('undownloaded + streaming + on Wi-Fi -> proxy start + register + stream (no headers)', () async {
      final engine = FakeAudioEngine();
      final proxy = FakeProxy();
      final pc = PlayerController(
        audioEngine: engine,
        playbackStore: MemPlaybackStore(),
        playlistLoader: (_) async => list,
        clock: () => DateTime.utc(2026, 6, 6),
        streaming: await cfg(proxy, streamOn: true, onLan: true),
      );
      await pc.openBook('b1');
      expect(proxy.starts, 1);
      expect(proxy.registered.single.toString(),
          'https://lan:8443/api/books/b1/chapters/1/audio.mp3');
      expect(engine.calls, contains('stream:http://127.0.0.1:9/s/id'));
    });

    test('toggle off / off-Wi-Fi -> needs download, proxy never starts', () async {
      for (final c in [
        await cfg(FakeProxy(), streamOn: false, onLan: true),
        await cfg(FakeProxy(), streamOn: true, onLan: false),
      ]) {
        final engine = FakeAudioEngine();
        final pc = PlayerController(
          audioEngine: engine,
          playbackStore: MemPlaybackStore(),
          playlistLoader: (_) async => list,
          clock: () => DateTime.utc(2026, 6, 6),
          streaming: c,
        );
        // Load the playlist first (openBook) — playChapter looks up the uuid in
        // the already-loaded playlist, it doesn't load one on demand.
        await pc.openBook('b1');
        final emitted = <String>[];
        pc.needsDownloadStream.listen(emitted.add);
        await pc.playChapter('u1'); // user-initiated
        await Future<void>.delayed(Duration.zero);
        expect(engine.calls.where((x) => x.startsWith('stream:')), isEmpty);
        expect(emitted, ['u1']); // user-initiated prompt
      }
    });

    test('errorStream with lastUpstreamStatus 404 -> needs-download, clears mapping, no re-pair', () async {
      final engine = FakeAudioEngine();
      final proxy = FakeProxy()..lastUpstreamStatus = 404;
      var repaired = 0;
      final pc = PlayerController(
        audioEngine: engine,
        playbackStore: MemPlaybackStore(),
        playlistLoader: (_) async => list,
        clock: () => DateTime.utc(2026, 6, 6),
        streaming: await cfg(proxy, streamOn: true, onLan: true, onRepair: () => repaired++),
      );
      // Load the playlist first (openBook) — playChapter looks up the uuid in
      // the already-loaded playlist, it doesn't load one on demand.
      await pc.openBook('b1');
      final emitted = <String>[];
      pc.needsDownloadStream.listen(emitted.add);
      await pc.playChapter('u1'); // streams
      engine.emitError('boom');
      await Future<void>.delayed(Duration.zero);
      expect(emitted, ['u1']);
      expect(proxy.clears, greaterThanOrEqualTo(1));
      expect(repaired, 0);
    });

    test('errorStream with lastUpstreamStatus 401 -> onRepairNeeded, no download prompt', () async {
      final engine = FakeAudioEngine();
      final proxy = FakeProxy()..lastUpstreamStatus = 401;
      var repaired = 0;
      final pc = PlayerController(
        audioEngine: engine,
        playbackStore: MemPlaybackStore(),
        playlistLoader: (_) async => list,
        clock: () => DateTime.utc(2026, 6, 6),
        streaming: await cfg(proxy, streamOn: true, onLan: true, onRepair: () => repaired++),
      );
      // Load the playlist first (openBook) — playChapter looks up the uuid in
      // the already-loaded playlist, it doesn't load one on demand.
      await pc.openBook('b1');
      final emitted = <String>[];
      pc.needsDownloadStream.listen(emitted.add);
      await pc.playChapter('u1');
      engine.emitError('boom');
      await Future<void>.delayed(Duration.zero);
      expect(repaired, 1);
      expect(emitted, isEmpty);
    });

    test('errorStream with lastUpstreamStatus 403 -> download prompt, never a re-pair', () async {
      // #898: a 403 is a scope denial; re-pairing mints a token with the SAME
      // scope, so re-pairing would loop deny -> re-pair -> deny forever.
      final engine = FakeAudioEngine();
      final proxy = FakeProxy()..lastUpstreamStatus = 403;
      var repaired = 0;
      final pc = PlayerController(
        audioEngine: engine,
        playbackStore: MemPlaybackStore(),
        playlistLoader: (_) async => list,
        clock: () => DateTime.utc(2026, 6, 6),
        streaming: await cfg(proxy, streamOn: true, onLan: true, onRepair: () => repaired++),
      );
      await pc.openBook('b1');
      final emitted = <String>[];
      pc.needsDownloadStream.listen(emitted.add);
      await pc.playChapter('u1');
      engine.emitError('boom');
      await Future<void>.delayed(Duration.zero);
      expect(repaired, 0, reason: 'a scope denial must never re-pair');
      expect(emitted, contains('u1'));
    });

    test(
        'initial-load throw (non-auth) routes to needs-download once, '
        'and a later errorStream for the same load is a no-op (idempotency)',
        () async {
      final engine = FakeAudioEngine();
      // lastUpstreamStatus left at its default (null) — a non-401/403 outcome.
      final proxy = FakeProxy();
      var repaired = 0;
      final pc = PlayerController(
        audioEngine: engine,
        playbackStore: MemPlaybackStore(),
        playlistLoader: (_) async => list,
        clock: () => DateTime.utc(2026, 6, 6),
        streaming: await cfg(proxy, streamOn: true, onLan: true, onRepair: () => repaired++),
      );
      // openBook's own initial load must succeed quietly (throwOnStream is still
      // false here) — otherwise it would ALSO route through the failure channel,
      // confounding the single-route assertion below.
      await pc.openBook('b1');
      final emitted = <String>[];
      pc.needsDownloadStream.listen(emitted.add);

      // Now arm the throw and reload the same chapter — this is the initial-load
      // `catch` branch in _loadSource (not the errorStream branch).
      engine.throwOnStream = true;
      await pc.playChapter('u1');
      await Future<void>.delayed(Duration.zero);
      expect(emitted, ['u1'],
          reason: 'initial-load throw must route to needs-download exactly once');
      expect(proxy.clears, 1);
      expect(repaired, 0, reason: 'non-auth failure must not trigger repair');

      // Double-fire idempotency (the load-bearing property): a subsequent
      // errorStream event for the SAME failed load must be a no-op, because
      // _handleStreamFailure already nulled _streamingGen (so the errorStream
      // closure now passes a null gen). Without the guard, this would route a
      // second time (emitted == ['u1', 'u1']).
      engine.emitError('late');
      await Future<void>.delayed(Duration.zero);
      expect(emitted, ['u1'],
          reason: 'a late errorStream for an already-routed failure must not '
              'double-fire needs-download');
      expect(proxy.clears, 1,
          reason: 'clearMapping must not be called a second time for the same failure');
    });

    test(
        'initial-load throw with lastUpstreamStatus 401 -> onRepairNeeded once, no download prompt',
        () async {
      final engine = FakeAudioEngine();
      final proxy = FakeProxy()..lastUpstreamStatus = 401;
      var repaired = 0;
      final pc = PlayerController(
        audioEngine: engine,
        playbackStore: MemPlaybackStore(),
        playlistLoader: (_) async => list,
        clock: () => DateTime.utc(2026, 6, 6),
        streaming: await cfg(proxy, streamOn: true, onLan: true, onRepair: () => repaired++),
      );
      // openBook's own initial load must succeed quietly first (see the sibling
      // test above for why).
      await pc.openBook('b1');
      final emitted = <String>[];
      pc.needsDownloadStream.listen(emitted.add);
      engine.throwOnStream = true;
      await pc.playChapter('u1');
      await Future<void>.delayed(Duration.zero);
      expect(repaired, 1);
      expect(emitted, isEmpty);
    });

    test('auto-advance into a needs-download chapter halts (no play/stream)', () async {
      // ch1 downloaded, ch2 not; streaming OFF so ch2 resolves to needsDownload.
      final engine = FakeAudioEngine();
      final proxy = FakeProxy();
      const two = [
        PlayableChapter(uuid: 'u1', path: '/b1/u1.mp3', audioUrl: '/api/books/b1/chapters/1/audio.mp3'),
        PlayableChapter(uuid: 'u2', path: '/b1/u2.mp3', audioUrl: '/api/books/b1/chapters/2/audio.mp3'),
      ];
      final pc = PlayerController(
        audioEngine: engine,
        playbackStore: MemPlaybackStore(),
        playlistLoader: (_) async => two,
        clock: () => DateTime.utc(2026, 6, 6),
        streaming: await cfg(proxy, streamOn: false, onLan: true, downloaded: {'/b1/u1.mp3'}),
      );
      await pc.openBook('b1'); // loads u1 (downloaded local file)
      await pc.play();
      engine.calls.clear();
      engine.emitCompletion(); // end of u1 -> _advance into u2 (needsDownload)
      await Future<void>.delayed(Duration.zero);
      // No new source loaded and no play() on the quiet-halt path.
      expect(
        engine.calls.where((x) =>
            x.startsWith('set:') || x.startsWith('stream:') || x == 'play'),
        isEmpty,
      );
    });

    test(
        'a late error from the OUTGOING stream is ignored while switching to a '
        'new stream (no misattributed failure for the incoming chapter) (#1579)',
        () async {
      final engine = FakeAudioEngine();
      final proxy = FakeProxy();
      const two = [
        PlayableChapter(uuid: 'u1', path: '/b1/u1.mp3', audioUrl: '/api/books/b1/chapters/1/audio.mp3'),
        PlayableChapter(uuid: 'u2', path: '/b1/u2.mp3', audioUrl: '/api/books/b1/chapters/2/audio.mp3'),
      ];
      var repaired = 0;
      final pc = PlayerController(
        audioEngine: engine,
        playbackStore: MemPlaybackStore(),
        playlistLoader: (_) async => two,
        clock: () => DateTime.utc(2026, 6, 6),
        streaming: await cfg(proxy, streamOn: true, onLan: true, onRepair: () => repaired++),
      );
      await pc.openBook('b1'); // u1 streams and confirms
      final emitted = <String>[];
      pc.needsDownloadStream.listen(emitted.add);
      final clearsBefore = proxy.clears;

      // Begin switching to u2 (also a stream) but hold its load mid-flight so the
      // incoming stream is NOT yet confirmed when the stale error arrives.
      engine.streamGate = Completer<void>();
      final switching = pc.playChapter('u2');
      await Future<void>.delayed(Duration.zero);

      // A late teardown error from the OUTGOING u1 stream lands during u2's load.
      proxy.lastUpstreamStatus = 404; // as if it were u1's failing status
      engine.emitError('u1 late teardown');
      await Future<void>.delayed(Duration.zero);

      // It must NOT be routed as u2's failure.
      expect(emitted, isEmpty,
          reason: 'a superseded stream error must not download-to-play the incoming chapter');
      expect(repaired, 0);
      expect(proxy.clears, clearsBefore,
          reason: 'the incoming stream mapping must not be cleared by a stale error');

      // u2 finishes loading and becomes the confirmed stream.
      engine.streamGate!.complete();
      await switching;
      expect(engine.calls, contains('stream:http://127.0.0.1:9/s/id'));

      // Sanity: a genuine mid-stream error for u2 now DOES route.
      engine.emitError('u2 real failure');
      await Future<void>.delayed(Duration.zero);
      expect(emitted, ['u2']);
    });

    test('dispose disposes the proxy', () async {
      final proxy = FakeProxy();
      final pc = PlayerController(
        audioEngine: FakeAudioEngine(),
        playbackStore: MemPlaybackStore(),
        playlistLoader: (_) async => list,
        clock: () => DateTime.utc(2026, 6, 6),
        streaming: await cfg(proxy, streamOn: true, onLan: true),
      );
      await pc.dispose();
      expect(proxy.disposed, isTrue);
    });
  });

  group('a pick that cannot load is refused (#4991)', () {
    const chapters = [
      PlayableChapter(uuid: 'u1', path: '/b1/u1.mp3'),
      PlayableChapter(uuid: 'u2', path: '/b1/u2.mp3'),
      PlayableChapter(uuid: 'u3', path: '/b1/u3.mp3'),
    ];

    // u1 downloaded unless said otherwise; streaming is off unless [streamOn].
    Future<PlayerController> player(
      FakeAudioEngine engine,
      MemPlaybackStore store, {
      Set<String> downloaded = const {'/b1/u1.mp3'},
      bool streamOn = false,
      Future<bool> Function()? onHomeLan,
      InMemoryFileStore? files,
    }) async {
      final fs = files ?? InMemoryFileStore();
      for (final p in downloaded) {
        await fs.writeBytes(p, const [0]);
      }
      return PlayerController(
        audioEngine: engine,
        playbackStore: store,
        playlistLoader: (_) async => chapters,
        clock: () => DateTime.utc(2026, 6, 6, 12),
        skipBehavior: SkipButtonBehavior.chapter,
        streaming: StreamingConfig(
          fileStore: fs,
          streamOverLan: () => streamOn,
          onHomeLan: onHomeLan ?? () async => true,
          urlResolver: (path) => Uri.parse('https://lan:8443$path'),
          proxy: FakeProxy(),
          onRepairNeeded: () {},
        ),
      );
    }

    Future<void> settle() => Future<void>.delayed(Duration.zero);

    // u1 is playing at 42 s; the logs are empty from here.
    Future<({PlayerController pc, List<String> prompts, List<String> shown})>
        playingU1(FakeAudioEngine engine, MemPlaybackStore store) async {
      final pc = await player(engine, store);
      await pc.openBook('b1');
      await pc.play();
      engine.emit(const Duration(seconds: 42));
      await settle();
      final prompts = <String>[];
      final shown = <String>[];
      pc.needsDownloadStream.listen(prompts.add);
      pc.nowPlayingStream.listen((n) => shown.add(n!.id));
      engine.calls.clear();
      return (pc: pc, prompts: prompts, shown: shown);
    }

    String row(MemPlaybackStore store) {
      final p = store.map['b1']!;
      return '${p.chapterUuid}/${p.positionMs}';
    }

    test('a tap: the playing chapter stays and its position is saved', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore();
      final p = await playingU1(engine, store);

      await p.pc.playChapter('u2');
      await settle();

      expect(p.pc.currentChapterUuid, 'u1');
      expect(engine.calls, isEmpty);
      expect(p.shown, isEmpty);
      expect(engine.playing, isTrue);
      engine.emit(const Duration(seconds: 1700));
      await p.pc.saveNow();
      expect(row(store), 'u1/1700000');
      await p.pc.dispose();
    });

    test('a tap emits the refused chapter once on needsDownloadStream',
        () async {
      final p = await playingU1(FakeAudioEngine(), MemPlaybackStore());

      await p.pc.playChapter('u2');
      await settle();

      expect(p.prompts, ['u2']);
      await p.pc.dispose();
    });

    test('Next onto a chapter that cannot load is refused the same way',
        () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore();
      final p = await playingU1(engine, store);

      await p.pc.skip(forward: true);
      await settle();

      expect(p.pc.currentChapterUuid, 'u1');
      expect(engine.calls, isEmpty);
      expect(engine.playing, isTrue);
      expect(p.prompts, ['u2']);
      await p.pc.saveNow();
      expect(row(store), 'u1/42000');
      await p.pc.dispose();
    });

    test('auto-advance stays on the finished chapter and emits', () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore();
      final p = await playingU1(engine, store);

      engine.emitCompletion();
      await settle();

      expect(p.pc.currentChapterUuid, 'u1');
      expect(engine.calls, isEmpty);
      expect(p.shown, isEmpty);
      expect(p.prompts, ['u2']);
      await p.pc.saveNow();
      expect(row(store), 'u1/42000');
      await p.pc.dispose();
    });

    test('a paused pick is refused too: the engine keeps the held chapter',
        () async {
      final engine = FakeAudioEngine();
      final store = MemPlaybackStore();
      final p = await playingU1(engine, store);
      await p.pc.pause();
      engine.calls.clear();

      await p.pc.playChapter('u2');
      await settle();

      expect(p.pc.currentChapterUuid, 'u1');
      expect(engine.calls, isEmpty);
      expect(p.prompts, ['u2']);
      engine.emit(const Duration(seconds: 50));
      await p.pc.saveNow();
      expect(row(store), 'u1/50000');
      await p.pc.dispose();
    });

    test('two quick Next presses still step two chapters', () async {
      final engine = FakeAudioEngine();
      final pc = await player(engine, MemPlaybackStore(),
          downloaded: {'/b1/u1.mp3', '/b1/u2.mp3', '/b1/u3.mp3'});
      await pc.openBook('b1');

      await Future.wait([pc.skip(forward: true), pc.skip(forward: true)]);

      expect(pc.currentChapterUuid, 'u3');
      expect(engine.loadedPath, '/b1/u3.mp3');
      await pc.dispose();
    });

    test('a slow check of an older pick does not override a newer pick',
        () async {
      final engine = FakeAudioEngine();
      Completer<bool>? lan;
      final pc = await player(engine, MemPlaybackStore(),
          downloaded: {'/b1/u1.mp3', '/b1/u3.mp3'},
          streamOn: true, onHomeLan: () {
        final held = lan;
        lan = null;
        return held?.future ?? Future.value(false);
      });
      await pc.openBook('b1');
      final held = Completer<bool>();
      lan = held;
      final older = pc.playChapter('u2');
      await settle();
      await pc.playChapter('u3');
      final prompts = <String>[];
      pc.needsDownloadStream.listen(prompts.add);

      held.complete(false);
      await older;
      await settle();

      expect(pc.currentChapterUuid, 'u3');
      expect(prompts, isEmpty);
      await pc.dispose();
    });

    test('an auto-advance check overtaken by a pick does nothing', () async {
      final engine = FakeAudioEngine();
      Completer<bool>? lan;
      final pc = await player(engine, MemPlaybackStore(),
          downloaded: {'/b1/u1.mp3', '/b1/u3.mp3'},
          streamOn: true, onHomeLan: () {
        final held = lan;
        lan = null;
        return held?.future ?? Future.value(false);
      });
      await pc.openBook('b1');
      final held = Completer<bool>();
      lan = held;
      engine.emitCompletion();
      await settle();
      await pc.playChapter('u3');
      final prompts = <String>[];
      pc.needsDownloadStream.listen(prompts.add);
      engine.calls.clear();

      held.complete(true);
      await settle();

      expect(pc.currentChapterUuid, 'u3');
      expect(engine.calls, isEmpty);
      expect(prompts, isEmpty);
      await pc.dispose();
    });

    test('a check still pending when the book is switched loads nothing in '
        'the new book', () async {
      final engine = FakeAudioEngine();
      const other = [
        PlayableChapter(uuid: 'v1', path: '/b2/v1.mp3'),
        PlayableChapter(uuid: 'v2', path: '/b2/v2.mp3'),
        PlayableChapter(uuid: 'v3', path: '/b2/v3.mp3'),
      ];
      Completer<bool>? lan;
      final fs = InMemoryFileStore();
      for (final p in ['/b1/u1.mp3', '/b2/v1.mp3']) {
        await fs.writeBytes(p, const [0]);
      }
      final pc = PlayerController(
        audioEngine: engine,
        playbackStore: MemPlaybackStore(),
        playlistLoader: (id) async => id == 'b1' ? chapters : other,
        clock: () => DateTime.utc(2026, 6, 6, 12),
        skipBehavior: SkipButtonBehavior.chapter,
        streaming: StreamingConfig(
          fileStore: fs,
          streamOverLan: () => true,
          onHomeLan: () {
            final held = lan;
            lan = null;
            return held?.future ?? Future.value(false);
          },
          urlResolver: (path) => Uri.parse('https://lan:8443$path'),
          proxy: FakeProxy(),
          onRepairNeeded: () {},
        ),
      );
      await pc.openBook('b1');
      final held = Completer<bool>();
      lan = held;
      final pick = pc.playChapter('u3'); // chapter 3 of b1, check pending
      await settle();
      await pc.openBook('b2'); // b2 opens on its downloaded first chapter
      final prompts = <String>[];
      final shown = <String>[];
      pc.needsDownloadStream.listen(prompts.add);
      pc.nowPlayingStream.listen((n) => shown.add(n!.id));
      engine.calls.clear();

      held.complete(true); // b1's u3 could now stream
      await pick;
      await settle();

      expect(pc.currentBookId, 'b2');
      expect(pc.currentChapterUuid, 'v1');
      expect(engine.calls, isEmpty);
      expect(shown, isEmpty);
      expect(prompts, isEmpty);
      await pc.dispose();
    });

    test('a paused pick with no chapter held moves to the unloadable chapter '
        'and prompts once', () async {
      final engine = FakeAudioEngine();
      final pc = await player(engine, MemPlaybackStore(), downloaded: {});
      await pc.openBook('b1'); // u1 cannot load: nothing is held
      expect(engine.playing, isFalse);
      final prompts = <String>[];
      pc.needsDownloadStream.listen(prompts.add);

      await pc.playChapter('u2');
      await settle();

      expect(pc.currentChapterUuid, 'u2');
      expect(prompts, ['u2']);
      await pc.dispose();
    });
  });
}
