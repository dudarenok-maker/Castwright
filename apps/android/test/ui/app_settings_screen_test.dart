import 'package:castwright/src/data/companion_runtime.dart';
import 'package:castwright/src/data/file_store.dart';
import 'package:castwright/src/demo/demo_runtime.dart';
import 'package:castwright/src/domain/paired_server.dart';
import 'package:castwright/src/domain/skip_behavior.dart';
import 'package:castwright/src/ui/app_settings_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

const _server = PairedServer(
    url: 'https://demo.local', token: 't', caFingerprint: 'demo-fingerprint');

const _streamSwitch = Key('stream-over-lan');
const _autoDeleteSwitch = Key('auto-delete-finished');
const _skipChapterSwitch = Key('skip-chapter-mode');

// The un-metered Wi-Fi switch carries no Key; locate it by its title.
final _unmeteredSwitch =
    find.widgetWithText(SwitchListTile, 'Only on un-metered Wi-Fi');

/// Enlarge the test surface so lazy-ListView tiles below the fold mount.
void _bigSurface(WidgetTester tester) {
  tester.view.physicalSize = const Size(1200, 2400);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
}

// As in demo_mode_chrome_test.dart, these tests do NOT call `rt.dispose()`.
Future<CompanionRuntime> _pumpSettings(WidgetTester tester) async {
  _bigSurface(tester);
  final rt = await buildDemoRuntime(fs: InMemoryFileStore(), coversDir: '/covers');
  await tester.pumpWidget(MaterialApp(
    home: AppSettingsScreen(
        runtime: rt,
        server: _server,
        onUnpair: () async {},
        onLibraryCleared: () {}),
  ));
  await tester.pumpAndSettle();
  return rt;
}

bool _switchValue(WidgetTester tester, [Key key = _streamSwitch]) =>
    tester.widget<SwitchListTile>(find.byKey(key)).value;

bool _unmeteredValue(WidgetTester tester) =>
    tester.widget<SwitchListTile>(_unmeteredSwitch).value;

