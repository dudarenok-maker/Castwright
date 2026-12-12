import 'dart:async';

import 'package:drift/native.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:castwright/src/data/api_client.dart';
import 'package:castwright/src/data/audio_engine.dart';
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

// #5535: the storage policy runs at the end of each auto-sync pass. Drives
// autoSyncPass against a real DriftLocalLibrary, SyncController and
// CompanionRuntime.enforceStorageCap.

/// Records each resume read in [log]; the server has no remote point.
class _ProgressApi implements ListenProgressApi {
  _ProgressApi(this.log);
  final List<String> log;
  @override
  Future<RemoteProgress?> getListenProgress(String bookId) async {
    log.add('sync $bookId');
    return null;
  }

  @override
  Future<void> putListenProgress(String bookId,
      {required int chapterId,
      required double currentSec,
      required String listenedAt}) async {}
}

class _Manifest implements ManifestApi {
  @override
  Future<SyncManifestIndex> index({String? since}) async => throw Exception('n/a');
  @override
  Future<SyncManifestBookDetail> bookDetail(String bookId) async =>
      SyncManifestBookDetail(
        schemaVersion: 1,
        bookId: bookId,
        updatedAt: 't',
        activeChapterUuids: ['$bookId-u1'],
        chapters: [
          SyncManifestChapter(
            uuid: '$bookId-u1',
            id: 1,
            title: 'ch1',
            fingerprint: 'fp-$bookId-1',
            urlSuffix: 'audio.mp3',
            audioUrl: '/api/books/$bookId/chapters/1/audio.mp3',
          ),
        ],
      );
}

class _Engine implements AudioEngine {
  @override
  Duration get position => Duration.zero;
  @override
  Stream<Duration> get positionStream => const Stream.empty();
  @override
  Duration? get duration => null;
  @override
  Stream<Duration?> get durationStream => const Stream.empty();
  @override
  Stream<void> get completionStream => const Stream.empty();
  @override
  Stream<Object> get errorStream => const Stream.empty();
  @override
  bool get playing => false;
  @override
  Stream<bool> get playingStream => const Stream.empty();
  @override
  Future<void> play() async {}
  @override
  Future<void> pause() async {}
  @override
  Future<void> seek(Duration p) async {}
  @override
  Future<void> setFilePath(String path) async {}
  @override
  Future<void> setStreamUrl(String url, {Map<String, String>? headers}) async {}
  @override
  Future<void> setSpeed(double s) async {}
  @override
  Future<void> setVolumeBoost(double db) async {}
  @override
  Future<void> dispose() async {}
}

void main() {
  late InMemoryFileStore fs;
  late DriftLocalLibrary lib;
  late CompanionRuntime runtime;
  late List<String> log;

  setUp(() {
    log = [];
    fs = InMemoryFileStore();
    lib = DriftLocalLibrary(LibraryDatabase(NativeDatabase.memory()), fs,
        root: '/d');
    const connection = Connection(
      server: PairedServer(
          url: 'https://studio.local:8443', token: 't', caFingerprint: 'f'),
      caPem: 'pem',
    );
    final sync = SyncController(
      manifestApi: _Manifest(),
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
    final player = PlayerController(
      audioEngine: _Engine(),
      playbackStore: lib,
      playlistLoader: (b) async => sync.playlistFor(b),
      clock: () => DateTime.fromMillisecondsSinceEpoch(0),
    );
    runtime = CompanionRuntime.forDemo(
      api: ApiClient(connection, send: demoHttpSend(offline: true)),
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
      settings: AppSettings.defaults.copyWith(autoDeleteFinished: true),
      resumeSync: ResumeSyncService(
        progressApi: _ProgressApi(log),
        playbackStore: lib,
        chapterIdResolver: (b, u) async => null,
        onPulled: player.applyPulledResume,
      ),
      sleepTimer: SleepTimer(onExpire: () {}),
    );
  });

  tearDown(() async => lib.close());

  Future<void> downloadFinishedA() async {
    await runtime.sync.downloadBook('A');
    await lib.markBookFinished('A');
  }

  Future<bool> hasAudioA() => fs.exists('/d/books/A/A-u1/audio.mp3');

  Future<void> Function() passWith(Future<void> Function() enforceStorageCap) =>
      autoSyncPass(
        library: lib,
        resumeSync: runtime.resumeSync,
        sync: runtime.sync,
        enforceStorageCap: enforceStorageCap,
      );

  test('a pass frees a finished book the player does not hold', () async {
    await downloadFinishedA();
    expect(await hasAudioA(), isTrue, reason: 'sanity: downloaded');

    await passWith(runtime.enforceStorageCap)();

    expect(await hasAudioA(), isFalse);
  });

  test('a pass that reclaims audio announces it on storageReclaimed', () async {
    await downloadFinishedA();
    final seen = <void>[];
    final sub = runtime.storageReclaimed.listen(seen.add);

    await passWith(runtime.enforceStorageCap)();
    await Future<void>.delayed(Duration.zero);
    await sub.cancel();

    expect(seen, hasLength(1));
  });

  test('a pass that reclaims nothing announces nothing', () async {
    await downloadFinishedA();
    await runtime.activateBook('A', title: 'Book A'); // held: not reclaimed
    final seen = <void>[];
    final sub = runtime.storageReclaimed.listen(seen.add);

    await passWith(runtime.enforceStorageCap)();
    await Future<void>.delayed(Duration.zero);
    await sub.cancel();

    expect(seen, isEmpty);
  });

  test('a pass keeps the finished book the player holds', () async {
    await downloadFinishedA();
    await runtime.activateBook('A', title: 'Book A');

    await passWith(runtime.enforceStorageCap)();

    expect(await hasAudioA(), isTrue);
  });

  test('the storage policy runs after the resume flush', () async {
    await downloadFinishedA();

    await passWith(() async => log.add('enforce'))();

    expect(log, ['sync A', 'enforce']);
  });

  test('a storage error does not make the pass throw', () async {
    final pass = passWith(() async => throw StateError('disk'));

    await expectLater(pass(), completes);
  });
}
