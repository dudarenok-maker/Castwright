import 'dart:async';

import 'package:drift/native.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:castwright/src/ui/adaptive_library_shell.dart';
import 'package:castwright/src/ui/library_home_screen.dart';
import 'package:castwright/src/ui/library_pane.dart' show ActiveBook;
import 'package:castwright/src/ui/player_pane.dart';
import 'package:castwright/src/data/audio_engine.dart';
import 'package:castwright/src/data/api_client.dart';
import 'package:castwright/src/data/chapter_downloader.dart';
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
// another book. Drives the real download path (SyncController.downloadBook) and
// CompanionRuntime.enforceStorageCap against a real DriftLocalLibrary.

class _NoopProgressApi implements ListenProgressApi {
  @override
  Future<RemoteProgress?> getListenProgress(String bookId) async => null;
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

SyncManifestBookDetail _detail(String book, {int chapters = 2}) =>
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
  bool _playing = false;
  Duration _position = Duration.zero;
  Duration? _duration;

  @override
  Duration get position => _position;
  @override
  Stream<Duration> get positionStream => _pos.stream;
  @override
  Duration? get duration => _duration;
  @override
  Stream<Duration?> get durationStream => const Stream.empty();
  @override
  Stream<void> get completionStream => const Stream.empty();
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
  Future<void> setFilePath(String path) async => _position = Duration.zero;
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
  void emitPosition(Duration p) {
    _position = p;
    _pos.add(p);
  }
}

void main() {
  late _Engine engine;
  late InMemoryFileStore fs;
  late DriftLocalLibrary lib;
  late CompanionRuntime runtime;

  setUp(() {
    engine = _Engine();
    fs = InMemoryFileStore();
    lib = DriftLocalLibrary(LibraryDatabase(NativeDatabase.memory()), fs,
        root: '/d');
    const connection = Connection(
      server: PairedServer(
          url: 'https://studio.local:8443', token: 't', caFingerprint: 'f'),
      caPem: 'pem',
    );
    final api = ApiClient(connection, send: demoHttpSend(offline: true));
    final sync = SyncController(
      manifestApi: _Manifest({
        for (final b in ['A', 'B', 'C']) b: _detail(b),
        'D': _detail('D', chapters: 1),
      }),
      localLibrary: lib,
      chapterDownloader: ChapterDownloader(
        (url, headers) async =>
            RangeResponse(statusCode: 200, body: Stream.value([1, 2, 3])),
        fs,
        delay: (_) async {},
      ),
      urlResolver: (p) => Uri.parse('https://s$p'),
      peaksFetcher: (b, c) async => const [],
    );
    runtime = CompanionRuntime.forDemo(
      api: api,
      library: lib,
      sync: sync,
      player: PlayerController(
        audioEngine: engine,
        playbackStore: lib,
        playlistLoader: (b) async => sync.playlistFor(b),
        clock: () => DateTime.fromMillisecondsSinceEpoch(0),
      ),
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
        progressApi: _NoopProgressApi(),
        playbackStore: lib,
        chapterIdResolver: (b, u) async => null,
      ),
      sleepTimer: SleepTimer(onExpire: () {}),
    );
  });

  tearDown(() async => lib.close());

  // The library screen's _download: downloadBook, then enforceStorageCap.
  Future<void> download(String book) async {
    await runtime.sync.downloadBook(book);
    await runtime.enforceStorageCap(justDownloadedBookId: book);
  }

  Future<bool> hasAudio(String book) async =>
      await fs.exists('/d/books/$book/$book-u1/audio.mp3') &&
      await fs.exists('/d/books/$book/$book-u2/audio.mp3');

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

  // Review pass 4: a book finished offline only has `hidden` set (no pull ever
  // stored books.finished), and opening it runs markPlayed which clears
  // `hidden` BEFORE any backward-navigation replay signal can be gated on it.
  // Opening a finished book must therefore clear its chapter flags itself.
  test('opening a book finished offline (never pulled) keeps its audio on the next download, with no re-download',
      () async {
    await download('A');
    await lib.markBookFinished('A'); // local finish only; no setBookSyncState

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

  // Owner decision 2026-12-06 (#5110): the release gate is a TRULY finished
  // book. A book only removed from "Continue listening" mid-way keeps its ticks.
  test('opening a book only hidden from the shelf keeps its chapter ticks',
      () async {
    await download('A');
    await lib.setChapterFinished('A-u1', true);
    await lib.setBookHidden('A', true); // long-press "Remove from Continue listening"

    await runtime.activateBook('A', title: 'Book A');

    expect(await lib.finishedChapterUuids('A'), {'A-u1'});
    await download('B'); // Auto-delete still frees the chapter it finished
    expect(await fs.exists('/d/books/A/A-u1/audio.mp3'), isFalse);
    expect(await fs.exists('/d/books/A/A-u2/audio.mp3'), isTrue);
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

  Future<void> selectFinishedLoadedBook(WidgetTester tester, double width) async {
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = Size(width, 800);
    addTearDown(tester.view.reset);
    await tester.runAsync(() async {
      await download('D');
      await runtime.activateBook('D', title: 'Book D'); // loaded, as after finishing
      await lib.markBookFinished('D'); // it plays to the end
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
  // tapping its chapter plays nothing, so it must not un-finish the book.
  testWidgets('a chapter tap in a pane whose book is not loaded does not release it',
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

    expect(await tester.runAsync(() => lib.isBookFinished('D')), isTrue);
    expect(await tester.runAsync(() => lib.finishedChapterUuids('D')), {'D-u1'});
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

    test('a skip-back within the finish window keeps it finished', () async {
      await runtime.player.skip(forward: false); // 55 s - 15 s = 40 s of 60 s
      await settleDb();
      expect(await lib.isBookFinished('D'), isTrue);
      expect(await lib.finishedChapterUuids('D'), {'D-u1'});
    });
  });
}
