import 'dart:async';

import 'package:castwright/main.dart';
import 'package:castwright/src/data/companion_audio_handler.dart';
import 'package:castwright/src/data/file_store.dart';
import 'package:castwright/src/data/pairing_service.dart';
import 'package:castwright/src/data/pairing_store.dart';
import 'package:castwright/src/demo/demo_audio_engine.dart';
import 'package:castwright/src/demo/demo_runtime.dart';
import 'package:castwright/src/domain/paired_server.dart';
import 'package:castwright/src/ui/library_home_screen.dart';
import 'package:castwright/src/ui/pairing_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

// #5608 (owner decision, 2026-12-12): a pairing link that arrives while the
// app is finishing a pair (the pairing screen has popped, `_retireRuntime` /
// `_boot` are still running, `_pairingOpen` is still true) is DROPPED. The
// device is already paired and the user can re-scan. These tests pin that.

class _MemStore implements PairingStore {
  _MemStore({bool paired = true}) {
    if (paired) {
      server = const PairedServer(
          url: 'https://192.168.1.5:8443', token: 'old', caFingerprint: 'f');
      caPem = 'pem';
    }
  }
  PairedServer? server;
  String? caPem;
  @override
  Future<PairedServer?> load() async => server;
  @override
  Future<String?> loadCaPem() async => caPem;
  @override
  Future<void> save(PairedServer s) async => server = s;
  @override
  Future<void> saveCaPem(String pem) async => caPem = pem;
  @override
  Future<void> clear() async {
    server = null;
    caPem = null;
  }
}

String _fieldText(WidgetTester tester, String key) =>
    tester.widget<TextField>(find.byKey(Key(key))).controller!.text;

const _linkA =
    'https://www.castwright.ai/pair?h=192.168.1.5:8443&c=K7QF3M2P&f=J4XQ2A7BWZ9K3M5R';
const _linkB =
    'https://www.castwright.ai/pair?h=192.168.1.9:8443&c=ZZZZZZZZ&f=1CR5AYMZRKMGWCTR';

class _Harness {
  final store = _MemStore();
  final links = StreamController<Uri>();
  final gate = Completer<void>();
  int factoryCalls = 0;
  void Function()? repairNeeded; // the newest runtime's 401 hook

  Widget app() => AudiobookCompanionApp(
        store: store,
        service: PairingService(
          fetchCa: (_) async => 'pem',
          verifyTag: (_, _) => true,
          redeem: (_, _, _) async =>
              const RedeemResult(token: 'new-token', caFingerprint: 'f'),
        ),
        deepLinks: links.stream,
        runtimeFactory: (Connection c,
            {CompanionAudioHandler? handler,
            void Function()? onRepairNeeded}) async {
          factoryCalls++;
          repairNeeded = onRepairNeeded;
          // The first boot returns at once; the post-pair boot waits here.
          if (factoryCalls == 2) await gate.future;
          return buildDemoRuntime(
              fs: InMemoryFileStore(),
              root: '/t',
              engine: DemoAudioEngine());
        },
      );
}

Future<void> _settleAsync(WidgetTester tester) async {
  await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 200)));
  await tester.pumpAndSettle();
}

/// Boot paired, open a pre-filled pairing screen from [_linkA], pair, and
/// return with the second `runtimeFactory` call parked on the gate: the
/// pairing screen has popped, `_pairingOpen` is still true.
Future<_Harness> _reachHeldBoot(WidgetTester tester) async {
  final h = _Harness();
  addTearDown(h.links.close);
  await tester.pumpWidget(h.app());
  await _settleAsync(tester);
  expect(h.factoryCalls, 1);

  h.links.add(Uri.parse(_linkA));
  await tester.pumpAndSettle();
  await tester.tap(find.text('Pair'));
  // Redeem is async; the boot spinner never settles, so pump by hand.
  for (var i = 0; i < 20 && h.factoryCalls < 2; i++) {
    await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 50)));
    await tester.pump(const Duration(milliseconds: 100));
  }
  await tester.pump(const Duration(seconds: 1));
  expect(h.factoryCalls, 2, reason: 'the post-pair boot is waiting');
  expect(find.byType(PairingScreen, skipOffstage: false), findsNothing,
      reason: 'the pairing screen has already popped');
  return h;
}

