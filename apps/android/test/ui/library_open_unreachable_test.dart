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
import 'package:castwright/src/demo/demo_audio_engine.dart';
import 'package:castwright/src/demo/demo_http_send.dart';
import 'package:castwright/src/domain/app_settings.dart';
import 'package:castwright/src/domain/paired_server.dart';
import 'package:castwright/src/domain/sleep_timer.dart';
import 'package:castwright/src/ui/library_home_screen.dart';
import 'package:castwright/src/ui/player_screen.dart';
import 'package:drift/native.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

// #5325: a book that cannot open (server unreachable, nothing on the phone)
// says so instead of doing nothing or opening a player with a raw exception.

const _message =
    'To play this book, connect to your server or download the book first.';

const _server = PairedServer(
    url: 'https://studio.local:8443', token: 'demo-token', caFingerprint: 'f');

class _NoopProgressApi implements ListenProgressApi {
  @override
  Future<RemoteProgress?> getListenProgress(String bookId) async => null;
  @override
  Future<void> putListenProgress(String bookId,
      {required int chapterId,
      required double currentSec,
      required String listenedAt}) async {}
}

void _surface(WidgetTester tester) {
  tester.view.physicalSize = const Size(500, 2400);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

/// Index served; [failDetailFor]'s per-book detail answers 503. [delayDetailFor]'s
/// per-book detail request waits [detailDelay] first (a slow or unreachable server).
HttpSend _send(
    {required bool offline,
    String? failDetailFor,
    String? delayDetailFor,
    Duration? detailDelay}) {
  final inner = demoHttpSend(offline: offline);
  return (String method, Uri url, Map<String, String> headers) async {
    if (detailDelay != null &&
        url.path == '/api/library/sync-manifest' &&
        url.queryParameters['bookId'] == delayDetailFor) {
      await Future<void>.delayed(detailDelay);
    }
    if (failDetailFor != null &&
        url.path == '/api/library/sync-manifest' &&
        url.queryParameters['bookId'] == failDetailFor) {
      return const HttpResult(503, '');
    }
    return inner(method, url, headers);
  };
}

Future<CompanionRuntime> _runtime(DriftLocalLibrary library, HttpSend send,
    InMemoryFileStore fs) async {
  const connection = Connection(server: _server, caPem: 'demo-placeholder-ca-pem');
  final api = ApiClient(connection, send: send);
  final sync = SyncController(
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
  final thumbnails = ThumbnailCache(
    fs: fs,
    store: library,
    fetch: (bookId) async => throw StateError('no cover in test'),
    root: '/t',
  );
  return CompanionRuntime.forDemo(
    api: api,
    library: library,
    sync: sync,
    player: player,
    thumbnails: thumbnails,
    settingsStore: SettingsStore(fs, path: '/t/settings.json'),
    settings: AppSettings.defaults,
    resumeSync: ResumeSyncService(
      progressApi: _NoopProgressApi(),
      playbackStore: library,
      chapterIdResolver: (bookId, uuid) async => null,
    ),
    sleepTimer: SleepTimer(onExpire: () {}),
  );
}

DriftLocalLibrary _library(InMemoryFileStore fs) => DriftLocalLibrary(
    LibraryDatabase(NativeDatabase.memory()), fs,
    root: '/t');

/// A downloaded book: metadata plus one chapter whose file is on disk.
Future<void> _seedDownloaded(DriftLocalLibrary library, InMemoryFileStore fs,
    String bookId) async {
  await library.upsertBookMeta(
      bookId: bookId,
      title: 'Local Book',
      author: 'Author A',
      series: '',
      seriesPosition: null);
  await library.recordChapterMeta(
      bookId: bookId,
      uuid: 'u-$bookId',
      chapterId: 1,
      title: 'One',
      fingerprint: 'fp1',
      urlSuffix: 'audio.mp3',
      durationSec: 60);
  await fs.writeBytes(
      library.audioPath(bookId, 'u-$bookId', 'audio.mp3'), [1, 2, 3]);
}

Future<void> _pumpHome(WidgetTester tester, CompanionRuntime rt) async {
  await tester.pumpWidget(MaterialApp(
    home: LibraryHomeScreen(runtime: rt, server: _server, onUnpair: () async {}),
  ));
  await tester.pumpAndSettle();
}

Future<void> _tap(WidgetTester tester, Key key) async {
  final target = find.byKey(key);
  await tester.ensureVisible(target);
  await tester.tap(target);
  // Bounded frames: an open player never fully settles.
  for (var i = 0; i < 20; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

void _expectRefused(WidgetTester tester, CompanionRuntime rt) {
  final snack = find.byKey(const Key('book-unavailable'));
  expect(snack, findsOneWidget);
  expect(find.text(_message), findsOneWidget);
  expect(find.byType(PlayerScreen), findsNothing);
  expect(rt.player.currentBookId, isNull);
}

// As in demo_mode_chrome_test.dart, these tests do NOT call `rt.dispose()`.
void main() {
  testWidgets('(a) Not downloaded, detail unreachable, Stream over LAN on',
      (tester) async {
    _surface(tester);
    final fs = InMemoryFileStore();
    final rt = await _runtime(
        _library(fs), _send(offline: false, failDetailFor: 'hollow-tide-3'), fs);
    await rt.updateSettings(rt.settings.copyWith(streamOverLan: true));
    await _pumpHome(tester, rt);

    await _tap(tester, const Key('book-hollow-tide-3'));

    _expectRefused(tester, rt);
  });

  testWidgets('(b) offline, played book with no chapters, via its shelf card',
      (tester) async {
    _surface(tester);
    final fs = InMemoryFileStore();
    final library = _library(fs);
    await library.upsertBookMeta(
        bookId: 'b-meta',
        title: 'Meta Only',
        author: 'Author B',
        series: '',
        seriesPosition: null);
    await library.markPlayed('b-meta', '2026-06-20T12:00:00Z');
    await _seedDownloaded(library, fs, 'b-local');
    final rt = await _runtime(library, _send(offline: true), fs);
    await _pumpHome(tester, rt);

    await _tap(tester, const Key('continue-b-meta'));

    _expectRefused(tester, rt);
  });

  testWidgets('(c) control: offline, a downloaded book still opens',
      (tester) async {
    _surface(tester);
    final fs = InMemoryFileStore();
    final library = _library(fs);
    await _seedDownloaded(library, fs, 'b-local');
    final rt = await _runtime(library, _send(offline: true), fs);
    await _pumpHome(tester, rt);

    await _tap(tester, const Key('book-b-local'));

    expect(find.byType(PlayerScreen), findsOneWidget);
    expect(find.byKey(const Key('book-unavailable')), findsNothing);
  });

  testWidgets('(d) control: Not downloaded, detail reachable, Stream over LAN on',
      (tester) async {
    _surface(tester);
    final fs = InMemoryFileStore();
    final rt = await _runtime(_library(fs), _send(offline: false), fs);
    await rt.updateSettings(rt.settings.copyWith(streamOverLan: true));
    await _pumpHome(tester, rt);

    await _tap(tester, const Key('book-hollow-tide-3'));

    expect(find.byType(PlayerScreen), findsOneWidget);
    expect(find.byKey(const Key('book-unavailable')), findsNothing);
  });

  testWidgets('(e) offline, slow detail: a downloaded book opens at once, once',
      (tester) async {
    _surface(tester);
    final fs = InMemoryFileStore();
    final library = _library(fs);
    await _seedDownloaded(library, fs, 'b-local');
    final rt = await _runtime(
        library,
        _send(
            offline: true,
            delayDetailFor: 'b-local',
            detailDelay: const Duration(seconds: 3)),
        fs);
    await _pumpHome(tester, rt);

    final target = find.byKey(const Key('book-b-local'));
    await tester.ensureVisible(target);
    await tester.tap(target);
    for (var i = 0; i < 5; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
    // The tap must not wait on the unreachable server.
    expect(find.byType(PlayerScreen), findsOneWidget);
    await tester.tap(target, warnIfMissed: false);
    for (var i = 0; i < 80; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }

    expect(find.byType(PlayerScreen, skipOffstage: false), findsOneWidget);
    expect(find.byKey(const Key('book-unavailable')), findsNothing);
  });

  testWidgets('(f) a second tap while the detail check is in flight is ignored',
      (tester) async {
    _surface(tester);
    final fs = InMemoryFileStore();
    final rt = await _runtime(_library(fs),
        _send(
            offline: false,
            delayDetailFor: 'hollow-tide-3',
            detailDelay: const Duration(seconds: 3)), fs);
    await rt.updateSettings(rt.settings.copyWith(streamOverLan: true));
    await _pumpHome(tester, rt);

    final target = find.byKey(const Key('book-hollow-tide-3'));
    await tester.ensureVisible(target);
    await tester.tap(target);
    await tester.pump(const Duration(milliseconds: 500));
    await tester.tap(target);
    for (var i = 0; i < 80; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }

    expect(find.byType(PlayerScreen, skipOffstage: false), findsOneWidget);
  });
}
