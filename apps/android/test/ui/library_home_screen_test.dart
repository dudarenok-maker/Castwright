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
import 'package:castwright/src/data/player_controller.dart';
import 'package:castwright/src/data/resume_sync_service.dart';
import 'package:castwright/src/data/settings_store.dart';
import 'package:castwright/src/data/sync_controller.dart';
import 'package:castwright/src/demo/demo_audio_engine.dart';
import 'package:castwright/src/demo/demo_http_send.dart';
import 'package:castwright/src/domain/app_settings.dart';
import 'package:castwright/src/domain/library_tree.dart';
import 'package:castwright/src/domain/paired_server.dart';
import 'package:castwright/src/domain/sleep_timer.dart';
import 'package:castwright/src/ui/library_home_screen.dart';
import 'package:castwright/src/ui/library_pane.dart';
import 'package:castwright/src/data/pairing_service.dart' show Connection;

// ---------------------------------------------------------------------------
// Fake ApiClient that records setShelfStatus calls (no real HTTP).
// ---------------------------------------------------------------------------

class _SpyApiClient extends ApiClient {
  _SpyApiClient(super.connection)
      : super(send: demoHttpSend(offline: true));

  final List<({String bookId, bool? finished, bool? hidden})> shelfStatusCalls =
      [];

  @override
  Future<void> setShelfStatus(String bookId,
      {bool? finished, bool? hidden}) async {
    shelfStatusCalls.add((bookId: bookId, finished: finished, hidden: hidden));
  }
}

/// A [ListenProgressApi] that does nothing — no server in tests.
class _NoopProgressApi implements ListenProgressApi {
  @override
  Future<RemoteProgress?> getListenProgress(String bookId) async => null;
  @override
  Future<void> putListenProgress(String bookId,
      {required int chapterId,
      required double currentSec,
      required String listenedAt}) async {}
}

/// Build a minimal [CompanionRuntime] backed by the given in-memory library.
/// The sync is configured offline (manifest returns 503) so [loadLibrary]
/// throws and the screen falls back to local data — no real network needed.
/// Pass [apiOverride] to inject a spy client (e.g. to capture setShelfStatus calls).
Future<CompanionRuntime> _buildTestRuntime(DriftLocalLibrary library,
    {ApiClient? apiOverride,
    SyncController? syncOverride,
    ThumbnailCache? thumbnailsOverride}) async {
  const connection = Connection(
    server: PairedServer(
        url: 'https://studio.local:8443', token: 'demo-token', caFingerprint: 'f'),
    caPem: 'demo-placeholder-ca-pem',
  );
  // offline: true → manifest endpoint returns 503 → loadLibrary throws.
  final api = apiOverride ?? ApiClient(connection, send: demoHttpSend(offline: true));
  final fs = InMemoryFileStore();

  final sync = syncOverride ?? SyncController(
    manifestApi: api.manifestApi,
    localLibrary: library,
    chapterDownloader: ChapterDownloader(
      (Uri url, Map<String, String> headers) async =>
          throw const DownloadException('test runtime never downloads'),
      fs,
    ),
    urlResolver: (path) => Uri.parse('${connection.server.url}$path'),
  );

  final player = PlayerController(
    audioEngine: DemoAudioEngine(),
    playbackStore: library,
    playlistLoader: (bookId) async => sync.playlistFor(bookId),
    clock: () => DateTime.fromMillisecondsSinceEpoch(0),
  );

  // ThumbnailCache with a throwing fetcher — _loadCovers in the screen catches
  // all errors, so a missing cover just shows the placeholder icon.
  final thumbnails = thumbnailsOverride ?? ThumbnailCache(
    fs: fs,
    store: library,
    fetch: (bookId) async => throw StateError('no cover in test'),
    root: '/t',
  );

  final settingsStore = SettingsStore(fs, path: '/t/settings.json');
  const settings = AppSettings.defaults;

  final resumeSync = ResumeSyncService(
    progressApi: _NoopProgressApi(),
    playbackStore: library,
    chapterIdResolver: (bookId, uuid) async => null,
  );

  final sleepTimer = SleepTimer(onExpire: () {});

  return CompanionRuntime.forDemo(
    api: api,
    library: library,
    sync: sync,
    player: player,
    thumbnails: thumbnails,
    settingsStore: settingsStore,
    settings: settings,
    resumeSync: resumeSync,
    sleepTimer: sleepTimer,
  );
}

