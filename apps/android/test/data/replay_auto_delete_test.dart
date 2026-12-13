import 'dart:async';

import 'package:drift/native.dart';
import 'package:flutter/gestures.dart' show kPressTimeout;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:castwright/src/ui/adaptive_library_shell.dart';
import 'package:castwright/src/ui/library_home_screen.dart';
import 'package:castwright/src/ui/library_pane.dart' show ActiveBook;
import 'package:castwright/src/ui/player_pane.dart';
import 'package:castwright/src/ui/waveform_bar.dart';
import 'package:castwright/src/data/audio_engine.dart';
import 'package:castwright/src/data/api_client.dart';
import 'package:castwright/src/data/chapter_downloader.dart';
import 'package:castwright/src/data/companion_audio_handler.dart';
import 'package:castwright/src/data/companion_runtime.dart';
import 'package:castwright/src/data/cover_thumbnails.dart';
import 'package:castwright/src/data/drift_local_library.dart';
import 'package:castwright/src/data/file_store.dart';
import 'package:castwright/src/data/library_database.dart';
import 'package:castwright/src/data/pairing_service.dart' show Connection;
import 'package:castwright/src/data/player_controller.dart';
import 'package:castwright/src/data/resume_sync_service.dart';
import 'package:castwright/src/data/settings_store.dart';
import 'package:castwright/src/data/sync_controller.dart';
import 'package:castwright/src/data/sync_engine.dart';
import 'package:castwright/src/demo/demo_http_send.dart';
import 'package:castwright/src/domain/app_settings.dart';
import 'package:castwright/src/domain/paired_server.dart';
import 'package:castwright/src/domain/sleep_timer.dart';
import 'package:castwright/src/domain/sync_manifest.dart';

// Review finding on PR #5291 (#5110): with Auto-delete on, a finished book the
// user replays and re-downloads must not lose its audio on the NEXT download of
// another book. Drives SyncController.downloadBook followed by
// CompanionRuntime.enforceStorageCap(justDownloadedBookId:), run outside
// _downloading (see the download() helper), against a real DriftLocalLibrary.
// The screen's own path, through runtime.downloadBook, is covered in
// library_home_download_test.dart.

class _ProgressApi implements ListenProgressApi {
  /// What the server answers per book; unset books have no remote point.
  final Map<String, RemoteProgress> remote = {};

  /// When set, D's pull does not answer until this completes.
  Future<void>? gate;
  @override
  Future<RemoteProgress?> getListenProgress(String bookId) async {
    if (bookId == 'D') await gate;
    return remote[bookId];
  }
  @override
  Future<void> putListenProgress(String bookId,
      {required int chapterId,
      required double currentSec,
      required String listenedAt}) async {}
}

class _Manifest implements ManifestApi {
  _Manifest(this.details);
  final Map<String, SyncManifestBookDetail> details;
  @override
  Future<SyncManifestIndex> index({String? since}) async => throw Exception('n/a');
  @override
  Future<SyncManifestBookDetail> bookDetail(String bookId) async =>
      details[bookId]!;
}

SyncManifestBookDetail _detail(String book,
        {int chapters = 2, double? durationSec}) =>
    SyncManifestBookDetail(
      schemaVersion: 1,
      bookId: book,
      updatedAt: 't',
      activeChapterUuids: [for (var n = 1; n <= chapters; n++) '$book-u$n'],
      chapters: [
        for (var n = 1; n <= chapters; n++)
          SyncManifestChapter(
            uuid: '$book-u$n',
            id: n,
            title: 'ch$n',
            durationSec: durationSec,
            fingerprint: 'fp-$book-$n',
            urlSuffix: 'audio.mp3',
            audioUrl: '/api/books/$book/chapters/$n/audio.mp3',
          ),
      ],
    );

/// A controllable engine: tests set the duration, move the position and read
/// where the last seek landed.
class _Engine implements AudioEngine {
  final _pos = StreamController<Duration>.broadcast();
  final _playingCtl = StreamController<bool>.broadcast();
  final _completion = StreamController<void>.broadcast();
  bool _playing = false;
  Duration _position = Duration.zero;
  Duration? _duration;

  /// When set, loading a file takes the duration this returns for its path
  /// (null keeps the current one), so books can differ in length.
  Duration? Function(String path)? durationFor;

  @override
  Duration get position => _position;
  @override
  Stream<Duration> get positionStream => _pos.stream;
  @override
  Duration? get duration => _duration;
  @override
  Stream<Duration?> get durationStream => const Stream.empty();
  @override
  Stream<void> get completionStream => _completion.stream;
  @override
  Stream<Object> get errorStream => const Stream.empty();
  @override
  bool get playing => _playing;
  @override
  Stream<bool> get playingStream => _playingCtl.stream;
  @override
  Future<void> play() async {
    _playing = true;
    _playingCtl.add(true);
  }

  @override
  Future<void> pause() async {
    _playing = false;
    _playingCtl.add(false);
  }

  @override
  Future<void> seek(Duration p) async => _position = p;
  @override
  Future<void> setFilePath(String path) async {
    _position = Duration.zero;
    _duration = durationFor?.call(path) ?? _duration;
  }
  @override
  Future<void> setStreamUrl(String url, {Map<String, String>? headers}) async {}
  @override
  Future<void> setSpeed(double s) async {}
  @override
  Future<void> setVolumeBoost(double db) async {}
  @override
  Future<void> dispose() async {
    await _pos.close();
    await _playingCtl.close();
  }

  void setDuration(Duration d) => _duration = d;
  void complete() => _completion.add(null);
  void emitPosition(Duration p) {
    _position = p;
    _pos.add(p);
  }
}

/// A store whose `deleteDir` can be parked: [entered] completes when the first
/// delete starts, and while [gate] is set that delete does not finish until it
/// completes. Completer-driven, so a test needs no timings.
class _GatedFs extends InMemoryFileStore {
  Completer<void>? gate;
  final entered = Completer<void>();
  int _deletes = 0;
  final _nthStarted = <int, Completer<void>>{};

  /// Completes once the [n]th delete (1-based, across all passes) has started.
  Future<void> deleteStarted(int n) => _deletes >= n
      ? Future.value()
      : (_nthStarted[n] ??= Completer<void>()).future;
  @override
  Future<void> deleteDir(String path) async {
    _deletes++;
    if (_nthStarted[_deletes] case final c? when !c.isCompleted) c.complete();
    if (!entered.isCompleted) entered.complete();
    await gate?.future;
    return super.deleteDir(path);
  }
}

