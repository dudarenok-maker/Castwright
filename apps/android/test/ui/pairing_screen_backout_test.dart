import 'dart:async';

import 'package:castwright/main.dart';
import 'package:castwright/src/data/pairing_service.dart';
import 'package:castwright/src/data/pairing_store.dart';
import 'package:castwright/src/domain/paired_server.dart';
import 'package:castwright/src/ui/pairing_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

// #5616: back is blocked for the whole pair request (system back and the app-bar
// arrow alike), so a user cannot leave while the desktop is redeeming the code.
// Once the request ends, success pops the result and failure re-enables back.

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

  testWidgets('(a) back mid-flight is blocked; the pair completes and returns its result',
      (tester) async {
    final store = FakeStore();
    final gate = Completer<RedeemResult>();
    await open(tester, _service(gate), store);
    await _fillAndPair(tester);

    await tester.pageBack();
    // Past the ~300 ms exit transition, so a route that did pop would be gone.
    await tester.pump(const Duration(milliseconds: 500));
    expect(find.byType(PairingScreen), findsOneWidget);
    expect(popped, isFalse);

    gate.complete(const RedeemResult(token: 'tok', caFingerprint: 'AB:CD'));
    await tester.pumpAndSettle();

    expect(find.byType(PairingScreen), findsNothing);
    expect(popped, isTrue);
    expect(pushed, isNotNull);
    expect(pushed!.token, 'tok');
    expect(store.saved, isNotNull);
    expect(store.savedCaPem, isNotNull);
  });

  testWidgets('(b) back mid-flight is blocked, then the pair fails: error shown, no exception',
      (tester) async {
    final store = FakeStore();
    final gate = Completer<RedeemResult>();
    await open(tester, _service(gate), store);
    await _fillAndPair(tester);

    await tester.pageBack();
    // Past the ~300 ms exit transition, so a route that did pop would be gone.
    await tester.pump(const Duration(milliseconds: 500));
    expect(find.byType(PairingScreen), findsOneWidget);

    gate.completeError(const RedeemRejected());
    await tester.pumpAndSettle();

    expect(tester.takeException(), isNull);
    expect(find.byType(PairingScreen), findsOneWidget);
    expect(find.byKey(const Key('pair-error')), findsOneWidget);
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

  testWidgets('(d) whole app: back mid-flight is blocked and the pair is adopted',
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
    // Past the ~300 ms exit transition, so a route that did pop would be gone.
    await tester.pump(const Duration(milliseconds: 500));
    expect(find.byType(PairingScreen), findsOneWidget);

    gate.complete(const RedeemResult(token: 'tok', caFingerprint: 'AB:CD'));
    await tester.pumpAndSettle();

    expect(store.saved, isNotNull);
    expect(find.byType(PairingScreen), findsNothing);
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
    // Past the ~300 ms exit transition, so a route that did pop would be gone.
    await tester.pump(const Duration(milliseconds: 500));
    expect(find.byType(PairingScreen), findsOneWidget);

    store.saveGate!.complete();
    await tester.pumpAndSettle();

    expect(find.byType(PairingScreen), findsNothing);
    expect(popped, isTrue);
    expect(pushed, isNotNull);
    expect(pushed!.token, 'tok');
    expect(store.savedCaPem, isNotNull);
  });

  // The guard behind the PopScope: a route removed some other way (programmatic pop, a route
  // pushed on top) must not let a late pair save credentials or pop someone else's route.
  testWidgets('(j) route popped programmatically mid-flight: a late pair saves nothing and pops nothing',
      (tester) async {
    final store = FakeStore();
    final gate = Completer<RedeemResult>();
    await open(tester, _service(gate), store);
    await _fillAndPair(tester);

    tester.state<NavigatorState>(find.byType(Navigator)).pop();
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100)); // inside the exit transition

    gate.complete(const RedeemResult(token: 'tok', caFingerprint: 'AB:CD'));
    await tester.pump(const Duration(milliseconds: 50));
    await tester.pumpAndSettle();

    expect(tester.takeException(), isNull);
    expect(store.saved, isNull);
    expect(store.savedCaPem, isNull);
    expect(find.text('open'), findsOneWidget); // the home route survived
    expect(pushed, isNull);
  });

  testWidgets('(k) another route pushed on top mid-flight: a late pair saves nothing and does not pop it',
      (tester) async {
    final store = FakeStore();
    final gate = Completer<RedeemResult>();
    await open(tester, _service(gate), store);
    await _fillAndPair(tester);

    unawaited(tester
        .state<NavigatorState>(find.byType(Navigator))
        .push(MaterialPageRoute<void>(builder: (_) => const Text('on top'))));
    await tester.pump(const Duration(milliseconds: 500));

    gate.complete(const RedeemResult(token: 'tok', caFingerprint: 'AB:CD'));
    await tester.pumpAndSettle();

    expect(store.saved, isNull);
    expect(store.savedCaPem, isNull);
    expect(find.text('on top'), findsOneWidget);
    expect(popped, isFalse);
  });

  testWidgets('(o) another route pushed on top during the persist window: the late pop does not remove it',
      (tester) async {
    final store = FakeStore()..saveGate = Completer<void>();
    final gate = Completer<RedeemResult>();
    await open(tester, _service(gate), store);
    await _fillAndPair(tester);

    // The request has returned and the save is pending, so the first route check has passed.
    gate.complete(const RedeemResult(token: 'tok', caFingerprint: 'AB:CD'));
    await tester.pump();

    unawaited(tester
        .state<NavigatorState>(find.byType(Navigator))
        .push(MaterialPageRoute<void>(builder: (_) => const Text('on top'))));
    await tester.pump(const Duration(milliseconds: 500));

    store.saveGate!.complete();
    await tester.pumpAndSettle();

    expect(tester.takeException(), isNull);
    expect(find.text('on top'), findsOneWidget);
    expect(popped, isFalse);
  });

  testWidgets('(l) whole app: route popped mid-flight, a late pair leaves the home screen showing',
      (tester) async {
    final store = FakeStore();
    final gate = Completer<RedeemResult>();
    await tester.pumpWidget(
        AudiobookCompanionApp(store: store, service: _service(gate)));
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(FilledButton, 'Pair a device'));
    await tester.pumpAndSettle();
    await _fillAndPair(tester);

    tester.state<NavigatorState>(find.byType(Navigator)).pop();
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));

    gate.complete(const RedeemResult(token: 'tok', caFingerprint: 'AB:CD'));
    await tester.pump(const Duration(milliseconds: 50));
    await tester.pumpAndSettle();

    expect(store.saved, isNull);
    expect(find.byType(PairingScreen), findsNothing);
    expect(find.widgetWithText(FilledButton, 'Pair a device'), findsOneWidget);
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

  // A stalled request must not strand the user on "Pairing…": each step is bounded, and the
  // timeout surfaces through the ordinary failure path, which re-enables back.
  testWidgets('(m) a fetchCa that never answers times out: error shown, back works again',
      (tester) async {
    final store = FakeStore();
    final service = PairingService(
      fetchCa: (url) => Completer<String>().future,
      verifyTag: (pem, tag) => true,
      redeem: (url, code, caPem) => throw StateError('unreachable'),
    );
    await open(tester, service, store);
    await _fillAndPair(tester);

    await tester.pageBack();
    await tester.pump(const Duration(milliseconds: 500));
    expect(find.byType(PairingScreen), findsOneWidget); // still blocked inside the bound
    expect(find.byKey(const Key('pair-error')), findsNothing);

    await tester.pump(const Duration(seconds: 11));
    await tester.pump();
    expect(find.byKey(const Key('pair-error')), findsOneWidget);

    await tester.pageBack();
    await tester.pumpAndSettle();
    expect(find.byType(PairingScreen), findsNothing);
  });

  testWidgets('(n) a redeem that never answers times out: error shown, back works again',
      (tester) async {
    final store = FakeStore();
    final service = PairingService(
      fetchCa: (url) async => 'pem',
      verifyTag: (pem, tag) => true,
      redeem: (url, code, caPem) => Completer<RedeemResult>().future,
    );
    await open(tester, service, store);
    await _fillAndPair(tester);

    await tester.pump(const Duration(seconds: 11));
    await tester.pump();
    expect(find.byKey(const Key('pair-error')), findsOneWidget);
    expect(store.saved, isNull);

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