/// Serves a fixed local snapshot and a server library whose cover version the
/// test moves.
class _CoverSync extends SyncController {
  _CoverSync(DriftLocalLibrary library)
      : super(
          manifestApi: ApiClient(
              const Connection(server: _server, caPem: 'demo-placeholder-ca-pem'),
              send: demoHttpSend(offline: true)).manifestApi,
          localLibrary: library,
          chapterDownloader: ChapterDownloader(
              (url, headers) async => throw const DownloadException('unused'),
              InMemoryFileStore()),
          urlResolver: Uri.parse,
        );

  int version = 1;

  LibraryBook _book(String? coverUrl) => LibraryBook(
        bookId: 'b1',
        title: 'Test Book',
        author: 'Author A',
        series: '',
        seriesPosition: null,
        downloadState: BookDownloadState.downloaded,
        coverUrl: coverUrl,
      );

  @override
  Future<List<LibraryBook>> loadLocalLibrary() async => [_book(null)];

  @override
  Future<List<LibraryBook>> loadLibrary() async =>
      [_book('/api/books/b1/cover?v=$version')];
}

class _RecordingThumbnails extends ThumbnailCache {
  _RecordingThumbnails(DriftLocalLibrary library)
      : super(
            fs: InMemoryFileStore(),
            store: library,
            fetch: (bookId) async => const []);

  final List<String?> urls = [];

  @override
  Future<String?> ensureThumbnail(String bookId, {String? coverUrl}) async {
    urls.add(coverUrl);
    final v = Uri.tryParse(coverUrl ?? '')?.queryParameters['v'] ?? 0;
    return '/t/thumbs/$bookId-$v.jpg';
  }
}

/// Names each thumbnail after the requested cover version, like the real
/// cache; while [failing], a versioned request falls back to the stale file.
class _FlakyThumbnails extends ThumbnailCache {
  _FlakyThumbnails(DriftLocalLibrary library)
      : super(
            fs: InMemoryFileStore(),
            store: library,
            fetch: (bookId) async => const []);

  final List<String?> urls = [];
  bool failing = false;

  @override
  Future<String?> ensureThumbnail(String bookId, {String? coverUrl}) async {
    urls.add(coverUrl);
    final v = int.tryParse(Uri.tryParse(coverUrl ?? '')?.queryParameters['v'] ?? '');
    if (v == null || failing) return '/t/thumbs/$bookId-1.jpg';
    return '/t/thumbs/$bookId-$v.jpg';
  }
}

const _server = PairedServer(
    url: 'https://studio.local:8443', token: 'demo-token', caFingerprint: 'f');

