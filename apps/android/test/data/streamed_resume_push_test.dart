// #5536: the resume push must resolve a chapter id for a streamed chapter, which
// has no local download row.
import 'package:drift/native.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:castwright/src/data/chapter_downloader.dart';
import 'package:castwright/src/data/companion_runtime.dart';
import 'package:castwright/src/data/drift_local_library.dart';
import 'package:castwright/src/data/file_store.dart';
import 'package:castwright/src/data/library_database.dart';
import 'package:castwright/src/data/playback_store.dart';
import 'package:castwright/src/data/resume_sync_service.dart';
import 'package:castwright/src/data/sync_controller.dart';
import 'package:castwright/src/data/sync_engine.dart';
import 'package:castwright/src/domain/resume_reconcile.dart';
import 'package:castwright/src/domain/sync_manifest.dart';

const _listenedAt = '2026-06-06T12:30:00Z';

class _CountingApi implements ManifestApi {
  _CountingApi({this.offline = false});
  bool offline;
  int detailCalls = 0;

  @override
  Future<SyncManifestIndex> index({String? since}) async =>
      throw UnimplementedError();

  @override
  Future<SyncManifestBookDetail> bookDetail(String bookId) async {
    detailCalls++;
    if (offline) throw Exception('offline');
    return SyncManifestBookDetail(
      schemaVersion: 1,
      bookId: bookId,
      updatedAt: 't',
      chapters: [_chapter('u1', 3), _chapter('u2', 4)],
      activeChapterUuids: const ['u1', 'u2'],
    );
  }
}

SyncManifestChapter _chapter(String uuid, int id) => SyncManifestChapter(
      uuid: uuid,
      id: id,
      title: 'ch$id',
      fingerprint: 'f',
      urlSuffix: 'audio.mp3',
      audioUrl: '/api/books/b1/chapters/$id/audio.mp3',
    );

class _FakeProgressApi implements ListenProgressApi {
  final List<String> puts = [];

  @override
  Future<RemoteProgress?> getListenProgress(String bookId) async => null;

  @override
  Future<void> putListenProgress(String bookId,
      {required int chapterId,
      required double currentSec,
      required String listenedAt}) async {
    puts.add('$bookId|$chapterId|$currentSec|$listenedAt');
  }
}

class _MemPlaybackStore implements PlaybackStore {
  final Map<String, PlaybackPoint> map = {};

  @override
  Future<void> savePlayback(String b, String u, int ms, String iso) async {
    map[b] = PlaybackPoint(chapterUuid: u, positionMs: ms, listenedAt: iso);
  }

  @override
  Future<PlaybackPoint?> loadPlayback(String b) async => map[b];
}

void main() {
  late InMemoryFileStore fs;
  late DriftLocalLibrary lib;
  late _FakeProgressApi progress;
  late _MemPlaybackStore store;

  setUp(() {
    fs = InMemoryFileStore();
    lib = DriftLocalLibrary(LibraryDatabase(NativeDatabase.memory()), fs,
        root: '/d');
    progress = _FakeProgressApi();
    store = _MemPlaybackStore();
  });

  tearDown(() => lib.close());

  late SyncController lastSync;

  ResumeSyncService make(_CountingApi api) {
    final sync = lastSync = SyncController(
      manifestApi: api,
      localLibrary: lib,
      chapterDownloader: ChapterDownloader(
        (url, headers) async => throw StateError('nothing is downloaded here'),
        fs,
      ),
      urlResolver: (p) => Uri.parse('https://s$p'),
    );
    return ResumeSyncService(
      progressApi: progress,
      playbackStore: store,
      chapterIdResolver: chapterIdResolverFor(lib, sync),
    );
  }

  Future<void> downloadRow(String uuid, int chapterId) => lib.recordChapterMeta(
        bookId: 'b1',
        uuid: uuid,
        chapterId: chapterId,
        title: 'ch$chapterId',
        fingerprint: 'f',
        urlSuffix: 'audio.mp3',
      );

  test('a streamed-only book pushes its position', () async {
    await store.savePlayback('b1', 'u2', 30000, _listenedAt);

    final action = await make(_CountingApi()).syncBook('b1');

    expect(action, ResumeAction.pushLocal);
    expect(progress.puts.single, 'b1|4|30.0|$_listenedAt');
  });

  test('a partly downloaded book pushes a streamed chapter', () async {
    await downloadRow('u1', 3);
    await store.savePlayback('b1', 'u2', 30000, _listenedAt);

    await make(_CountingApi()).syncBook('b1');

    expect(progress.puts.single, 'b1|4|30.0|$_listenedAt');
  });

  test('a detail first cached offline (local stand-in) is replaced once online',
      () async {
    await downloadRow('u1', 3);
    await store.savePlayback('b1', 'u2', 30000, _listenedAt);
    final api = _CountingApi(offline: true);
    final svc = make(api);
    await lastSync.ensureDetail('b1'); // what the offline library screen does
    api.offline = false; // the network is back; AutoSync runs

    await svc.syncBook('b1');

    expect(progress.puts.single, 'b1|4|30.0|$_listenedAt');
    // The real detail now serves the playlist too.
    expect(lastSync.chaptersOf('b1').map((c) => c.uuid), ['u1', 'u2']);
  });

  test('a downloaded chapter never asks the server', () async {
    // The local id (9) differs from the detail's (4), so the source shows.
    await downloadRow('u2', 9);
    await store.savePlayback('b1', 'u2', 30000, _listenedAt);
    final api = _CountingApi();

    await make(api).syncBook('b1');

    expect(progress.puts.single, 'b1|9|30.0|$_listenedAt');
    expect(api.detailCalls, 0);
  });

  test('no detail reachable: no push, no throw', () async {
    await store.savePlayback('b1', 'u2', 30000, _listenedAt);

    final action = await make(_CountingApi(offline: true)).syncBook('b1');

    expect(action, ResumeAction.pushLocal);
    expect(progress.puts, isEmpty);
  });

  test('a saved uuid in neither source: no push, no throw', () async {
    await downloadRow('u1', 3);
    await store.savePlayback('b1', 'gone', 30000, _listenedAt);

    final action = await make(_CountingApi()).syncBook('b1');

    expect(action, ResumeAction.pushLocal);
    expect(progress.puts, isEmpty);
  });
}
