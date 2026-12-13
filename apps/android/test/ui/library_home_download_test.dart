import 'dart:async';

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

// Review finding on PR #5291 (#5110, pass 3): nothing drove the library
// screen's _download. This taps the real "Update (re-sync)" action and checks,
// through the real CompanionRuntime.downloadBook / SyncController /
// DriftLocalLibrary / enforceStorageCap, that the book that just landed keeps
// the finished chapter whose audio the delta update did not touch. The
// post-download pass runs inside downloadBook, with the book in _downloading
// (justDownloadedBookId is only belt-and-braces there), so this is an
// end-to-end check of the screen path, not of that argument.

class _NoopProgressApi implements ListenProgressApi {
  @override
  Future<RemoteProgress?> getListenProgress(String bookId) async => null;
  @override
  Future<void> putListenProgress(String bookId,
      {required int chapterId,
      required double currentSec,
      required String listenedAt}) async {}
}

/// Server side: one book 'F' whose second chapter is regenerated between the
/// two versions, so a re-sync downloads u2 only and leaves u1 as it was.
class _Manifest implements ManifestApi {
  bool v2 = false;

  @override
  Future<SyncManifestIndex> index({String? since}) async => SyncManifestIndex(
        schemaVersion: 1,
        activeBookIds: const ['F'],
        books: [
          SyncManifestIndexBook(
            bookId: 'F',
            updatedAt: v2 ? 'u' : 't',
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
        updatedAt: v2 ? 'u' : 't',
        activeChapterUuids: ['$bookId-u1', '$bookId-u2'],
        chapters: [
          for (final n in [1, 2])
            SyncManifestChapter(
              uuid: '$bookId-u$n',
              id: n,
              title: 'ch$n',
              fingerprint: n == 2 && v2 ? 'fp-$bookId-2-v2' : 'fp-$bookId-$n',
              urlSuffix: 'audio.mp3',
              audioUrl: '/api/books/$bookId/chapters/$n/audio.mp3',
            ),
        ],
      );
}

/// A runtime over real SyncController / DriftLocalLibrary against [manifest];
/// every chapter fetch goes through [fetch] (default: answers at once).
CompanionRuntime _runtime(ManifestApi manifest, InMemoryFileStore fs,
    DriftLocalLibrary lib, AppSettings settings,
    {RangeFetch? fetch}) {
  const connection = Connection(
    server: PairedServer(
        url: 'https://studio.local:8443', token: 't', caFingerprint: 'f'),
    caPem: 'pem',
  );
  final sync = SyncController(
    manifestApi: manifest,
    localLibrary: lib,
    chapterDownloader: ChapterDownloader(
      fetch ??
          (url, headers) async =>
              RangeResponse(statusCode: 200, body: Stream.value([1, 2, 3])),
      fs,
      delay: (_) async {},
    ),
    urlResolver: (p) => Uri.parse('https://s$p'),
    peaksFetcher: (b, c) async => const [],
  );
  return CompanionRuntime.forDemo(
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
    settings: settings,
    resumeSync: ResumeSyncService(
      progressApi: _NoopProgressApi(),
      playbackStore: lib,
      chapterIdResolver: (b, u) async => null,
    ),
    sleepTimer: SleepTimer(onExpire: () {}),
  );
}

/// Server side with two books, 'A' (already on the phone) and 'B' (not yet).
class _TwoBooks implements ManifestApi {
  SyncManifestIndexBook _book(String id) => SyncManifestIndexBook(
        bookId: id,
        updatedAt: 't',
        title: 'Book $id',
        author: 'Author $id',
        series: '',
        seriesPosition: null,
        chapterCount: 2,
      );

  @override
  Future<SyncManifestIndex> index({String? since}) async => SyncManifestIndex(
        schemaVersion: 1,
        activeBookIds: const ['A', 'B'],
        books: [_book('A'), _book('B')],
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

void main() {
  testWidgets(
      'a re-sync from the library keeps the just-downloaded finished book\'s untouched chapter when auto-delete is on',
      (tester) async {
    final fs = InMemoryFileStore();
    final lib = DriftLocalLibrary(LibraryDatabase(NativeDatabase.memory()), fs,
        root: '/d');
    final manifest = _Manifest();
    // Auto-delete starts off so the launch pass (#5535) leaves F's audio alone;
    // it is switched on below, once the screen has loaded.
    final rt = _runtime(manifest, fs, lib,
        AppSettings.defaults.copyWith(keepRecentBooks: 1));
    final sync = rt.sync;
    addTearDown(rt.dispose);

    // The listener downloaded F and finished it while Auto-delete was off, so
    // both chapters are flagged finished but their audio is still on disk.
    await tester.runAsync(() async {
      await sync.downloadBook('F');
      await lib.markBookFinished('F');
    });
    manifest.v2 = true; // the server regenerates chapter 2

    await tester.pumpWidget(MaterialApp(
      home: LibraryHomeScreen(
        runtime: rt,
        server: const PairedServer(
            url: 'https://studio.local:8443',
            token: 't',
            caFingerprint: 'f'),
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

    await waitFor(
        () async => find.byKey(const Key('book-menu-F')).evaluate().isNotEmpty);
    rt.settings = rt.settings.copyWith(autoDeleteFinished: true);
    await tester.tap(find.byKey(const Key('book-menu-F')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Update (re-sync)'));

    // Re-sync done == the book's synced updatedAt moved to the server's.
    await waitFor(
        () async => (await lib.syncedBookUpdatedAt())['F'] == 'u');
    // Let enforceStorageCap + the refresh behind it finish.
    for (var i = 0; i < 10; i++) {
      await tester
          .runAsync(() => Future<void>.delayed(const Duration(milliseconds: 20)));
      await tester.pump();
    }

    // u2 was re-downloaded; u1 was not, and is still flagged finished. The
    // post-download pass must leave it alone despite Auto-delete.
    await tester.runAsync(() async {
      expect(await fs.exists('/d/books/F/F-u2/audio.mp3'), isTrue);
      expect(await fs.exists('/d/books/F/F-u1/audio.mp3'), isTrue);
      expect(await lib.chapterFingerprints('F'),
          {'F-u1': 'fp-F-1', 'F-u2': 'fp-F-2-v2'});
    });
  });

  // Review finding on PR #5831 (pass 2): the in-flight protection lives in
  // CompanionRuntime.downloadBook, and only this screen's _download reaches it.
  // Calling runtime.sync.downloadBook there instead left every test green. This
  // taps the real Download button, holds B's second chapter, runs a storage pass
  // and checks the half-fetched book survives it.
  testWidgets(
      'tapping Download keeps the book mid-download out of a concurrent storage pass',
      (tester) async {
    final fs = InMemoryFileStore();
    final lib = DriftLocalLibrary(LibraryDatabase(NativeDatabase.memory()), fs,
        root: '/d');
    final holdChapter2 = Completer<void>();
    final chapter2Requested = Completer<void>();
    final rt = _runtime(_TwoBooks(), fs, lib, AppSettings.defaults, fetch:
        (url, headers) async {
      if (url.path.contains('/books/B/chapters/2/')) {
        if (!chapter2Requested.isCompleted) chapter2Requested.complete();
        await holdChapter2.future;
      }
      return RangeResponse(statusCode: 200, body: Stream.value([1, 2, 3]));
    });
    addTearDown(rt.dispose);

    // Tall enough that the continue-listening rail does not push B's tile off screen.
    tester.view.physicalSize = const Size(600, 3000);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    // A is on the phone and was played, so it is the one recent book kept.
    await tester.runAsync(() async {
      await rt.sync.downloadBook('A');
      await lib.markPlayed('A', '2026-12-01T10:00:00Z');
    });

    await tester.pumpWidget(MaterialApp(
      home: LibraryHomeScreen(
        runtime: rt,
        server: const PairedServer(
            url: 'https://studio.local:8443',
            token: 't',
            caFingerprint: 'f'),
        onUnpair: () async {},
      ),
    ));
    // The (real-async) drift reads and the library refresh need wall-clock
    // time, which pumpAndSettle alone does not give them.
    Future<void> waitFor(bool Function() done) async {
      for (var i = 0; i < 100 && !done(); i++) {
        await tester.runAsync(
            () => Future<void>.delayed(const Duration(milliseconds: 20)));
        await tester.pump();
      }
    }
    await waitFor(() => find.byKey(const Key('download-B')).evaluate().isNotEmpty);
    expect(find.byKey(const Key('download-B')), findsOneWidget);
    await tester.tap(find.byKey(const Key('download-B')));
    await tester.pump();
    await waitFor(() => chapter2Requested.isCompleted); // chapter 1 landed
    expect(chapter2Requested.isCompleted, isTrue);
    // A is 6 bytes and B's first chapter 3, so 9 > the 4-byte cap; A is the one
    // recent book kept.
    rt.settings =
        AppSettings.defaults.copyWith(storageCapBytes: 4, keepRecentBooks: 1);
    var passDone = false;
    unawaited(rt.enforceStorageCap().whenComplete(() => passDone = true));
    await waitFor(() => passDone); // the launch / auto-sync pass
    expect(passDone, isTrue);

    await tester.runAsync(() async {
      expect(await fs.exists('/d/books/B/B-u1/audio.mp3'), isTrue);
      expect(await lib.chapterFingerprints('B'), containsPair('B-u1', 'fp-B-1'));
    });
    holdChapter2.complete();
    await waitFor(() =>
        find.byKey(const Key('book-menu-B')).evaluate().isNotEmpty);
    await tester.runAsync(() async {
      expect(await fs.exists('/d/books/B/B-u2/audio.mp3'), isTrue);
    });
  });
}
