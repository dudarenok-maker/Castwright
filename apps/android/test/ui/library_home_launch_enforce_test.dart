import 'package:drift/native.dart';
import 'package:flutter/material.dart';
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
import 'package:castwright/src/ui/library_home_screen.dart';

// #5535: the library screen runs the storage policy once when it is mounted, so
// finished chapters are reclaimed at launch. Real SyncController /
// DriftLocalLibrary / enforceStorageCap underneath.

class _NoopProgressApi implements ListenProgressApi {
  @override
  Future<RemoteProgress?> getListenProgress(String bookId) async => null;
  @override
  Future<void> putListenProgress(String bookId,
      {required int chapterId,
      required double currentSec,
      required String listenedAt}) async {}
}

/// Server side: one two-chapter book 'F'.
class _Manifest implements ManifestApi {
  /// Server unreachable: every `index()` throws at once.
  bool offline = false;

  /// `index()` call n (counted from [calls] = 0) throws after failDelaysMs[n].
  List<int> failDelaysMs = const [];
  int calls = 0;

  @override
  Future<SyncManifestIndex> index({String? since}) async {
    final n = calls++;
    if (n < failDelaysMs.length) {
      await Future<void>.delayed(Duration(milliseconds: failDelaysMs[n]));
      throw StateError('offline');
    }
    if (offline) throw StateError('offline');
    return _index;
  }

  static const _index = SyncManifestIndex(
        schemaVersion: 1,
        activeBookIds: ['F'],
        books: [
          SyncManifestIndexBook(
            bookId: 'F',
            updatedAt: 't',
            title: 'Finished Book',
            author: 'Author A',
            series: '',
            seriesPosition: null,
            chapterCount: 2,
          ),
        ],
      );

  @override
  Future<SyncManifestBookDetail> bookDetail(String bookId) async =>
      SyncManifestBookDetail(
        schemaVersion: 1,
        bookId: bookId,
        updatedAt: 't',
        activeChapterUuids: ['$bookId-u1', '$bookId-u2'],
        chapters: [
          for (final n in [1, 2])
            SyncManifestChapter(
              uuid: '$bookId-u$n',
              id: n,
              title: 'ch$n',
              fingerprint: 'fp-$bookId-$n',
              urlSuffix: 'audio.mp3',
              audioUrl: '/api/books/$bookId/chapters/$n/audio.mp3',
            ),
        ],
      );
}

/// Deleting a directory takes [deleteDelayMs] on the widget zone's fake clock, so
/// the launch pass reclaims F AFTER the mount refresh has read local state.
class _SlowFs extends InMemoryFileStore {
  int deleteDelayMs = 0;
  @override
  Future<void> deleteDir(String path) async {
    if (deleteDelayMs > 0) {
      await Future<void>.delayed(Duration(milliseconds: deleteDelayMs));
    }
    return super.deleteDir(path);
  }
}

const _audio = ['/d/books/F/F-u1/audio.mp3', '/d/books/F/F-u2/audio.mp3'];

