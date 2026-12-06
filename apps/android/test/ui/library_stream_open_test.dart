import 'package:castwright/src/data/file_store.dart';
import 'package:castwright/src/demo/demo_runtime.dart';
import 'package:castwright/src/domain/library_tree.dart';
import 'package:castwright/src/domain/paired_server.dart';
import 'package:castwright/src/ui/library_home_screen.dart';
import 'package:castwright/src/ui/library_pane.dart';
import 'package:castwright/src/ui/player_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

// app-10 / #5325: a Not downloaded book's tile opens into the player when
// Stream over LAN is on, in both the phone list and the tablet grid.

const _server = PairedServer(
    url: 'https://demo.local', token: 't', caFingerprint: 'demo-fingerprint');

LibraryBook _book(BookDownloadState state) => LibraryBook(
      bookId: 'b1',
      title: 'Book One',
      author: 'Author A',
      series: '',
      seriesPosition: null,
      downloadState: state,
    );

void _surface(WidgetTester tester, Size size) {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

/// Pumps a bare [LibraryPane]; returns the list that records onSelect calls.
Future<List<(String, String)>> _pumpPane(
  WidgetTester tester, {
  required BookDownloadState state,
  bool? streamOverLan,
}) async {
  final selected = <(String, String)>[];
  await tester.pumpWidget(MaterialApp(
    home: Scaffold(
      body: streamOverLan == null
          ? LibraryPane(
              books: [_book(state)],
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
              onSelect: (id, title) => selected.add((id, title)),
              onDownload: (_) async {},
              onRemoveDownload: (_) async {},
              onRemoveFromShelf: (_) async {},
            )
          : LibraryPane(
              books: [_book(state)],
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
              onSelect: (id, title) => selected.add((id, title)),
              onDownload: (_) async {},
              onRemoveDownload: (_) async {},
              onRemoveFromShelf: (_) async {},
              streamOverLan: streamOverLan,
            ),
    ),
  ));
  // A downloading tile shows an indeterminate spinner that never settles.
  await tester.pump(const Duration(milliseconds: 300));
  return selected;
}

void _paneChecks(Size size, {required bool grid}) {
  Future<List<(String, String)>> pump(
    WidgetTester tester,
    BookDownloadState state,
    bool? stream,
  ) async {
    _surface(tester, size);
    final selected =
        await _pumpPane(tester, state: state, streamOverLan: stream);
    expect(find.byKey(const Key('library-grid')),
        grid ? findsOneWidget : findsNothing);
    await tester.tap(find.byKey(const Key('book-b1')));
    await tester.pump();
    return selected;
  }

  final shape = grid ? 'grid' : 'list';

  testWidgets('$shape: Not downloaded opens with Stream over LAN on',
      (tester) async {
    final selected =
        await pump(tester, BookDownloadState.notDownloaded, true);
    expect(selected, [('b1', 'Book One')]);
  });

  testWidgets('$shape: Not downloaded stays inert with Stream over LAN off',
      (tester) async {
    final selected =
        await pump(tester, BookDownloadState.notDownloaded, false);
    expect(selected, isEmpty);
  });

  testWidgets('$shape: Not downloaded stays inert when the flag is omitted',
      (tester) async {
    final selected =
        await pump(tester, BookDownloadState.notDownloaded, null);
    expect(selected, isEmpty);
  });

  testWidgets('$shape: a downloading book stays inert even with streaming on',
      (tester) async {
    final selected = await pump(tester, BookDownloadState.downloading, true);
    expect(selected, isEmpty);
  });

  testWidgets('$shape: a downloaded book still opens with streaming off',
      (tester) async {
    final selected = await pump(tester, BookDownloadState.downloaded, false);
    expect(selected, [('b1', 'Book One')]);
  });
}

Future<void> _openHollowTide(WidgetTester tester) async {
  final tile = find.byKey(const Key('book-hollow-tide-3'));
  await tester.ensureVisible(tile);
  await tester.tap(tile);
  // Bounded frames: the open player never fully settles.
  for (var i = 0; i < 20; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

// As in demo_mode_chrome_test.dart, these tests do NOT call `rt.dispose()`.
void main() {
  group('LibraryPane list', () => _paneChecks(const Size(400, 800), grid: false));
  group('LibraryPane grid', () => _paneChecks(const Size(1000, 800), grid: true));

  testWidgets('home screen: switch on opens a Not downloaded book into the player',
      (tester) async {
    _surface(tester, const Size(500, 2400));
    final rt =
        await buildDemoRuntime(fs: InMemoryFileStore(), coversDir: '/covers');
    await rt.updateSettings(rt.settings.copyWith(streamOverLan: true));
    await tester.pumpWidget(MaterialApp(
      home: LibraryHomeScreen(
          runtime: rt, server: _server, onUnpair: () async {}),
    ));
    await tester.pumpAndSettle();

    await _openHollowTide(tester);

    expect(find.byType(PlayerScreen), findsOneWidget);
    final playlist = rt.sync.playlistFor('hollow-tide-3');
    expect(playlist, isNotEmpty);
    expect(playlist.every((e) => e.audioUrl != null), isTrue);
    expect(await rt.library.chaptersForBook('hollow-tide-3'), isEmpty);
  });

  testWidgets('home screen: switch off leaves the Not downloaded tile inert',
      (tester) async {
    _surface(tester, const Size(500, 2400));
    final rt =
        await buildDemoRuntime(fs: InMemoryFileStore(), coversDir: '/covers');
    await tester.pumpWidget(MaterialApp(
      home: LibraryHomeScreen(
          runtime: rt, server: _server, onUnpair: () async {}),
    ));
    await tester.pumpAndSettle();

    await _openHollowTide(tester);

    expect(find.byType(PlayerScreen), findsNothing);
  });

  testWidgets('home screen: turning the switch on in Settings takes effect on return',
      (tester) async {
    _surface(tester, const Size(500, 2400));
    final rt =
        await buildDemoRuntime(fs: InMemoryFileStore(), coversDir: '/covers');
    await tester.pumpWidget(MaterialApp(
      home: LibraryHomeScreen(
          runtime: rt, server: _server, onUnpair: () async {}),
    ));
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('open-settings')));
    await tester.pumpAndSettle();
    final sw = find.byKey(const Key('stream-over-lan'));
    await tester.ensureVisible(sw);
    await tester.tap(sw);
    await tester.pumpAndSettle();
    expect(rt.settings.streamOverLan, isTrue);
    await tester.pageBack();
    await tester.pumpAndSettle();

    await _openHollowTide(tester);

    expect(find.byType(PlayerScreen), findsOneWidget);
  });
}