void main() {
  late _Engine engine;
  late _GatedFs fs;
  late DriftLocalLibrary lib;
  late CompanionRuntime runtime;
  late _Manifest manifest;
  late _ProgressApi progressApi;

  /// While set, a fetch of book B's second chapter does not answer until it completes.
  Completer<void>? holdBChapter2;
  late Completer<void> bChapter2Requested;

  setUp(() {
    holdBChapter2 = null;
    bChapter2Requested = Completer<void>();
    engine = _Engine();
    fs = _GatedFs();
    lib = DriftLocalLibrary(LibraryDatabase(NativeDatabase.memory()), fs,
        root: '/d');
    const connection = Connection(
      server: PairedServer(
          url: 'https://studio.local:8443', token: 't', caFingerprint: 'f'),
      caPem: 'pem',
    );
    final api = ApiClient(connection, send: demoHttpSend(offline: true));
    manifest = _Manifest({
      for (final b in ['A', 'B', 'C']) b: _detail(b),
      'D': _detail('D', chapters: 1, durationSec: 120),
      'M': _detail('M', chapters: 3),
    });
    progressApi = _ProgressApi();
    final sync = SyncController(
      manifestApi: manifest,
      localLibrary: lib,
      chapterDownloader: ChapterDownloader(
        (url, headers) async {
          if (url.path.contains('/books/B/chapters/2/')) {
            if (!bChapter2Requested.isCompleted) bChapter2Requested.complete();
            await holdBChapter2?.future;
          }
          return RangeResponse(statusCode: 200, body: Stream.value([1, 2, 3]));
        },
        fs,
        delay: (_) async {},
      ),
      urlResolver: (p) => Uri.parse('https://s$p'),
      peaksFetcher: (b, c) async => const [],
    );
    final player = PlayerController(
      audioEngine: engine,
      playbackStore: lib,
      playlistLoader: (b) async => sync.playlistFor(b),
      clock: () => DateTime.fromMillisecondsSinceEpoch(0),
    );
    runtime = CompanionRuntime.forDemo(
      api: api,
      library: lib,
      sync: sync,
      player: player,
      thumbnails: ThumbnailCache(
        fs: fs,
        store: lib,
        fetch: (b) async => throw StateError('no cover'),
        root: '/t',
      ),
      settingsStore: SettingsStore(fs, path: '/t/settings.json'),
      settings: AppSettings.defaults
          .copyWith(autoDeleteFinished: true, keepRecentBooks: 1),
      resumeSync: ResumeSyncService(
        progressApi: progressApi,
        playbackStore: lib,
        chapterIdResolver: (b, u) async => null,
        onPulled: player.applyPulledResume,
      ),
      sleepTimer: SleepTimer(onExpire: () {}),
    );
  });

  tearDown(() async => lib.close());

  // Stands in for a download: sync.downloadBook, then enforceStorageCap run
  // OUTSIDE CompanionRuntime._downloading (the screen's _download now goes
  // through runtime.downloadBook, which holds the book in _downloading), so
  // justDownloadedBookId is the only protection the book has here.
  Future<void> download(String book) async {
    await runtime.sync.downloadBook(book);
    await runtime.enforceStorageCap(justDownloadedBookId: book);
  }

  Future<bool> hasAudio(String book) async =>
      await fs.exists('/d/books/$book/$book-u1/audio.mp3') &&
      await fs.exists('/d/books/$book/$book-u2/audio.mp3');

  // The player moves on to another book, so the previous one is no longer held.
  Future<void> switchAwayToC() async {
    await download('C');
    await runtime.player.openBook('C', bookTitle: 'Book C');
    expect(runtime.player.currentBookId, 'C');
  }

  test('a replayed + re-downloaded finished book keeps its audio when another book is downloaded',
      () async {
    await download('A');
    await lib.markBookFinished('A');
    await download('C'); // auto-delete drops finished A
    expect(await hasAudio('A'), isFalse);

    await lib.clearBookFinished('A'); // user replays A
    await lib.markPlayed('A', '2026-12-05T10:00:00Z');
    await download('A');
    expect(await hasAudio('A'), isTrue);

    await download('B'); // next download of any other book
    expect(await hasAudio('A'), isTrue);
    expect(await lib.chapterFingerprints('A'),
        {'A-u1': 'fp-A-1', 'A-u2': 'fp-A-2'});
  });

  // #5535: the policy never deletes the book the player holds.
  Future<void> holdFinishedA() async {
    await download('A');
    await lib.markBookFinished('A');
    await runtime.activateBook('A', title: 'Book A');
  }

  test('the finished book the player holds keeps its audio when the policy runs',
      () async {
    await holdFinishedA();
    await runtime.enforceStorageCap();
    expect(await hasAudio('A'), isTrue);
  });

  test('once the player switches away, the finished book loses its audio',
      () async {
    await holdFinishedA();
    await download('B');
    await runtime.activateBook('B', title: 'Book B');
    await runtime.enforceStorageCap();
    expect(await hasAudio('A'), isFalse);
  });

  test('over the cap, the held book stays and a newer unheld book is evicted',
      () async {
    await download('A');
    await download('B');
    await runtime.activateBook('A', title: 'Book A');
    await lib.markPlayed('A', '2026-12-01T10:00:00Z'); // held, and the oldest
    await lib.markPlayed('B', '2026-12-02T10:00:00Z');
    // Each book is 6 bytes. keepRecentBooks 0, or recency alone would keep B.
    runtime.settings =
        AppSettings.defaults.copyWith(storageCapBytes: 8, keepRecentBooks: 0);

    await runtime.enforceStorageCap();

    expect(await hasAudio('A'), isTrue);
    expect(await hasAudio('B'), isFalse);
    expect((await lib.bookUsages()).map((b) => b.bookId), ['A']);
  });

  // Review pass 4: a book finished offline only has `hidden` set (no pull ever
  // stored books.finished), but its chapters are all ticked by markBookFinished,
  // which is what the release gate reads. Selecting it must clear those ticks.
  test('opening a book finished offline (never pulled) keeps its audio on the next download, with no re-download',
      () async {
    await download('A');
    await lib.markBookFinished('A'); // local finish only; no setBookSyncState

    // Selecting it (what the library's _onSelect does) releases it, then opens it.
    await releaseBookIfFinished(lib, runtime.api, 'A');
    await runtime.activateBook('A', title: 'Book A'); // real openBook + markPlayed
    await runtime.player.playChapter('A-u1'); // re-listening from chapter 1

    await download('B'); // next download of any other book
    expect(await hasAudio('A'), isTrue);
    expect(await lib.finishedChapterUuids('A'), isEmpty);
  });

  test('a re-downloaded finished book keeps its audio when another book is downloaded (no replay yet)',
      () async {
    await download('A');
    await lib.markBookFinished('A');
    await download('C');
    expect(await hasAudio('A'), isFalse);

    await download('A'); // re-download only
    await download('B');
    expect(await hasAudio('A'), isTrue);
  });

  // Review finding on PR #5831: a book still downloading has rows for the chapters
  // already fetched and was never played, so it sorted oldest and the launch /
  // auto-sync pass (nothing protected) evicted it under the download.
  test('a pass run while a book is mid-download leaves its fetched chapters in place',
      () async {
    await download('A');
    await lib.markPlayed('A', '2026-12-01T10:00:00Z');
    holdBChapter2 = Completer<void>();
    final inFlight = runtime.downloadBook('B'); // chapter 1 lands, chapter 2 is held
    await bChapter2Requested.future;
    // A and B's first chapter are 9 bytes; A is the one recent book kept.
    runtime.settings =
        AppSettings.defaults.copyWith(storageCapBytes: 8, keepRecentBooks: 1);

    await runtime.enforceStorageCap(); // the launch / auto-sync pass

    expect(await fs.exists('/d/books/B/B-u1/audio.mp3'), isTrue);
    expect(await lib.chapterFingerprints('B'), containsPair('B-u1', 'fp-B-1'));
    holdBChapter2!.complete();
    await inFlight;
    expect(await hasAudio('B'), isTrue);
  });

  // Review pass 2 on PR #5831: the in-flight set was read once, when the plan was
  // made, so a download started while the pass was deleting was still evicted.
  test('a download that starts mid-pass on a book the plan evicts keeps its rows and files',
      () async {
    await download('A');
    await download('B');
    await lib.markPlayed('A', '2026-12-01T10:00:00Z');
    await lib.setChapterFinished('A-u1', true);
    // B's chapter 2 changed on the server, so an Update fetches only that one.
    manifest.details['B'] = SyncManifestBookDetail(
      schemaVersion: 1,
      bookId: 'B',
      updatedAt: 't2',
      activeChapterUuids: ['B-u1', 'B-u2'],
      chapters: [
        for (final c in _detail('B').chapters)
          c.uuid == 'B-u2'
              ? SyncManifestChapter(
                  uuid: c.uuid,
                  id: c.id,
                  title: c.title,
                  fingerprint: 'fp-B-2-new',
                  urlSuffix: c.urlSuffix,
                  audioUrl: c.audioUrl)
              : c,
      ],
    );
    // Each book is 6 bytes; A is the one recent book kept, so the plan drops A-u1
    // and evicts B.
    runtime.settings = runtime.settings
        .copyWith(storageCapBytes: 8, keepRecentBooks: 1);
    fs.gate = Completer<void>();
    holdBChapter2 = Completer<void>();
    bChapter2Requested = Completer<void>();

    final pass = runtime.enforceStorageCap(); // not awaited
    await fs.entered.future; // A-u1's delete is parked
    final update = runtime.downloadBook('B'); // B is now in flight
    await bChapter2Requested.future;
    fs.gate!.complete();
    await pass;
    holdBChapter2!.complete();
    await update;

    expect(await fs.exists('/d/books/B/B-u1/audio.mp3'), isTrue);
    expect(await lib.chapterFingerprints('B'),
        {'B-u1': 'fp-B-1', 'B-u2': 'fp-B-2-new'});
  });

  // The post-download pass runs inside downloadBook, before the book leaves the
  // in-flight set, so no concurrent pass can see the finished book unprotected.
  test('downloadBook runs its own pass: it drops a finished book and keeps the one that landed',
      () async {
    await download('A');
    await lib.markBookFinished('A');

    await runtime.downloadBook('C');

    expect(await hasAudio('A'), isFalse);
    expect(await hasAudio('C'), isTrue);
  });

  // Review pass 3 on PR #5831: the ordering above is load-bearing. A pass that plans
  // while the book's own post-download pass is running must still see the book as
  // in flight, or it evicts the book that just landed (never played, so the oldest).
  test('a pass that plans during the book\'s own post-download pass does not evict the book',
      () async {
    await runtime.sync.downloadBook('A');
    await runtime.sync.downloadBook('C');
    await runtime.sync.downloadBook('M'); // 9 bytes
    await lib.markPlayed('A', '2026-12-01T10:00:00Z');
    await lib.markPlayed('C', '2026-06-01T10:00:00Z');
    await lib.markPlayed('M', '2026-01-01T10:00:00Z');
    await lib.setChapterFinished('C-u1', true); // Auto-delete frees C-u1 first
    // A, C and M are 6 + 6 + 9; B adds 6. Dropping M alone brings it under the cap.
    runtime.settings =
        AppSettings.defaults.copyWith(storageCapBytes: 15, keepRecentBooks: 1);
    fs.gate = Completer<void>();

    final own = runtime.downloadBook('B'); // its own pass parks on C-u1's delete
    await fs.deleteStarted(1);
    final concurrent = runtime.enforceStorageCap(); // the launch / auto-sync pass
    await fs.deleteStarted(2); // it plans with B's own pass still running
    fs.gate!.complete();
    await Future.wait([own, concurrent]);

    expect(await hasAudio('B'), isTrue);
    expect(await fs.exists('/d/books/M/M-u1/audio.mp3'), isFalse);
  });

  // #5535 review pass 4: the runtime hands applyEviction a live `isHeld`; the
  // library's own tests pass one directly, so only this pins the wiring.
  test('RACE-M: a book the player opens mid-pass keeps the chapters after the one already being deleted',
      () async {
    await runtime.sync.downloadBook('M');
    await lib.setChapterFinished('M-u1', true);
    await lib.setChapterFinished('M-u2', true);
    fs.gate = Completer<void>();

    final pass = runtime.enforceStorageCap(); // not awaited
    await fs.entered.future; // ch1's delete is in flight
    await runtime.activateBook('M', title: 'Book M');
    expect(runtime.player.currentBookId, 'M');
    fs.gate!.complete();
    await pass;

    expect(await fs.exists('/d/books/M/M-u1/audio.mp3'), isFalse);
    expect(await fs.exists('/d/books/M/M-u2/audio.mp3'), isTrue);
    expect(await fs.exists('/d/books/M/M-u3/audio.mp3'), isTrue);
    expect(await lib.chapterFingerprints('M'), containsPair('M-u2', 'fp-M-2'));
    expect(await lib.chapterFingerprints('M'), containsPair('M-u3', 'fp-M-3'));
  });

  // The library screen runs the policy once at mount (#5535). A test whose finished
  // audio must still be there afterwards mounts with Auto-delete off and switches it
  // back on once the screen has loaded.
  void setAutoDelete(bool on) =>
      runtime.settings = runtime.settings.copyWith(autoDeleteFinished: on);

  // Owner decision 2026-12-06 (#5110): the release gate is a TRULY finished
  // book. A book only removed from "Continue listening" mid-way keeps its ticks.
  testWidgets('selecting a book only hidden from the shelf keeps its chapter ticks',
      (tester) async {
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = const Size(600, 800);
    addTearDown(tester.view.reset);
    await tester.runAsync(() async {
      await download('A');
      await lib.setChapterFinished('A-u1', true);
      await lib.setBookHidden('A', true); // long-press "Remove from Continue listening"
    });
    setAutoDelete(false);
    await tester.pumpWidget(MaterialApp(
      home: LibraryHomeScreen(
        runtime: runtime,
        server: const PairedServer(
            url: 'https://studio.local:8443', token: 't', caFingerprint: 'f'),
        onUnpair: () async {},
      ),
    ));
    for (var i = 0; i < 100; i++) {
      await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 20)));
      await tester.pump();
      if (find.byKey(const Key('book-A')).evaluate().isNotEmpty) break;
    }
    setAutoDelete(true);
    await tester.tap(find.byKey(const Key('book-A')));
    await tester
        .runAsync(() => Future<void>.delayed(const Duration(milliseconds: 300)));
    await tester.pump();

    expect(await tester.runAsync(() => lib.isBookFinished('A')), isFalse);
    expect(await tester.runAsync(() => lib.finishedChapterUuids('A')), {'A-u1'});
    await tester.runAsync(switchAwayToC); // the held book is exempt (#5535)
    await tester.runAsync(() => download('B')); // Auto-delete frees what it finished
    expect(await tester.runAsync(() => fs.exists('/d/books/A/A-u1/audio.mp3')),
        isFalse);
    expect(await tester.runAsync(() => fs.exists('/d/books/A/A-u2/audio.mp3')),
        isTrue);
  });

  test('a backward skip in a book only hidden from the shelf keeps its ticks',
      () async {
    await download('A');
    final subs = wireFinishedTracking(
        runtime.player, lib, ApiClient(const Connection(
          server: PairedServer(url: 'https://s', token: 't', caFingerprint: 'f'),
          caPem: 'pem'), send: demoHttpSend(offline: true)));
    await runtime.activateBook('A', title: 'Book A');
    await runtime.player.playChapter('A-u2');
    await lib.setChapterFinished('A-u1', true);
    await lib.setBookHidden('A', true);

    await runtime.player.playChapter('A-u1'); // backward: replay signal
    await Future.delayed(const Duration(milliseconds: 20));

    expect(await lib.finishedChapterUuids('A'), {'A-u1'});
    for (final s in subs) {
      await s.cancel();
    }
  });

  // Review pass 5/6: a one-chapter book has no backward navigation, so the
  // replay listener never fires; selecting it while loaded must release it.
  // Selecting goes through the library's _onSelect, in both layouts.
  Future<void> waitForTile(WidgetTester tester, String book) async {
    for (var i = 0; i < 100; i++) {
      await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 20)));
      await tester.pump();
      if (find.byKey(Key('book-$book')).evaluate().isNotEmpty) return;
    }
  }

  Future<void> selectFinishedLoadedBook(WidgetTester tester, double width,
      {String loaded = 'D'}) async {
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = Size(width, 800);
    addTearDown(tester.view.reset);
    await tester.runAsync(() async {
      await download('D');
      if (loaded != 'D') await download(loaded);
      await runtime.activateBook(loaded, title: 'Book $loaded'); // loaded, as after finishing
      await lib.markBookFinished('D'); // it plays to the end
    });
    setAutoDelete(false);
    await tester.pumpWidget(MaterialApp(
      home: LibraryHomeScreen(
        runtime: runtime,
        server: const PairedServer(
            url: 'https://studio.local:8443', token: 't', caFingerprint: 'f'),
        onUnpair: () async {},
      ),
    ));
    await waitForTile(tester, 'D');
    setAutoDelete(true);
    await tester.tap(find.byKey(const Key('book-D')));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 300)));
    await tester.pump();
  }

  testWidgets('selecting a finished loaded book in the single-pane library releases it',
      (tester) async {
    await selectFinishedLoadedBook(tester, 600);
    await tester.runAsync(() => download('B'));
    expect(await tester.runAsync(() => fs.exists('/d/books/D/D-u1/audio.mp3')),
        isTrue);
    expect(await tester.runAsync(() => lib.finishedChapterUuids('D')), isEmpty);
  });

  testWidgets('selecting a finished loaded book in the two-pane library releases it',
      (tester) async {
    await selectFinishedLoadedBook(tester, 1000);
    expect(find.byType(PlayerPane), findsOneWidget);
    await tester.runAsync(() => download('B'));
    expect(await tester.runAsync(() => fs.exists('/d/books/D/D-u1/audio.mp3')),
        isTrue);
    expect(await tester.runAsync(() => lib.finishedChapterUuids('D')), isEmpty);
  });

  // Selecting a finished book the player does NOT hold (Android Auto moved on)
  // is just as much a replay.
  testWidgets('selecting a finished book that is not loaded releases it',
      (tester) async {
    await selectFinishedLoadedBook(tester, 600, loaded: 'A');
    await tester.runAsync(() => download('B'));
    expect(await tester.runAsync(() => fs.exists('/d/books/D/D-u1/audio.mp3')),
        isTrue);
    expect(await tester.runAsync(() => lib.finishedChapterUuids('D')), isEmpty);
    expect(await tester.runAsync(() => lib.isBookFinished('D')), isFalse);
  });

  // Fold, Android Auto starts another book, unfold: the remounted pane shows the
  // active book but must not switch the player back to it (owner decision on
  // #5393, option (b)), and must leave it finished and hidden.
  testWidgets('fold, Android Auto plays another book, unfold keeps the car\'s book playing and D finished and hidden',
      (tester) async {
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = const Size(1000, 800);
    addTearDown(tester.view.reset);
    await tester.runAsync(() async {
      await download('D');
      await download('A');
    });
    final ab = ActiveBook()..select('D', title: 'Book D');
    Widget shell() => MaterialApp(
          home: Scaffold(
            body: AdaptiveLibraryShell(
                runtime: runtime, activeBook: ab, libraryPane: const SizedBox()),
          ),
        );
    Future<void> settle() async {
      await tester
          .runAsync(() => Future<void>.delayed(const Duration(milliseconds: 200)));
      await tester.pump();
    }

    await tester.pumpWidget(shell());
    await settle();
    expect(runtime.player.currentBookId, 'D');
    await tester.runAsync(() => lib.markBookFinished('D'));

    tester.view.physicalSize = const Size(600, 800); // fold
    await tester.pump();
    await settle();
    await tester.runAsync(
        () => carPlay(runtime.player, lib, runtime.api)('A', 'A-u1'));
    expect(runtime.player.currentBookId, 'A');

    tester.view.physicalSize = const Size(1000, 800); // unfold
    await tester.pump();
    await settle();
    expect(runtime.player.currentBookId, 'A');
    expect(runtime.player.currentChapterUuid, 'A-u1');
    expect(find.byKey(const Key('chapter-D-u1')), findsOneWidget);

    expect(await tester.runAsync(() => lib.finishedChapterUuids('D')), {'D-u1'});
    expect(await tester.runAsync(() => lib.isBookFinished('D')), isTrue);
    final d = (await tester.runAsync(() => lib.listBooks()))!
        .firstWhere((b) => b.bookId == 'D');
    // Owner decision on #5393 (option b): the remount does not activate D, so
    // markPlayed never runs and `hidden` stays set alongside `finished`.
    expect(d.hidden, isTrue);
    expect(d.finished, isTrue);
  });

  Widget shellFor(ActiveBook ab) => MaterialApp(
        home: Scaffold(
          body: AdaptiveLibraryShell(
              runtime: runtime, activeBook: ab, libraryPane: const SizedBox()),
        ),
      );
  Future<void> settleShell(WidgetTester tester) async {
    await tester
        .runAsync(() => Future<void>.delayed(const Duration(milliseconds: 200)));
    await tester.pump();
  }

  // (T2) A selection made in two-pane still activates its book.
  testWidgets('a selection in two-pane activates its book', (tester) async {
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = const Size(1000, 800);
    addTearDown(tester.view.reset);
    await tester.runAsync(() async {
      await download('D');
      await download('A');
      await download('B');
    });
    final ab = ActiveBook();
    await tester.pumpWidget(shellFor(ab));
    await settleShell(tester);
    ab.select('D', title: 'Book D');
    await tester.pump();
    await settleShell(tester);
    expect(runtime.player.currentBookId, 'D');
    await tester.runAsync(
        () => carPlay(runtime.player, lib, runtime.api)('A', 'A-u1'));
    expect(runtime.player.currentBookId, 'A');
    ab.select('B', title: 'Book B');
    await tester.pump();
    await settleShell(tester);
    expect(runtime.player.currentBookId, 'B');
  });

  // (T3) A selection made single-pane, then an unfold: no activation.
  testWidgets('a selection made single-pane, then an unfold, leaves the car\'s book playing',
      (tester) async {
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = const Size(600, 800);
    addTearDown(tester.view.reset);
    await tester.runAsync(() async {
      await download('D');
      await download('A');
    });
    final ab = ActiveBook();
    await tester.pumpWidget(shellFor(ab));
    await settleShell(tester);
    ab.select('D', title: 'Book D');
    await tester.runAsync(() => runtime.activateBook('D', title: 'Book D'));
    await tester.runAsync(
        () => carPlay(runtime.player, lib, runtime.api)('A', 'A-u1'));
    tester.view.physicalSize = const Size(1000, 800); // unfold
    await tester.pump();
    await settleShell(tester);
    expect(runtime.player.currentBookId, 'A');
    expect(find.byKey(const Key('chapter-D-u1')), findsOneWidget);
  });

  // (T4) After a crossing, a new selection activates, including a return to
  // the crossed book.
  testWidgets('after a crossing, a new selection activates, including a return to the crossed book',
      (tester) async {
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = const Size(1000, 800);
    addTearDown(tester.view.reset);
    await tester.runAsync(() async {
      await download('D');
      await download('A');
      await download('B');
    });
    final ab = ActiveBook()..select('D', title: 'Book D');
    await tester.pumpWidget(shellFor(ab));
    await settleShell(tester);
    expect(runtime.player.currentBookId, 'D');
    tester.view.physicalSize = const Size(600, 800); // fold
    await tester.pump();
    await settleShell(tester);
    await tester.runAsync(
        () => carPlay(runtime.player, lib, runtime.api)('A', 'A-u1'));
    tester.view.physicalSize = const Size(1000, 800); // unfold
    await tester.pump();
    await settleShell(tester);
    expect(runtime.player.currentBookId, 'A');
    ab.select('B', title: 'Book B');
    await tester.pump();
    await settleShell(tester);
    expect(runtime.player.currentBookId, 'B');
    ab.select('D', title: 'Book D');
    await tester.pump();
    await settleShell(tester);
    expect(runtime.player.currentBookId, 'D');
  });

  // The pane keeps the ticks it read at mount; a release in place must refresh them.
  testWidgets('a release in place clears the open pane\'s chapter ticks',
      (tester) async {
    await tester.runAsync(() async {
      await download('A');
      await lib.markBookFinished('A');
    });
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: PlayerPane(runtime: runtime, bookId: 'A', title: 'Book A'),
      ),
    ));
    await tester.runAsync(() => Future.delayed(const Duration(milliseconds: 200)));
    await tester.pump();
    // A-u1 is the open chapter (volume icon); A-u2 carries the tick.
    expect(find.byIcon(Icons.check_circle), findsOneWidget);

    await tester.runAsync(() async {
      await releaseBookIfFinished(lib, runtime.api, 'A');
      await Future.delayed(const Duration(milliseconds: 50));
    });
    await tester.pump();
    expect(find.byIcon(Icons.check_circle), findsNothing);
  });

  // The offline-finished book whose pull wrote books.finished=false: releasing
  // it must still see it as finished, or its audio is freed by the next download.
  test('a book finished offline then overwritten by a pull keeps its audio once re-selected',
      () async {
    await download('A');
    await lib.markBookFinished('A');
    await lib.setBookSyncState('A', finished: false, hidden: false);

    await releaseBookIfFinished(lib, runtime.api, 'A'); // selection
    await runtime.activateBook('A', title: 'Book A');
    await download('B');

    expect(await hasAudio('A'), isTrue);
    expect(await lib.finishedChapterUuids('A'), isEmpty);
  });

  // A pane that mounts with no user action must not un-finish a book: crossing
  // the 840 dp breakpoint (rotate, unfold) remounts one for the active book.
  testWidgets('crossing the two-pane breakpoint with no selection keeps a finished book finished',
      (tester) async {
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = const Size(1000, 800);
    addTearDown(tester.view.reset);
    await tester.runAsync(() => download('D'));
    final ab = ActiveBook()..select('D', title: 'Book D');
    Widget shell() => MaterialApp(
          home: Scaffold(
            body: AdaptiveLibraryShell(
                runtime: runtime, activeBook: ab, libraryPane: const SizedBox()),
          ),
        );
    Future<void> settle() async {
      await tester
          .runAsync(() => Future<void>.delayed(const Duration(milliseconds: 200)));
      await tester.pump();
    }

    await tester.pumpWidget(shell());
    await settle();
    expect(runtime.player.currentBookId, 'D');
    await tester.runAsync(() => lib.markBookFinished('D')); // plays to the end

    tester.view.physicalSize = const Size(600, 800); // rotate/fold: single-pane
    await tester.pump();
    await settle();
    expect(find.byType(PlayerPane), findsNothing);
    tester.view.physicalSize = const Size(1000, 800); // rotate/unfold back
    await tester.pump();
    await settle();
    expect(find.byType(PlayerPane), findsOneWidget);

    expect(await tester.runAsync(() => lib.finishedChapterUuids('D')), {'D-u1'});
    final d = (await tester.runAsync(() => lib.listBooks()))!
        .firstWhere((b) => b.bookId == 'D');
    expect(d.hidden, isTrue);
    expect(await tester.runAsync(() => fs.exists('/d/books/D/D-u1/audio.mp3')),
        isTrue);
    await tester.runAsync(switchAwayToC); // the held book is exempt (#5535)
    await tester.runAsync(() => download('B'));
    expect(await tester.runAsync(() => fs.exists('/d/books/D/D-u1/audio.mp3')),
        isFalse, reason: 'still finished, so Auto-delete still frees it');
  });

  // A pane that is already open runs no new _prepare, and a one-chapter book
  // emits no backward replay signal: the chapter list tap must release it.
  testWidgets(
      'a finished one-chapter book tapped from the chapter list of an open pane keeps its audio',
      (tester) async {
    await tester.runAsync(() => download('D'));
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: PlayerPane(runtime: runtime, bookId: 'D', title: 'Book D'),
      ),
    ));
    await tester.runAsync(() => Future.delayed(const Duration(milliseconds: 200)));
    await tester.pump();
    await tester.runAsync(() => lib.markBookFinished('D')); // it plays to the end

    await tester.tap(find.text('ch1'));
    await tester.runAsync(() => Future.delayed(const Duration(milliseconds: 200)));

    await tester.runAsync(() => download('B'));
    expect(await tester.runAsync(() => fs.exists('/d/books/D/D-u1/audio.mp3')),
        isTrue);
    expect(await tester.runAsync(() => lib.finishedChapterUuids('D')), isEmpty);
  });

  test('a finished one-chapter book started from Android Auto keeps its audio',
      () async {
    await download('D');
    await lib.markBookFinished('D');

    final api = ApiClient(
        const Connection(
            server:
                PairedServer(url: 'https://s', token: 't', caFingerprint: 'f'),
            caPem: 'pem'),
        send: demoHttpSend(offline: true));
    await carPlay(runtime.player, lib, api)('D', 'D-u1'); // car `play`

    await download('B');
    expect(await fs.exists('/d/books/D/D-u1/audio.mp3'), isTrue);
    expect(await lib.finishedChapterUuids('D'), isEmpty);
  });

  // The pane's book is not the one the player holds (Android Auto moved on):
  // tapping its chapter activates and plays the book (#5393), a user replay, so
  // it un-finishes the book and Auto-delete keeps the audio being played.
  testWidgets('a chapter tap in a pane whose book is not loaded releases it and keeps its audio',
      (tester) async {
    await tester.runAsync(() async {
      await download('D');
      await download('A');
    });
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: PlayerPane(runtime: runtime, bookId: 'D', title: 'Book D'),
      ),
    ));
    await tester.runAsync(() => Future.delayed(const Duration(milliseconds: 200)));
    await tester.pump();
    await tester.runAsync(() async {
      await lib.markBookFinished('D');
      await runtime.player.openBook('A', bookTitle: 'Book A');
    });

    await tester.tap(find.text('ch1'));
    await tester.runAsync(() => Future.delayed(const Duration(milliseconds: 200)));

    expect(runtime.player.currentBookId, 'D');
    expect(await tester.runAsync(() => lib.isBookFinished('D')), isFalse);
    expect(await tester.runAsync(() => lib.finishedChapterUuids('D')), isEmpty);
    final d = (await tester.runAsync(() => lib.listBooks()))!
        .firstWhere((b) => b.bookId == 'D');
    expect(d.hidden, isFalse);

    await tester.runAsync(() => download('B'));
    expect(await tester.runAsync(() => fs.exists('/d/books/D/D-u1/audio.mp3')),
        isTrue,
        reason: 'the chapter being played is not freed by Auto-delete');
  });

  // A play press on the held, finished book is a replay as well (#5110).
  testWidgets('play on a held finished book releases it and keeps its audio',
      (tester) async {
    await tester.runAsync(() => download('D'));
    final subs = wireFinishedTracking(runtime.player, lib, runtime.api);
    addTearDown(() async {
      for (final s in subs) {
        await s.cancel();
      }
    });
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: PlayerPane(runtime: runtime, bookId: 'D', title: 'Book D'),
      ),
    ));
    await tester.runAsync(() => Future.delayed(const Duration(milliseconds: 200)));
    await tester.pump();
    await tester.runAsync(() async {
      await runtime.player.openBook('D', bookTitle: 'Book D');
      await lib.markBookFinished('D');
    });
    engine.setDuration(const Duration(seconds: 60)); // the window needs a length

    await tester.tap(find.byKey(const Key('player-playpause')));
    await tester.runAsync(() => Future.delayed(const Duration(milliseconds: 200)));

    expect(await tester.runAsync(() => lib.isBookFinished('D')), isFalse);
    await tester.runAsync(() => download('B'));
    expect(await tester.runAsync(() => fs.exists('/d/books/D/D-u1/audio.mp3')),
        isTrue);
  });

  // PR #5430 review: a play press follows the controller's finish-window rule
  // (#5110) like a seek does. Finishes D through the real wiring.
  group('a play press in the pane of a finished one-chapter book', () {
    late List<StreamSubscription<String>> subs;

    Future<void> settle(WidgetTester tester) async {
      await tester
          .runAsync(() => Future<void>.delayed(const Duration(milliseconds: 100)));
      await tester.pump();
    }

    Future<void> tapPlayPause(WidgetTester tester) async {
      await tester.tap(find.byKey(const Key('player-playpause')));
      await settle(tester);
    }

    Future<void> moveTo(WidgetTester tester, int seconds) async {
      engine.emitPosition(Duration(seconds: seconds));
      await settle(tester);
    }

    // Mounts D, plays it and lets it finish at 55 s of 60 s.
    Future<void> playUntilFinished(WidgetTester tester) async {
      await tester.runAsync(() => download('D'));
      subs = wireFinishedTracking(runtime.player, lib, runtime.api);
      addTearDown(() async {
        for (final s in subs) {
          await s.cancel();
        }
      });
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: PlayerPane(runtime: runtime, bookId: 'D', title: 'Book D'),
        ),
      ));
      await settle(tester);
      engine.setDuration(const Duration(seconds: 60));
      await tapPlayPause(tester);
      await moveTo(tester, 55);
      expect(await tester.runAsync(() => lib.isBookFinished('D')), isTrue,
          reason: 'sanity: finished through the real wiring');
    }

    testWidgets('pause then play inside the finish window keeps it finished to the end',
        (tester) async {
      await playUntilFinished(tester);
      await tapPlayPause(tester); // pause at 55 s
      expect(runtime.player.playing, isFalse);
      await tapPlayPause(tester); // resume in the window: not a replay
      expect(runtime.player.playing, isTrue);
      await moveTo(tester, 57);
      await moveTo(tester, 60);

      expect(await tester.runAsync(() => lib.isBookFinished('D')), isTrue);
      expect(await tester.runAsync(() => lib.finishedChapterUuids('D')), {'D-u1'});
      final d = (await tester.runAsync(() => lib.listBooks()))!
          .firstWhere((b) => b.bookId == 'D');
      expect(d.hidden, isTrue);
    });

    testWidgets('play from before the window releases it and it finishes again at the end',
        (tester) async {
      await playUntilFinished(tester);
      await tapPlayPause(tester); // pause
      engine.emitPosition(const Duration(seconds: 10)); // scrubbed back
      await tapPlayPause(tester); // replay from 10 s
      expect(await tester.runAsync(() => lib.isBookFinished('D')), isFalse);
      expect(await tester.runAsync(() => lib.finishedChapterUuids('D')), isEmpty);

      await moveTo(tester, 55); // the near-end guards were reset by the release
      expect(await tester.runAsync(() => lib.isBookFinished('D')), isTrue);
      expect(await tester.runAsync(() => lib.finishedChapterUuids('D')), {'D-u1'});
    });
  });

  // #5393: after a remount shows D while Android Auto plays A, a tap on D's tile
  // or chapter is the user's own action and must switch the player to D.
  group('#5393 tap on the shown book', () {
    Future<void> pumpLibrary(WidgetTester tester, Size size) async {
      tester.view.devicePixelRatio = 1.0;
      tester.view.physicalSize = size;
      addTearDown(tester.view.reset);
      await tester.runAsync(() async {
        await download('D');
        await download('A');
      });
      await tester.pumpWidget(MaterialApp(
        home: LibraryHomeScreen(
          runtime: runtime,
          server: const PairedServer(
              url: 'https://studio.local:8443', token: 't', caFingerprint: 'f'),
          onUnpair: () async {},
        ),
      ));
      await waitForTile(tester, 'D');
    }

    Future<void> settle(WidgetTester tester) async {
      await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 300)));
      await tester.pump();
    }

    Future<void> tapD(WidgetTester tester) async {
      await tester.tap(find.byKey(const Key('book-D')));
      await settle(tester);
    }

    Future<void> car(WidgetTester tester) async {
      await tester.runAsync(
          () => carPlay(runtime.player, lib, runtime.api)('A', 'A-u1'));
      expect(runtime.player.currentBookId, 'A');
    }

    testWidgets('#5393 tap R1: tile re-tap after an unfold activates the shown book',
        (tester) async {
      await pumpLibrary(tester, const Size(1000, 800));
      await tapD(tester);
      expect(runtime.player.currentBookId, 'D');
      tester.view.physicalSize = const Size(600, 800); // fold
      await tester.pump();
      await settle(tester);
      await car(tester);
      tester.view.physicalSize = const Size(1000, 800); // unfold
      await tester.pump();
      await settle(tester);
      expect(runtime.player.currentBookId, 'A');
      await tapD(tester);
      expect(runtime.player.currentBookId, 'D');
      expect(find.byKey(const Key('chapter-D-u1')), findsOneWidget);
    });

    testWidgets('#5393 tap R2: tile re-tap with no fold activates the shown book',
        (tester) async {
      await pumpLibrary(tester, const Size(1000, 800));
      await tapD(tester);
      expect(runtime.player.currentBookId, 'D');
      await car(tester);
      await tapD(tester);
      expect(runtime.player.currentBookId, 'D');
    });

    testWidgets('#5393 tap R3: tile re-tap of the book already playing is a no-op',
        (tester) async {
      await pumpLibrary(tester, const Size(1000, 800));
      await tapD(tester);
      expect(runtime.player.currentBookId, 'D');
      final chapter = runtime.player.currentChapterUuid;
      await tapD(tester);
      expect(runtime.player.currentBookId, 'D');
      expect(runtime.player.currentChapterUuid, chapter);
    });

    testWidgets('#5393 tap C1: chapter tap after an unfold activates the shown book and plays it',
        (tester) async {
      tester.view.devicePixelRatio = 1.0;
      tester.view.physicalSize = const Size(1000, 800);
      addTearDown(tester.view.reset);
      await tester.runAsync(() async {
        await download('D');
        await download('A');
      });
      final ab = ActiveBook()..select('D', title: 'Book D');
      await tester.pumpWidget(shellFor(ab));
      await settleShell(tester);
      expect(runtime.player.currentBookId, 'D');
      tester.view.physicalSize = const Size(600, 800); // fold
      await tester.pump();
      await settleShell(tester);
      await car(tester);
      tester.view.physicalSize = const Size(1000, 800); // unfold
      await tester.pump();
      await settleShell(tester);
      expect(runtime.player.currentBookId, 'A');
      await tester.tap(find.byKey(const Key('chapter-D-u1')));
      await settleShell(tester);
      expect(runtime.player.currentBookId, 'D');
      expect(runtime.player.currentChapterUuid, 'D-u1');
    });

    // Owner decision 2026-12-07 (#5393): in a pane showing a book the player
    // does not hold, play, seek and skip first activate the shown book.
    // [peaks] are saved for D-u1 and D-u3 before the pane mounts, so it draws the
    // waveform on either.
    Future<void> crossedPane(WidgetTester tester,
        {int? resumeMs, List<double>? peaks}) async {
      tester.view.devicePixelRatio = 1.0;
      tester.view.physicalSize = const Size(1000, 800);
      addTearDown(tester.view.reset);
      await tester.runAsync(() async {
        await download('D');
        await download('A');
        if (peaks != null) {
          await lib.savePeaks('D-u1', peaks);
          await lib.savePeaks('D-u3', peaks);
        }
      });
      final ab = ActiveBook()..select('D', title: 'Book D');
      await tester.pumpWidget(shellFor(ab));
      await settleShell(tester);
      tester.view.physicalSize = const Size(600, 800); // fold
      await tester.pump();
      await settleShell(tester);
      await car(tester);
      engine.setDuration(const Duration(seconds: 60));
      // The shown book D is twice as long as the car's A, so a seek on A's
      // timeline lands somewhere else than one re-mapped onto D's.
      engine.durationFor =
          (path) => path.contains('/books/D/') ? const Duration(seconds: 120) : null;
      if (resumeMs != null) {
        await tester.runAsync(() =>
            lib.savePlayback('D', 'D-u1', resumeMs, '2026-12-08T10:00:00Z'));
      }
      tester.view.physicalSize = const Size(1000, 800); // unfold
      await tester.pump();
      await settleShell(tester);
      expect(runtime.player.currentBookId, 'A');
      expect(find.byKey(const Key('chapter-D-u1')), findsOneWidget);
    }

    testWidgets('#5393 transport T1: play in the crossed pane plays the shown book',
        (tester) async {
      await crossedPane(tester);
      await tester.tap(find.byKey(const Key('player-playpause')));
      await settleShell(tester);
      expect(runtime.player.currentBookId, 'D');
      expect(runtime.player.playing, isTrue);
    });

    testWidgets(
        '#5393 transport T5: the button shows the shown book, not the car\'s playing book',
        (tester) async {
      await crossedPane(tester);
      expect(runtime.player.currentBookId, 'A');
      expect(runtime.player.playing, isTrue);
      expect(find.byIcon(Icons.play_circle), findsOneWidget);
      expect(find.byIcon(Icons.pause_circle), findsNothing);
      await tester.tap(find.byKey(const Key('player-playpause')));
      await settleShell(tester);
      expect(runtime.player.currentBookId, 'D');
      expect(runtime.player.playing, isTrue);
      // The player now holds the shown book: the icon follows it to pause.
      expect(find.byIcon(Icons.pause_circle), findsOneWidget);
      expect(find.byIcon(Icons.play_circle), findsNothing);
    });

    testWidgets('#5393 transport T2: a slider seek in the crossed pane seeks the shown book',
        (tester) async {
      await crossedPane(tester);
      await tester.tap(find.byKey(const Key('player-progress')));
      await settleShell(tester);
      expect(runtime.player.currentBookId, 'D');
      // The slider is drawn on D's 120 s (the shown book's, not A's 60 s); its
      // middle is 60 s (not 30 s, and not left at 0).
      expect(runtime.player.duration, const Duration(seconds: 120));
      expect(engine.position.inMilliseconds, closeTo(60000, 1000));
    });

    // Owner ruling 2026-12-08 (#5393): on a crossed pane the slider, position
    // and duration are the shown book's saved point, never the car's book's.
    testWidgets(
        '#5393 transport T6: the crossed pane draws the shown book\'s resume point, and a small scrub leaves a finished book near it and finished',
        (tester) async {
      final subs = wireFinishedTracking(runtime.player, lib, runtime.api);
      addTearDown(() async {
        for (final s in subs) {
          await s.cancel();
        }
      });
      await crossedPane(tester, resumeMs: 100000); // D at 100 s of 120 s
      await tester.runAsync(() => lib.markBookFinished('D'));
      expect(runtime.player.currentBookId, 'A'); // the car's A, at 6 s of 60 s
      engine.emitPosition(const Duration(seconds: 6));
      await tester.pump();
      expect(tester.widget<Text>(find.byKey(const Key('player-position'))).data,
          '01:40');
      final slider =
          tester.widget<Slider>(find.byKey(const Key('player-progress')));
      expect(slider.value, 100000);
      expect(slider.max, 120000);
      // Drag the thumb 20 px right from where it is drawn.
      final rect = tester.getRect(find.byKey(const Key('player-progress')));
      final thumbX =
          rect.left + 24 + (rect.width - 48) * (slider.value / slider.max);
      await tester.dragFrom(Offset(thumbX, rect.center.dy), const Offset(20, 0));
      await settleShell(tester);
      expect(runtime.player.currentBookId, 'D');
      expect(engine.position.inMilliseconds, inInclusiveRange(95000, 112000));
      expect(await tester.runAsync(() => lib.isBookFinished('D')), isTrue);
    });

    // Review pass 4 (#5393): a scrub acts on the chapter the pane drew. D has
    // three chapters, finished, with its local point at D-u1 @30 s; the car's A
    // is paused. A pull that moves D's point under the pane must neither move D
    // to a chapter the pane never showed nor un-finish it.
    group('#5393 crossed-pane scrub when the saved point of the shown book changes', () {
      Future<void> crossedFinishedD(WidgetTester tester,
          {List<double>? peaks}) async {
        manifest.details['D'] = _detail('D', chapters: 3, durationSec: 120);
        final subs = wireFinishedTracking(runtime.player, lib, runtime.api);
        addTearDown(() async {
          for (final s in subs) {
            await s.cancel();
          }
        });
        // D-u1 @30 s of 120 s
        await crossedPane(tester, resumeMs: 30000, peaks: peaks);
        await tester.runAsync(() => lib.markBookFinished('D'));
        await tester.runAsync(() => runtime.player.pause()); // the car's A
        expect(runtime.player.currentBookId, 'A');
        engine.emitPosition(const Duration(seconds: 6));
        await tester.pump();
      }

      // The server's newer point for D, as a pull would store it.
      void serverPoint(String uuid, int id, double sec) =>
          progressApi.remote['D'] = RemoteProgress(
              chapterUuid: uuid,
              chapterId: id,
              currentSec: sec,
              updatedAt: '2026-12-08T11:00:00Z');

      Future<void> dragThumb(WidgetTester tester) async {
        final slider =
            tester.widget<Slider>(find.byKey(const Key('player-progress')));
        final rect = tester.getRect(find.byKey(const Key('player-progress')));
        final thumbX =
            rect.left + 24 + (rect.width - 48) * (slider.value / slider.max);
        await tester.dragFrom(
            Offset(thumbX, rect.center.dy), const Offset(20, 0));
        await settleShell(tester);
      }

      testWidgets('S0: with no pull a small drag lands near the drawn point on the drawn chapter',
          (tester) async {
        await crossedFinishedD(tester);
        expect(tester.widget<Text>(find.byKey(const Key('player-position'))).data,
            '00:30');
        await dragThumb(tester);
        expect(runtime.player.currentBookId, 'D');
        expect(runtime.player.currentChapterUuid, 'D-u1');
        // 34 s of D-u1 is before the finish window, so the seek releases D (the
        // seek rule); S1 and S2 are the ones where D must stay finished.
        expect(engine.position.inMilliseconds, inInclusiveRange(25000, 45000));
      });

      testWidgets('S1: the activation pull moved D on, so the drag is dropped and D keeps its real place and stays finished',
          (tester) async {
        await crossedFinishedD(tester);
        serverPoint('D-u3', 3, 115); // pulled by the activation's syncBook
        await dragThumb(tester);
        expect(runtime.player.currentBookId, 'D');
        expect(runtime.player.currentChapterUuid, 'D-u3');
        expect(engine.position.inMilliseconds, closeTo(115000, 1000));
        final saved = await tester.runAsync(() => lib.loadPlayback('D'));
        expect(saved!.chapterUuid, 'D-u3');
        expect(await tester.runAsync(() => lib.isBookFinished('D')), isTrue);
      });

      testWidgets('S2: a pull that writes D while the pane is crossed redraws it, and a drag lands on the real place and keeps D finished',
          (tester) async {
        await crossedFinishedD(tester);
        serverPoint('D-u3', 3, 100); // what syncAll's pull writes
        await tester.runAsync(() => runtime.resumeSync.syncBook('D'));
        await settleShell(tester);
        expect(runtime.player.currentBookId, 'A'); // nothing activated D
        expect(tester.widget<Text>(find.byKey(const Key('player-position'))).data,
            '01:40');
        expect(
            tester
                .widget<Text>(find.byKey(const Key('player-current-chapter')))
                .data,
            contains('ch3'));
        await dragThumb(tester);
        expect(runtime.player.currentBookId, 'D');
        expect(runtime.player.currentChapterUuid, 'D-u3');
        expect(engine.position.inMilliseconds, inInclusiveRange(95000, 112000));
        expect(await tester.runAsync(() => lib.isBookFinished('D')), isTrue);
      });

      // Finger down on the thumb and moved 20 px; the caller ends the gesture.
      Future<TestGesture> startScrub(WidgetTester tester) async {
        final slider =
            tester.widget<Slider>(find.byKey(const Key('player-progress')));
        final rect = tester.getRect(find.byKey(const Key('player-progress')));
        final thumbX =
            rect.left + 24 + (rect.width - 48) * (slider.value / slider.max);
        final g = await tester.startGesture(Offset(thumbX, rect.center.dy));
        await g.moveBy(const Offset(20, 0));
        return g;
      }

      Future<void> expectRealPlaceAndFinished(WidgetTester tester) async {
        expect(runtime.player.currentBookId, 'D');
        expect(runtime.player.currentChapterUuid, 'D-u3');
        expect(engine.position.inMilliseconds, closeTo(115000, 1000));
        final saved = await tester.runAsync(() => lib.loadPlayback('D'));
        expect(saved!.chapterUuid, 'D-u3');
        expect(await tester.runAsync(() => lib.isBookFinished('D')), isTrue);
      }

      testWidgets('S3: a scrub still in progress when the activation and its pull finish keeps dropping, so D keeps its real place and stays finished',
          (tester) async {
        await crossedFinishedD(tester);
        serverPoint('D-u3', 3, 115);
        final g = await startScrub(tester);
        await settleShell(tester); // finger still down
        expect(runtime.player.currentBookId, 'D');
        await g.moveBy(const Offset(4, 0));
        await tester.pump();
        await g.up();
        await settleShell(tester);
        await expectRealPlaceAndFinished(tester);
      });

      testWidgets('S4: a second scrub update that arrives while the activation is still running waits for it and is dropped',
          (tester) async {
        await crossedFinishedD(tester);
        serverPoint('D-u3', 3, 115);
        final pull = Completer<void>();
        progressApi.gate = pull.future;
        final g = await startScrub(tester);
        await settleShell(tester);
        // The window: the player already holds D, its pull has not answered.
        expect(runtime.player.currentBookId, 'D');
        expect(runtime.player.currentChapterUuid, 'D-u1');
        await g.moveBy(const Offset(4, 0));
        await tester.pump();
        pull.complete();
        await settleShell(tester);
        await g.up();
        await settleShell(tester);
        await expectRealPlaceAndFinished(tester);
      });

      testWidgets('W1: a waveform scrub still in progress when the activation and its pull finish keeps dropping, so D keeps its real place and stays finished',
          (tester) async {
        await crossedFinishedD(tester, peaks: const [0.2, 0.8, 0.5]);
        expect(find.byType(WaveformBar), findsOneWidget);
        expect(find.byKey(const Key('player-progress')), findsNothing);
        // The pane has drawn D-u3 before, so it holds that chapter's peaks and the
        // bar (with the drag on it) survives the change. Without them it draws the
        // Slider for a moment, which ends the drag by itself.
        for (final (uuid, ms) in [('D-u3', 100000), ('D-u1', 30000)]) {
          await tester.runAsync(() =>
              lib.savePlayback('D', uuid, ms, '2026-12-08T10:00:00Z'));
          await settleShell(tester);
        }
        expect(tester.widget<Text>(find.byKey(const Key('player-position'))).data,
            '00:30');
        serverPoint('D-u3', 3, 115);
        final g = await tester
            .startGesture(tester.getCenter(find.byType(WaveformBar)));
        await tester.pump(kPressTimeout); // the tap-down seeks, and activates D
        await g.moveBy(const Offset(20, 0));
        await settleShell(tester); // finger still down
        expect(runtime.player.currentBookId, 'D');
        await g.moveBy(const Offset(4, 0));
        await tester.pump();
        await g.up();
        await settleShell(tester);
        await expectRealPlaceAndFinished(tester);
      });

      // Owner decision 2026-12-11 (#5468): the per-gesture rule holds on an
      // uncrossed pane too.
      testWidgets('S5: an auto-advance during a drag on an uncrossed pane drops the rest of that drag',
          (tester) async {
        await crossedFinishedD(tester);
        await tester
            .runAsync(() => runtime.activateBook('D', title: 'Book D'));
        engine.emitPosition(const Duration(seconds: 30));
        await settleShell(tester);
        expect(runtime.player.currentBookId, 'D');
        expect(runtime.player.currentChapterUuid, 'D-u1');
        final g = await startScrub(tester);
        await settleShell(tester);
        engine.complete(); // chapter 1 ends with the finger still down
        await settleShell(tester);
        expect(runtime.player.currentChapterUuid, 'D-u2');
        final landed = engine.position;
        await g.moveBy(const Offset(4, 0));
        await tester.pump();
        await g.up();
        await settleShell(tester);
        expect(runtime.player.currentChapterUuid, 'D-u2');
        expect(engine.position, landed);
      });
    });

    testWidgets('#5393 transport T3: a skip in the crossed pane skips the shown book',
        (tester) async {
      await crossedPane(tester);
      await tester.tap(find.byIcon(Icons.forward_30));
      await settleShell(tester);
      expect(runtime.player.currentBookId, 'D');
      // D loads at 0 and the skip moves it 30 s on.
      expect(engine.position, const Duration(seconds: 30));
    });

    testWidgets('#5393 transport T4: play on a finished shown book releases it before it plays',
        (tester) async {
      final subs = wireFinishedTracking(runtime.player, lib, runtime.api);
      addTearDown(() async {
        for (final s in subs) {
          await s.cancel();
        }
      });
      await crossedPane(tester);
      await tester.runAsync(() => lib.markBookFinished('D'));
      await tester.tap(find.byKey(const Key('player-playpause')));
      await settleShell(tester);
      expect(runtime.player.currentBookId, 'D');
      expect(await tester.runAsync(() => lib.isBookFinished('D')), isFalse);
    });
  });

  // Owner decision 2026-12-06 (#5393): a pane mounted by a layout change shows
  // its book without activating it.
  group('a pane mounted without activation (#5393)', () {
    Future<void> pumpPane(WidgetTester tester, {bool? activateOnMount}) async {
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: activateOnMount == null
              ? PlayerPane(runtime: runtime, bookId: 'D', title: 'Book D')
              : PlayerPane(
                  runtime: runtime,
                  bookId: 'D',
                  title: 'Book D',
                  activateOnMount: activateOnMount),
        ),
      ));
      await tester
          .runAsync(() => Future.delayed(const Duration(milliseconds: 200)));
      await tester.pump();
    }

    Future<void> androidAutoPlaysA(WidgetTester tester) async {
      await tester.runAsync(() async {
        await download('D');
        await download('A');
        await runtime.activateBook('A', title: 'Book A');
        await runtime.player.playChapter('A-u1');
        await lib.markBookFinished('D');
      });
    }

    testWidgets('shows its book, leaves the player and the flags alone',
        (tester) async {
      await androidAutoPlaysA(tester);
      await pumpPane(tester, activateOnMount: false);

      expect(runtime.player.currentBookId, 'A');
      expect(runtime.player.currentChapterUuid, 'A-u1');
      expect(find.byKey(const Key('chapter-D-u1')), findsOneWidget);
      expect(find.byKey(const Key('player-error')), findsNothing);
      final d = await tester.runAsync(() async =>
          (await lib.listBooks()).firstWhere((b) => b.bookId == 'D'));
      expect(d!.hidden, isTrue);
      expect(d.finished, isTrue);
      expect(await tester.runAsync(() => lib.isBookFinished('D')), isTrue);
      expect(await tester.runAsync(() => lib.finishedChapterUuids('D')),
          {'D-u1'});
    });

    testWidgets('the default still activates its book', (tester) async {
      await androidAutoPlaysA(tester);
      await pumpPane(tester);

      expect(runtime.player.currentBookId, 'D');
    });

    testWidgets('with nothing loaded it shows the book and loads nothing',
        (tester) async {
      await tester.runAsync(() => download('D'));
      expect(runtime.player.currentBookId, isNull);
      await pumpPane(tester, activateOnMount: false);

      expect(runtime.player.currentBookId, isNull);
      expect(find.byKey(const Key('chapter-D-u1')), findsOneWidget);
    });
  });

  // Owner decision 2026-12-06 (#5110): a user seek in a finished book to a point
  // before its finish window is a replay; one inside the window is not.
  group('seeking in a finished one-chapter book', () {
    late List<StreamSubscription<String>> subs;

    Future<void> settleDb() =>
        Future<void>.delayed(const Duration(milliseconds: 100));

    // Plays D (60 s) to its last 5 s, which finishes it through the real wiring.
    Future<void> playToTheEnd() async {
      engine.emitPosition(const Duration(seconds: 55));
      await settleDb();
    }

    setUp(() async {
      await download('D');
      subs = wireFinishedTracking(runtime.player, lib, runtime.api);
      await runtime.activateBook('D', title: 'Book D');
      engine.setDuration(const Duration(seconds: 60));
      await runtime.player.play();
      await playToTheEnd();
      expect(await lib.isBookFinished('D'), isTrue, reason: 'sanity: finished');
      expect(await lib.finishedChapterUuids('D'), {'D-u1'});
    });

    tearDown(() async {
      for (final s in subs) {
        await s.cancel();
      }
    });

    test('a seek to the start releases it, keeps its audio, and it can finish again',
        () async {
      await runtime.player.seekTo(Duration.zero);
      await settleDb();
      expect(await lib.isBookFinished('D'), isFalse);
      expect(await lib.finishedChapterUuids('D'), isEmpty);

      await download('B');
      expect(await fs.exists('/d/books/D/D-u1/audio.mp3'), isTrue);

      await playToTheEnd(); // the near-end guards were reset by the seek
      expect(await lib.isBookFinished('D'), isTrue);
      expect(await lib.finishedChapterUuids('D'), {'D-u1'});
      // bookCompleted fired again: the shelf flag is set, not just the ticks.
      final d = (await lib.listBooks()).firstWhere((b) => b.bookId == 'D');
      expect(d.hidden, isTrue);
      expect(d.finished, isTrue);
    });

    test('the skip-back button to before the window releases it', () async {
      engine.emitPosition(const Duration(seconds: 20)); // scrubbed back by hand
      await runtime.player.skip(forward: false); // 20 s - 15 s = 5 s of 60 s
      await settleDb();
      expect(await lib.isBookFinished('D'), isFalse);
    });

    test('a seek just outside the finish window releases it, just inside keeps it',
        () async {
      await runtime.player.seekTo(const Duration(seconds: 35)); // 25 s left
      await settleDb();
      expect(await lib.isBookFinished('D'), isTrue);
      await runtime.player.seekTo(const Duration(seconds: 34)); // 26 s left
      await settleDb();
      expect(await lib.isBookFinished('D'), isFalse);
    });

    // Only the LAST chapter has a finish window: every point of an earlier
    // chapter is before it, however close to that chapter's end.
    test('a seek near the end of a non-last chapter releases a finished book',
        () async {
      await download('A'); // two chapters
      await lib.markBookFinished('A');
      await runtime.activateBook('A', title: 'Book A'); // on A-u1, not the last
      engine.setDuration(const Duration(seconds: 60));
      expect(await lib.isBookFinished('A'), isTrue, reason: 'sanity');

      await runtime.player.seekTo(const Duration(seconds: 45)); // 15 s left
      await settleDb();

      expect(await lib.isBookFinished('A'), isFalse);
    });

    test('a skip-back within the finish window keeps it finished', () async {
      await runtime.player.skip(forward: false); // 55 s - 15 s = 40 s of 60 s
      await settleDb();
      expect(await lib.isBookFinished('D'), isTrue);
      expect(await lib.finishedChapterUuids('D'), {'D-u1'});
    });
  });

  // PR #5430 review (owner ruling 2026-12-08): a lock-screen, headset or car
  // `play` goes through CompanionAudioHandler.play() and follows the same
  // finish-window rule as the pane's play press (#5110).
  group('an external play press (lock screen, headset, car) on a finished book', () {
    late List<StreamSubscription<String>> subs;
    late CompanionAudioHandler handler;

    Future<void> settleDb() =>
        Future<void>.delayed(const Duration(milliseconds: 100));

    setUp(() async {
      await download('D');
      subs = wireFinishedTracking(runtime.player, lib, runtime.api);
      handler = CompanionAudioHandler()..attach(runtime.player);
      await runtime.activateBook('D', title: 'Book D');
      engine.setDuration(const Duration(seconds: 60));
      await runtime.player.play();
      engine.emitPosition(const Duration(seconds: 55)); // plays to the end
      await settleDb();
      expect(await lib.isBookFinished('D'), isTrue, reason: 'sanity: finished');
      await runtime.player.pause();
    });

    tearDown(() async {
      handler.detach();
      for (final s in subs) {
        await s.cancel();
      }
    });

    test('play from before the finish window releases it and keeps its audio',
        () async {
      engine.emitPosition(const Duration(seconds: 10)); // paused mid-book
      await handler.play();
      await settleDb();

      expect(await lib.isBookFinished('D'), isFalse);
      await download('B');
      expect(await fs.exists('/d/books/D/D-u1/audio.mp3'), isTrue);
    });

    test('play inside the finish window leaves it finished', () async {
      await handler.play();
      await settleDb();

      expect(await lib.isBookFinished('D'), isTrue);
      expect(await lib.finishedChapterUuids('D'), {'D-u1'});
    });
  });

  // PR #5430 review: an internal load plays without the replay rule, so a
  // finished book's auto-advance is not a replay (_loadIndex keeps it out of
  // the signal for the same reason).
  group('an auto-advance in a finished book', () {
    late List<StreamSubscription<String>> subs;

    tearDown(() async {
      for (final s in subs) {
        await s.cancel();
      }
    });

    test('stays finished and keeps its ticks', () async {
      await download('A');
      subs = wireFinishedTracking(runtime.player, lib, runtime.api);
      await runtime.activateBook('A', title: 'Book A');
      engine.setDuration(const Duration(seconds: 60));
      // Through the engine: a PlayerController.play() at 0 s is itself a
      // replay press and would wipe the ticks markBookFinished writes next.
      await engine.play();
      // The index sync marks A finished (finished on another device).
      await lib.markBookFinished('A');
      expect(await lib.finishedChapterUuids('A'), {'A-u1', 'A-u2'});

      engine.complete(); // chapter 1 ends; the controller advances to chapter 2
      await Future<void>.delayed(const Duration(milliseconds: 200));

      expect(runtime.player.currentChapterUuid, 'A-u2');
      expect(await lib.isBookFinished('A'), isTrue);
      expect(await lib.finishedChapterUuids('A'), {'A-u1', 'A-u2'});
    });
  });
}