/// Downloads and finishes F, mounts the library screen (the app launch), lets it
/// settle and returns whether each of F's two audio files is still on disk.
Future<List<bool>> _launch(
  WidgetTester tester, {
  required bool autoDelete,
  bool playerHoldsF = false,
  bool autoDeleteAfterMount = false,
  bool lateOfflineRefresh = false,
  bool offlineSlowReclaim = false,
}) async {
  final fs = _SlowFs();
  final manifest = _Manifest();
  final lib = DriftLocalLibrary(LibraryDatabase(NativeDatabase.memory()), fs,
      root: '/d');
  const connection = Connection(
    server: PairedServer(
        url: 'https://studio.local:8443', token: 't', caFingerprint: 'f'),
    caPem: 'pem',
  );
  final sync = SyncController(
    manifestApi: manifest,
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
  final rt = CompanionRuntime.forDemo(
    api: ApiClient(connection, send: demoHttpSend(offline: true)),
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
        .copyWith(autoDeleteFinished: autoDelete, keepRecentBooks: 1),
    resumeSync: ResumeSyncService(
      progressApi: _NoopProgressApi(),
      playbackStore: lib,
      chapterIdResolver: (b, u) async => null,
    ),
    sleepTimer: SleepTimer(onExpire: () {}),
  );
  addTearDown(rt.dispose);

  await tester.runAsync(() async {
    await sync.downloadBook('F');
    await lib.markBookFinished('F');
    if (playerHoldsF) {
      await rt.activateBook('F', title: 'Finished Book');
    }
    for (final path in _audio) {
      expect(await fs.exists(path), isTrue, reason: 'precondition: $path');
    }
  });
  expect(rt.player.currentBookId, playerHoldsF ? 'F' : null);
  manifest.offline = lateOfflineRefresh || offlineSlowReclaim; // no server
  if (offlineSlowReclaim) fs.deleteDelayMs = 150;

  await tester.pumpWidget(MaterialApp(
    home: LibraryHomeScreen(
      runtime: rt,
      server: const PairedServer(
          url: 'https://studio.local:8443', token: 't', caFingerprint: 'f'),
      onUnpair: () async {},
    ),
  ));
  // The (real-async) drift reads and the library refresh need wall-clock
  // time, which pumpAndSettle alone does not give them.
  Future<void> waitFor(Future<bool> Function() done) async {
    for (var i = 0; i < 100; i++) {
      final ok = await tester.runAsync(() async {
        if (await done()) return true;
        await Future<void>.delayed(const Duration(milliseconds: 20));
        return false;
      });
      await tester.pump();
      if (ok == true) return;
    }
  }

  // The title, not the book menu: a reclaimed book is no longer "downloaded".
  if (!lateOfflineRefresh && !offlineSlowReclaim) {
    await waitFor(
        () async => find.text('Finished Book').evaluate().isNotEmpty);
    expect(find.text('Finished Book'), findsWidgets);
  }
  // The slow reclaim deletes two book dirs in turn, 150 ms each.
  for (var i = 0;
      i < (lateOfflineRefresh || offlineSlowReclaim ? 80 : 10);
      i++) {
    await tester
        .runAsync(() => Future<void>.delayed(const Duration(milliseconds: 20)));
    await tester.pump(const Duration(milliseconds: 20));
  }

  if (lateOfflineRefresh) {
    // The user taps the Offline chip just before Wi-Fi returns: that refresh
    // reads F as downloaded, then its index() fails LATE. Meanwhile the
    // reconnect's auto-sync pass reclaims F and its refresh succeeds online.
    manifest
      ..offline = false
      ..failDelaysMs = const [600]
      ..calls = 0;
    await tester.tap(find.byKey(const Key('offline-chip')));
    await tester.pump();
    for (var i = 0; i < 5; i++) {
      await tester
          .runAsync(() => Future<void>.delayed(const Duration(milliseconds: 5)));
      await tester.pump(const Duration(milliseconds: 5));
    }
    rt.settings = rt.settings.copyWith(autoDeleteFinished: true);
    await tester.runAsync(() => rt.enforceStorageCap());
    for (var i = 0; i < 80; i++) {
      await tester
          .runAsync(() => Future<void>.delayed(const Duration(milliseconds: 20)));
      await tester.pump(const Duration(milliseconds: 20));
    }
  }

  if (autoDeleteAfterMount) {
    // An auto-sync pass on reconnect: the same enforcement call, library mounted.
    rt.settings = rt.settings.copyWith(autoDeleteFinished: true);
    await tester.runAsync(() => rt.enforceStorageCap());
    for (var i = 0; i < 10; i++) {
      await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 20)));
      await tester.pump();
    }
  }

  final present = await tester.runAsync(
      () async => [for (final path in _audio) await fs.exists(path)]);
  return present!;
}

/// Not downloaded: Download is offered, the downloaded-book menu is not.
void _expectNotDownloaded() {
  expect(find.byKey(const Key('book-menu-F')), findsNothing);
  expect(find.byTooltip('Download'), findsWidgets);
}

void main() {
  testWidgets('launch reclaims a finished book\'s audio when auto-delete is on',
      (tester) async {
    expect(await _launch(tester, autoDelete: true), [false, false]);
  });

  testWidgets(
      'offline launch: the tile is refreshed after the slower launch pass reclaims',
      (tester) async {
    // The mount refresh reads F as downloaded and its index() fails (no server);
    // the pass then reclaims F. Only the storageReclaimed refresh drops the tile.
    expect(await _launch(tester, autoDelete: true, offlineSlowReclaim: true),
        [false, false]);
    // Offline the library lists downloaded books only: F is gone, not "Download".
    expect(find.byKey(const Key('book-menu-F')), findsNothing);
    expect(find.text('Finished Book'), findsNothing);
  });

  testWidgets(
      'an auto-sync pass that reclaims a whole book refreshes the mounted tile',
      (tester) async {
    expect(
        await _launch(tester, autoDelete: false, autoDeleteAfterMount: true),
        [false, false]);
    _expectNotDownloaded();
  });

  testWidgets(
      'an older refresh that fails offline after the reclaim refresh applies nothing',
      (tester) async {
    expect(
        await _launch(tester, autoDelete: false, lateOfflineRefresh: true),
        [false, false]);
    _expectNotDownloaded();
    expect(find.byKey(const Key('offline-chip')), findsNothing);
  });

  testWidgets('launch keeps the audio of the book the player holds',
      (tester) async {
    expect(await _launch(tester, autoDelete: true, playerHoldsF: true),
        [true, true]);
  });

  testWidgets('launch keeps finished audio when auto-delete is off',
      (tester) async {
    expect(await _launch(tester, autoDelete: false), [true, true]);
  });
}