void main() {
  testWidgets('reloads a cover only when its coverUrl changes', (tester) async {
    final library = DriftLocalLibrary(
        LibraryDatabase(NativeDatabase.memory()), InMemoryFileStore(),
        root: '/t');
    final sync = _CoverSync(library);
    final thumbnails = _RecordingThumbnails(library);
    final rt = await _buildTestRuntime(library,
        syncOverride: sync, thumbnailsOverride: thumbnails);
    addTearDown(rt.dispose);

    await tester.pumpWidget(MaterialApp(
      home: LibraryHomeScreen(
          runtime: rt, server: _server, onUnpair: () async {}),
    ));
    await tester.pumpAndSettle();
    const v1 = '/api/books/b1/cover?v=1';
    expect(thumbnails.urls, [null, v1]);

    await tester.tap(find.byKey(const Key('library-sync')));
    await tester.pumpAndSettle();
    expect(thumbnails.urls, [null, v1]);

    sync.version = 2;
    await tester.tap(find.byKey(const Key('library-sync')));
    await tester.pumpAndSettle();
    expect(thumbnails.urls, [null, v1, '/api/books/b1/cover?v=2']);

    await library.close();
  });

  testWidgets('retries a failed cover refresh on the next library load',
      (tester) async {
    final library = DriftLocalLibrary(
        LibraryDatabase(NativeDatabase.memory()), InMemoryFileStore(),
        root: '/t');
    final sync = _CoverSync(library);
    final thumbnails = _FlakyThumbnails(library);
    final rt = await _buildTestRuntime(library,
        syncOverride: sync, thumbnailsOverride: thumbnails);
    addTearDown(rt.dispose);

    Finder coverFile(String path) => find.byWidgetPredicate((w) =>
        w is Image && w.image is FileImage && (w.image as FileImage).file.path == path);

    await tester.pumpWidget(MaterialApp(
      home: LibraryHomeScreen(
          runtime: rt, server: _server, onUnpair: () async {}),
    ));
    await tester.pumpAndSettle();
    const v2 = '/api/books/b1/cover?v=2';

    // v2 arrives but the fetch fails: the stale v1 file stays on screen.
    thumbnails.failing = true;
    sync.version = 2;
    await tester.tap(find.byKey(const Key('library-sync')));
    await tester.pumpAndSettle();
    expect(thumbnails.urls.where((u) => u == v2), hasLength(1));
    expect(coverFile('/t/thumbs/b1-1.jpg'), findsWidgets);

    // The next load retries the same version and shows the new cover.
    thumbnails.failing = false;
    await tester.tap(find.byKey(const Key('library-sync')));
    await tester.pumpAndSettle();
    expect(thumbnails.urls.where((u) => u == v2), hasLength(2));
    expect(coverFile('/t/thumbs/b1-2.jpg'), findsWidgets);

    await library.close();
  });

  testWidgets('long-press shelf card removes the book from Continue listening',
      (tester) async {
    // Build an in-memory library seeded with one book that has lastPlayedAt set
    // so it appears in the "Continue listening" rail.
    final library = DriftLocalLibrary(
        LibraryDatabase(NativeDatabase.memory()), InMemoryFileStore(),
        root: '/t');

    await library.upsertBookMeta(
        bookId: 'b1',
        title: 'Test Book',
        author: 'Author A',
        series: '',
        seriesPosition: null);

    // markPlayed sets lastPlayedAt → makes the book appear in the Continue rail.
    await library.markPlayed('b1', '2026-06-20T12:00:00Z');
    await library.recordChapter('b1', 'u1', 'fp1', 'audio.mp3');

    final rt = await _buildTestRuntime(library);
    addTearDown(rt.dispose);

    await tester.pumpWidget(MaterialApp(
      home: LibraryHomeScreen(
        runtime: rt,
        server: _server,
        onUnpair: () async {},
      ),
    ));
    await tester.pumpAndSettle();

    // The Continue rail must show the shelf card for b1.
    expect(find.byKey(const Key('continue-b1')), findsOneWidget);

    // Long-press the card → the bottom sheet appears.
    await tester.longPress(find.byKey(const Key('continue-b1')));
    await tester.pumpAndSettle();

    // Tap the remove action in the bottom sheet.
    await tester.tap(find.text('Remove from Continue listening'));
    await tester.pumpAndSettle();

    // The book must be hidden in the library and the card must be gone from the
    // UI after _refresh() rebuilds the Continue rail.
    expect((await rt.library.listBooks()).single.hidden, isTrue);
    expect(find.byKey(const Key('continue-b1')), findsNothing);

    await library.close();
  });

  testWidgets(
      'long-press shelf card POSTs hidden:true to the server (best-effort push)',
      (tester) async {
    final library = DriftLocalLibrary(
        LibraryDatabase(NativeDatabase.memory()), InMemoryFileStore(),
        root: '/t');

    await library.upsertBookMeta(
        bookId: 'b2',
        title: 'Push Test Book',
        author: 'Author B',
        series: '',
        seriesPosition: null);

    await library.markPlayed('b2', '2026-06-20T12:00:00Z');
    await library.recordChapter('b2', 'u1', 'fp1', 'audio.mp3');

    const connection = Connection(
      server: PairedServer(
          url: 'https://studio.local:8443',
          token: 'demo-token',
          caFingerprint: 'f'),
      caPem: 'demo-placeholder-ca-pem',
    );
    final spyApi = _SpyApiClient(connection);
    final rt = await _buildTestRuntime(library, apiOverride: spyApi);
    addTearDown(rt.dispose);

    await tester.pumpWidget(MaterialApp(
      home: LibraryHomeScreen(
        runtime: rt,
        server: _server,
        onUnpair: () async {},
      ),
    ));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('continue-b2')), findsOneWidget);

    await tester.longPress(find.byKey(const Key('continue-b2')));
    await tester.pumpAndSettle();

    await tester.tap(find.text('Remove from Continue listening'));
    await tester.pumpAndSettle();

    // The API must have been called with hidden:true (best-effort push).
    expect(spyApi.shelfStatusCalls, hasLength(1));
    expect(spyApi.shelfStatusCalls.single.bookId, 'b2');
    expect(spyApi.shelfStatusCalls.single.hidden, isTrue);
    expect(spyApi.shelfStatusCalls.single.finished, isNull);

    await library.close();
  });

  testWidgets('finished book is excluded from Continue listening rail',
      (tester) async {
    // Seed two books: one normal (in-progress), one finished.
    final library = DriftLocalLibrary(
        LibraryDatabase(NativeDatabase.memory()), InMemoryFileStore(),
        root: '/t');

    await library.upsertBookMeta(
        bookId: 'active',
        title: 'Active Book',
        author: 'Author A',
        series: '',
        seriesPosition: null);

    await library.upsertBookMeta(
        bookId: 'done',
        title: 'Finished Book',
        author: 'Author A',
        series: '',
        seriesPosition: null);

    // Both have lastPlayedAt so both would appear in Continue without the
    // finished filter.
    await library.markPlayed('active', '2026-06-20T10:00:00Z');
    await library.recordChapter('active', 'u1', 'fp1', 'audio.mp3');
    await library.markPlayed('done', '2026-06-20T11:00:00Z');
    await library.recordChapter('done', 'u1', 'fp1', 'audio.mp3');

    // Mark the second book finished via the sync-state path (mirrors Task 2).
    await library.setBookSyncState('done',
        finished: true, hidden: false);

    final rt = await _buildTestRuntime(library);
    addTearDown(rt.dispose);

    await tester.pumpWidget(MaterialApp(
      home: LibraryHomeScreen(
        runtime: rt,
        server: _server,
        onUnpair: () async {},
      ),
    ));
    await tester.pumpAndSettle();

    // The finished book must NOT appear in the Continue rail.
    expect(find.byKey(const Key('continue-done')), findsNothing);

    // The active book IS in the rail.
    expect(find.byKey(const Key('continue-active')), findsOneWidget);

    await library.close();
  });

  testWidgets('offline shelf lists a downloaded book and omits a metadata-only one (#5348)',
      (tester) async {
    final library = DriftLocalLibrary(
        LibraryDatabase(NativeDatabase.memory()), InMemoryFileStore(),
        root: '/t');
    await library.upsertBookMeta(
        bookId: 'b-local',
        title: 'Local Book',
        author: 'Author A',
        series: '',
        seriesPosition: null);
    await library.recordChapter('b-local', 'u1', 'fp1', 'audio.mp3');
    await library.upsertBookMeta(
        bookId: 'b-meta',
        title: 'Meta Only',
        author: 'Author A',
        series: '',
        seriesPosition: null);

    final rt = await _buildTestRuntime(library);
    addTearDown(rt.dispose);

    await tester.pumpWidget(MaterialApp(
      home: LibraryHomeScreen(
        runtime: rt,
        server: _server,
        onUnpair: () async {},
      ),
    ));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('book-b-local')), findsOneWidget);
    expect(find.byKey(const Key('book-b-meta')), findsNothing);

    await library.close();
  });

  testWidgets('wide surface renders cover grid tiles', (tester) async {
    tester.view.physicalSize = const Size(1000, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    const books = [
      LibraryBook(
        bookId: 'b1',
        title: 'Book One',
        author: 'Author A',
        series: '',
        seriesPosition: null,
        downloadState: BookDownloadState.downloaded,
      ),
    ];

    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: LibraryPane(
          books: books,
          continueBooks: const [],
          covers: const {},
          progress: const {},
          totalSec: const {},
          listened: const {},
          collapsedKeys: const {},
          query: '',
          loading: false,
          error: null,
          currentBookId: null,
          onQueryChanged: (_) {},
          onToggleCollapse: (_) {},
          onSelect: (_, _) {},
          onDownload: (_) async {},
          onRemoveDownload: (_) async {},
          onRemoveFromShelf: (_) async {},
        ),
      ),
    ));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('library-grid')), findsOneWidget);
  });

  // Regression: the cover-forward grid ran flush to the pane edges on tablet
  // (medium/expanded) because the ListTile path's implicit 16-dp gutter was
  // gone and nothing replaced it — cover art touched the screen edge.
  testWidgets('wide surface insets library content from the pane edges',
      (tester) async {
    tester.view.physicalSize = const Size(1000, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    const books = [
      LibraryBook(
        bookId: 'b1',
        title: 'Book One',
        author: 'Author A',
        series: '',
        seriesPosition: null,
        downloadState: BookDownloadState.downloaded,
      ),
    ];

    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: LibraryPane(
          books: books,
          continueBooks: const [],
          covers: const {},
          progress: const {},
          totalSec: const {},
          listened: const {},
          collapsedKeys: const {},
          query: '',
          loading: false,
          error: null,
          currentBookId: null,
          onQueryChanged: (_) {},
          onToggleCollapse: (_) {},
          onSelect: (_, _) {},
          onDownload: (_) async {},
          onRemoveDownload: (_) async {},
          onRemoveFromShelf: (_) async {},
        ),
      ),
    ));
    await tester.pumpAndSettle();

    final listView = tester.widget<ListView>(find.ancestor(
      of: find.byKey(const Key('library-grid')),
      matching: find.byType(ListView),
    ));
    final pad = listView.padding?.resolve(TextDirection.ltr);
    expect(pad, isNotNull, reason: 'tablet library list needs a page gutter');
    expect(pad!.left, greaterThan(0));
    expect(pad.right, greaterThan(0));
  });

  // The phone (compact) path uses ListTiles, whose own contentPadding supplies
  // the gutter — the list itself must NOT add a horizontal inset there, or the
  // rows double-indent.
  testWidgets('compact surface keeps the library list flush (ListTile gutter)',
      (tester) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    const books = [
      LibraryBook(
        bookId: 'b1',
        title: 'Book One',
        author: 'Author A',
        series: '',
        seriesPosition: null,
        downloadState: BookDownloadState.downloaded,
      ),
    ];

    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: LibraryPane(
          books: books,
          continueBooks: const [],
          covers: const {},
          progress: const {},
          totalSec: const {},
          listened: const {},
          collapsedKeys: const {},
          query: '',
          loading: false,
          error: null,
          currentBookId: null,
          onQueryChanged: (_) {},
          onToggleCollapse: (_) {},
          onSelect: (_, _) {},
          onDownload: (_) async {},
          onRemoveDownload: (_) async {},
          onRemoveFromShelf: (_) async {},
        ),
      ),
    ));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('library-grid')), findsNothing);
    final listView = tester.widget<ListView>(find.ancestor(
      of: find.byKey(const Key('book-b1')),
      matching: find.byType(ListView),
    ));
    final pad = listView.padding?.resolve(TextDirection.ltr) ?? EdgeInsets.zero;
    expect(pad.left, 0);
    expect(pad.right, 0);
  });
}
