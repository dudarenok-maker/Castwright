import 'dart:async';

import 'package:castwright/main.dart';
import 'package:castwright/src/data/pairing_service.dart';
import 'package:castwright/src/data/pairing_store.dart';
import 'package:castwright/src/domain/paired_server.dart';
import 'package:castwright/src/ui/pairing_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

// #5616: backing out of the pairing screen while a pair is in flight means
// "cancel": a pair that completes after the screen has gone is discarded.

class FakeStore implements PairingStore {
  PairedServer? saved;
  String? savedCaPem;

  /// When set, `save` waits on it so a test can hold the persist window open.
  Completer<void>? saveGate;
  @override
  Future<PairedServer?> load() async => saved;
  @override
  Future<void> save(PairedServer server) async {
    if (saveGate != null) await saveGate!.future;
    saved = server;
  }
  @override
  Future<void> clear() async => saved = null;
  @override
  Future<void> saveCaPem(String pem) async => savedCaPem = pem;
  @override
  Future<String?> loadCaPem() async => savedCaPem;
}

PairingService _service(Completer<RedeemResult> gate) => PairingService(
      fetchCa: (url) async => 'pem',
      verifyTag: (pem, tag) => true,
      redeem: (url, code, caPem) => gate.future,
    );

Future<void> _fillAndPair(WidgetTester tester) async {
  await tester.enterText(find.byKey(const Key('field-host')), '10.0.0.5:8443');
  await tester.enterText(find.byKey(const Key('field-code')), 'K7QF3M2P');
  await tester.enterText(find.byKey(const Key('field-fptag')), 'J4XQ2A7BWZ9K3M5R');
  await tester.tap(find.widgetWithText(FilledButton, 'Pair'));
  // The request is in flight; the busy spinner animates, so never settle here.
  await tester.pump();
}

void main() {
  PairedServer? pushed;
  var popped = false;

  Future<void> open(WidgetTester tester, PairingService service, PairingStore store) async {
    pushed = null;
    popped = false;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (ctx) => ElevatedButton(
              onPressed: () async {
                pushed = await Navigator.of(ctx).push<PairedServer>(
                  MaterialPageRoute(
                      builder: (_) => PairingScreen(service: service, store: store)),
                );
                popped = true;
              },
              child: const Text('open'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
  }

  testWidgets('(a) back-out mid-flight saves nothing', (tester) async {
    final store = FakeStore();
    final gate = Completer<RedeemResult>();
    await open(tester, _service(gate), store);
    await _fillAndPair(tester);

    await tester.pageBack();
    await tester.pumpAndSettle();
    expect(find.byType(PairingScreen), findsNothing);

    gate.complete(const RedeemResult(token: 'tok', caFingerprint: 'AB:CD'));
    await tester.pumpAndSettle();

    expect(store.saved, isNull);
    expect(store.savedCaPem, isNull);
  });

  testWidgets('(b) back-out mid-flight, then the pair fails: no exception',
      (tester) async {
    final store = FakeStore();
    final gate = Completer<RedeemResult>();
    await open(tester, _service(gate), store);
    await _fillAndPair(tester);

    await tester.pageBack();
    await tester.pumpAndSettle();

    gate.completeError(const RedeemRejected());
    await tester.pumpAndSettle();

    expect(tester.takeException(), isNull);
    expect(store.saved, isNull);
    expect(store.savedCaPem, isNull);
  });

  testWidgets('(c) staying on the screen still pairs and pops the result',
      (tester) async {
    final store = FakeStore();
    final gate = Completer<RedeemResult>();
    await open(tester, _service(gate), store);
    await _fillAndPair(tester);

    gate.complete(const RedeemResult(token: 'tok', caFingerprint: 'AB:CD'));
    await tester.pumpAndSettle();

    expect(store.saved, isNotNull);
    expect(store.saved!.url, 'https://10.0.0.5:8443');
    expect(popped, isTrue);
    expect(pushed, isNotNull);
    expect(pushed!.token, 'tok');
  });

  testWidgets('(d) whole app: home stays on its prior state after a back-out',
      (tester) async {
    final store = FakeStore();
    final gate = Completer<RedeemResult>();
    await tester.pumpWidget(
        AudiobookCompanionApp(store: store, service: _service(gate)));
    await tester.pumpAndSettle();

    await tester.tap(find.widgetWithText(FilledButton, 'Pair a device'));
    await tester.pumpAndSettle();
    await _fillAndPair(tester);

    await tester.pageBack();
    await tester.pumpAndSettle();

    gate.complete(const RedeemResult(token: 'tok', caFingerprint: 'AB:CD'));
    await tester.pumpAndSettle();

    expect(store.saved, isNull);
    expect(find.widgetWithText(FilledButton, 'Pair a device'), findsOneWidget);
  });

  testWidgets('(f) back during the persist window is ignored; the result still arrives',
      (tester) async {
    final store = FakeStore()..saveGate = Completer<void>();
    final gate = Completer<RedeemResult>();
    await open(tester, _service(gate), store);
    await _fillAndPair(tester);

    gate.complete(const RedeemResult(token: 'tok', caFingerprint: 'AB:CD'));
    await tester.pump();

    await tester.pageBack();
    await tester.pump();
    expect(find.byType(PairingScreen), findsOneWidget);

    store.saveGate!.complete();
    await tester.pumpAndSettle();

    expect(find.byType(PairingScreen), findsNothing);
    expect(popped, isTrue);
    expect(pushed, isNotNull);
    expect(pushed!.token, 'tok');
    expect(store.savedCaPem, isNotNull);
  });

  testWidgets('(h) after a failed pair, back works again', (tester) async {
    final store = FakeStore();
    final gate = Completer<RedeemResult>();
    await open(tester, _service(gate), store);
    await _fillAndPair(tester);

    gate.completeError(const RedeemRejected());
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('pair-error')), findsOneWidget);

    await tester.pageBack();
    await tester.pumpAndSettle();
    expect(find.byType(PairingScreen), findsNothing);
  });

  testWidgets('(i) a save that fails after the persist window opened re-enables back',
      (tester) async {
    final store = FakeStore()..saveGate = Completer<void>();
    final gate = Completer<RedeemResult>();
    await open(tester, _service(gate), store);
    await _fillAndPair(tester);

    gate.complete(const RedeemResult(token: 'tok', caFingerprint: 'AB:CD'));
    await tester.pump();

    store.saveGate!.completeError(const FormatException('disk full'));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('pair-error')), findsOneWidget);

    await tester.pageBack();
    await tester.pumpAndSettle();
    expect(find.byType(PairingScreen), findsNothing);
  });
}