Future<void> _finishBoot(WidgetTester tester, _Harness h) async {
  h.gate.complete();
  await _settleAsync(tester);
}

void main() {
  testWidgets('a link during the post-pair boot is dropped', (tester) async {
    final h = await _reachHeldBoot(tester);

    h.links.add(Uri.parse(_linkB));
    await tester.pump();
    await _finishBoot(tester, h);

    expect(find.byType(PairingScreen, skipOffstage: false), findsNothing);
    expect(find.byKey(const Key('pair-host-banner')), findsNothing);
    expect(h.store.server!.token, 'new-token',
        reason: 'the pair stands; no second pair ran');
    expect(h.factoryCalls, 2);
    expect(find.byType(LibraryHomeScreen), findsOneWidget);
  });

  // The paired home has no "Pair a device" button, so the plain (no-link)
  // entry point is the runtime's 401 repair hook, `onRepairNeeded`.
  testWidgets('the dropped link does not leak into the next pairing screen',
      (tester) async {
    final h = await _reachHeldBoot(tester);

    h.links.add(Uri.parse(_linkB));
    await tester.pump();
    await _finishBoot(tester, h);

    h.repairNeeded!(); // _openPairing() with no link
    await tester.pumpAndSettle();

    expect(find.byType(PairingScreen, skipOffstage: false), findsOneWidget);
    expect(_fieldText(tester, 'field-host'), '');
    expect(_fieldText(tester, 'field-code'), '');
    expect(find.byKey(const Key('pair-host-banner')), findsNothing);
  });

  testWidgets('control: after the boot, a link opens the screen pre-filled',
      (tester) async {
    final h = await _reachHeldBoot(tester);
    await _finishBoot(tester, h);

    h.links.add(Uri.parse(_linkB));
    await tester.pumpAndSettle();

    expect(_fieldText(tester, 'field-host'), '192.168.1.9:8443');
    expect(find.byKey(const Key('pair-host-banner')), findsOneWidget);
  });

  // The other window: the link arrives while the pair request is in flight,
  // so the pairing screen holds it; the pair then succeeds and the held link
  // is dropped: the successful pair pops the screen, and `_openPairing`
  // reseeds `_incomingQr` before the next push (test (b) pins the reseed).
  testWidgets('a link held during an in-flight pair that succeeds is dropped',
      (tester) async {
    final store = _MemStore(paired: false);
    final links = StreamController<Uri>();
    addTearDown(links.close);
    final redeem = Completer<RedeemResult>();
    await tester.pumpWidget(AudiobookCompanionApp(
      store: store,
      service: PairingService(
        fetchCa: (_) async => 'pem',
        verifyTag: (_, _) => true,
        redeem: (_, _, _) => redeem.future,
      ),
      deepLinks: links.stream,
      runtimeFactory: (Connection c,
              {CompanionAudioHandler? handler,
              void Function()? onRepairNeeded}) async =>
          buildDemoRuntime(
              fs: InMemoryFileStore(),
              root: '/t',
              engine: DemoAudioEngine()),
    ));
    await _settleAsync(tester);

    links.add(Uri.parse(_linkA));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Pair'));
    await tester.pump();
    expect(find.text('Pairing…'), findsOneWidget);

    links.add(Uri.parse(_linkB));
    await tester.pump();
    // The form stays fixed under the request.
    expect(_fieldText(tester, 'field-host'), '192.168.1.5:8443');

    redeem.complete(const RedeemResult(token: 'tok', caFingerprint: 'f'));
    await _settleAsync(tester);

    expect(find.byType(PairingScreen, skipOffstage: false), findsNothing);
    expect(find.byKey(const Key('pair-host-banner')), findsNothing);
    expect(store.server!.token, 'tok');
    expect(store.server!.url, contains('192.168.1.5'),
        reason: 'the pair stands; B never re-paired');
    expect(find.byType(LibraryHomeScreen), findsOneWidget);
  });
}
