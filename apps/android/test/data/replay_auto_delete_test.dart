import 'package:drift/native.dart';
import 'package:flutter_test/flutter_test.dart';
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
import 'package:castwright/src/demo/demo_audio_engine.dart';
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

SyncManifestBookDetail _detail(String book) => SyncManifestBookDetail(
      schemaVersion: 1,
      bookId: book,
      updatedAt: 't',
      activeChapterUuids: ['$book-u1', '$book-u2'],
      chapters: [
        for (final n in [1, 2])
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

void main() {
  late InMemoryFileStore fs;
  late DriftLocalLibrary lib;
  late CompanionRuntime runtime;

  setUp(() {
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
      manifestApi: _Manifest({for (final b in ['A', 'B', 'C']) b: _detail(b)}),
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
        audioEngine: DemoAudioEngine(),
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
}