void main() {
  testWidgets('Sync & downloads shows the Stream over LAN switch, off by default',
      (tester) async {
    final rt = await _pumpSettings(tester);

    expect(find.byKey(_streamSwitch), findsOneWidget);
    expect(
        find.descendant(
            of: find.byKey(_streamSwitch),
            matching: find.text('Stream over LAN')),
        findsOneWidget);
    expect(rt.settings.streamOverLan, isFalse);
    expect(_switchValue(tester), isFalse);

    // Placed in the "Sync & downloads" group: below its header, above the next
    // group's header.
    final y = tester.getTopLeft(find.byKey(_streamSwitch)).dy;
    expect(y, greaterThan(tester.getTopLeft(find.text('Sync & downloads')).dy));
    expect(y, lessThan(tester.getTopLeft(find.text('Paired since')).dy));
  });

  testWidgets('tapping the switch turns streaming on, persists it, and off again',
      (tester) async {
    final rt = await _pumpSettings(tester);

    await tester.tap(find.byKey(_streamSwitch));
    await tester.pumpAndSettle();

    expect(rt.settings.streamOverLan, isTrue);
    expect(_switchValue(tester), isTrue);
    expect((await rt.settingsStore.load()).streamOverLan, isTrue);

    await tester.tap(find.byKey(_streamSwitch));
    await tester.pumpAndSettle();

    expect(rt.settings.streamOverLan, isFalse);
    expect(_switchValue(tester), isFalse);
    expect((await rt.settingsStore.load()).streamOverLan, isFalse);
  });

  testWidgets('flipping the switch leaves the neighbouring settings untouched',
      (tester) async {
    final rt = await _pumpSettings(tester);
    final before = rt.settings;

    await tester.tap(find.byKey(_streamSwitch));
    await tester.pumpAndSettle();

    expect(rt.settings.unmeteredWifiOnly, before.unmeteredWifiOnly);
    expect(rt.settings.autoSyncOnReconnect, before.autoSyncOnReconnect);
    expect(rt.settings.autoDownloadInProgress, before.autoDownloadInProgress);
  });

  testWidgets('Sync & downloads shows Auto-delete finished chapters, off by default',
      (tester) async {
    final rt = await _pumpSettings(tester);

    expect(find.byKey(_autoDeleteSwitch), findsOneWidget);
    expect(
        find.descendant(
            of: find.byKey(_autoDeleteSwitch),
            matching: find.text('Auto-delete finished chapters')),
        findsOneWidget);
    expect(rt.settings.autoDeleteFinished, isFalse);
    expect(_switchValue(tester, _autoDeleteSwitch), isFalse);

    final y = tester.getTopLeft(find.byKey(_autoDeleteSwitch)).dy;
    expect(y, greaterThan(tester.getTopLeft(find.text('Sync & downloads')).dy));
    expect(y, lessThan(tester.getTopLeft(find.text('Paired since')).dy));
  });

  testWidgets('tapping auto-delete turns it on, persists it, and off again',
      (tester) async {
    final rt = await _pumpSettings(tester);

    await tester.tap(find.byKey(_autoDeleteSwitch));
    await tester.pumpAndSettle();

    expect(rt.settings.autoDeleteFinished, isTrue);
    expect(_switchValue(tester, _autoDeleteSwitch), isTrue);
    expect((await rt.settingsStore.load()).autoDeleteFinished, isTrue);

    await tester.tap(find.byKey(_autoDeleteSwitch));
    await tester.pumpAndSettle();

    expect(rt.settings.autoDeleteFinished, isFalse);
    expect(_switchValue(tester, _autoDeleteSwitch), isFalse);
    expect((await rt.settingsStore.load()).autoDeleteFinished, isFalse);
  });

  testWidgets('flipping auto-delete leaves the neighbouring settings untouched',
      (tester) async {
    final rt = await _pumpSettings(tester);
    final before = rt.settings;

    await tester.tap(find.byKey(_autoDeleteSwitch));
    await tester.pumpAndSettle();

    expect(rt.settings.unmeteredWifiOnly, before.unmeteredWifiOnly);
    expect(rt.settings.autoSyncOnReconnect, before.autoSyncOnReconnect);
    expect(rt.settings.autoDownloadInProgress, before.autoDownloadInProgress);
    expect(rt.settings.streamOverLan, before.streamOverLan);
  });

  testWidgets('Playback shows Skip buttons change chapter, off (seek) by default',
      (tester) async {
    final rt = await _pumpSettings(tester);

    expect(find.byKey(_skipChapterSwitch), findsOneWidget);
    expect(
        find.descendant(
            of: find.byKey(_skipChapterSwitch),
            matching: find.text('Skip buttons change chapter')),
        findsOneWidget);
    expect(rt.settings.skipButtonBehavior, SkipButtonBehavior.seek);
    expect(_switchValue(tester, _skipChapterSwitch), isFalse);
  });

  testWidgets('tapping skip-chapter switches to chapter, persists it, and back to seek',
      (tester) async {
    final rt = await _pumpSettings(tester);

    await tester.tap(find.byKey(_skipChapterSwitch));
    await tester.pumpAndSettle();

    expect(rt.settings.skipButtonBehavior, SkipButtonBehavior.chapter);
    expect(_switchValue(tester, _skipChapterSwitch), isTrue);
    expect((await rt.settingsStore.load()).skipButtonBehavior,
        SkipButtonBehavior.chapter);

    await tester.tap(find.byKey(_skipChapterSwitch));
    await tester.pumpAndSettle();

    expect(rt.settings.skipButtonBehavior, SkipButtonBehavior.seek);
    expect(_switchValue(tester, _skipChapterSwitch), isFalse);
    expect((await rt.settingsStore.load()).skipButtonBehavior,
        SkipButtonBehavior.seek);
  });

  testWidgets('flipping skip-chapter leaves the neighbouring settings untouched',
      (tester) async {
    final rt = await _pumpSettings(tester);
    final before = rt.settings;

    await tester.tap(find.byKey(_skipChapterSwitch));
    await tester.pumpAndSettle();

    expect(rt.settings.skipForwardSeconds, before.skipForwardSeconds);
    expect(rt.settings.skipBackwardSeconds, before.skipBackwardSeconds);
    expect(rt.settings.unmeteredWifiOnly, before.unmeteredWifiOnly);
    expect(rt.settings.autoSyncOnReconnect, before.autoSyncOnReconnect);
    expect(rt.settings.streamOverLan, before.streamOverLan);
    expect(rt.settings.autoDeleteFinished, before.autoDeleteFinished);
  });

  testWidgets('Sync & downloads shows Only on un-metered Wi-Fi, on by default',
      (tester) async {
    final rt = await _pumpSettings(tester);

    expect(_unmeteredSwitch, findsOneWidget);
    expect(rt.settings.unmeteredWifiOnly, isTrue);
    expect(_unmeteredValue(tester), isTrue);

    final y = tester.getTopLeft(_unmeteredSwitch).dy;
    expect(y, greaterThan(tester.getTopLeft(find.text('Sync & downloads')).dy));
    expect(y, lessThan(tester.getTopLeft(find.text('Paired since')).dy));
  });

  testWidgets('tapping un-metered Wi-Fi turns it off, persists it, and on again',
      (tester) async {
    final rt = await _pumpSettings(tester);

    await tester.tap(_unmeteredSwitch);
    await tester.pumpAndSettle();

    expect(rt.settings.unmeteredWifiOnly, isFalse);
    expect(_unmeteredValue(tester), isFalse);
    expect((await rt.settingsStore.load()).unmeteredWifiOnly, isFalse);

    await tester.tap(_unmeteredSwitch);
    await tester.pumpAndSettle();

    expect(rt.settings.unmeteredWifiOnly, isTrue);
    expect(_unmeteredValue(tester), isTrue);
    expect((await rt.settingsStore.load()).unmeteredWifiOnly, isTrue);
  });

  testWidgets('flipping un-metered Wi-Fi leaves the neighbouring settings untouched',
      (tester) async {
    final rt = await _pumpSettings(tester);
    final before = rt.settings;

    await tester.tap(_unmeteredSwitch);
    await tester.pumpAndSettle();

    expect(rt.settings.skipButtonBehavior, before.skipButtonBehavior);
    expect(rt.settings.autoSyncOnReconnect, before.autoSyncOnReconnect);
    expect(rt.settings.autoDownloadInProgress, before.autoDownloadInProgress);
    expect(rt.settings.streamOverLan, before.streamOverLan);
    expect(rt.settings.autoDeleteFinished, before.autoDeleteFinished);
  });
}
