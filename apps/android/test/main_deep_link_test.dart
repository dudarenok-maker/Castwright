import 'dart:async';

import 'package:castwright/main.dart';
import 'package:castwright/src/data/pairing_service.dart';
import 'package:castwright/src/data/pairing_store.dart';
import 'package:castwright/src/domain/paired_server.dart';
import 'package:castwright/src/domain/pairing_qr.dart';
import 'package:castwright/src/ui/pairing_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

class _NoopStore implements PairingStore {
  @override
  Future<void> clear() async {}
  @override
  Future<PairedServer?> load() async => null;
  @override
  Future<String?> loadCaPem() async => null;
  @override
  Future<void> save(PairedServer server) async {}
  @override
  Future<void> saveCaPem(String caPem) async {}
}

String _fieldText(WidgetTester tester, String key) =>
    tester.widget<TextField>(find.byKey(Key(key))).controller!.text;

const _linkA =
    'https://www.castwright.ai/pair?h=192.168.1.5:8443&c=K7QF3M2P&f=J4XQ2A7BWZ9K3M5R';
const _linkB =
    'https://www.castwright.ai/pair?h=192.168.1.9:8443&c=ZZZZZZZZ&f=1CR5AYMZRKMGWCTR';

void main() {
  testWidgets('a pair deep link opens a pre-filled pairing screen',
      (tester) async {
    final links = StreamController<Uri>();
    addTearDown(links.close);
    await tester.pumpWidget(AudiobookCompanionApp(
      store: _NoopStore(),
      service: PairingService(),
      deepLinks: links.stream,
    ));
    await tester.pumpAndSettle();

    links.add(Uri.parse(
        'https://www.castwright.ai/pair?h=192.168.1.5:8443&c=K7QF3M2P&f=J4XQ2A7BWZ9K3M5R'));
    await tester.pumpAndSettle();

    expect(find.text('192.168.1.5:8443'), findsOneWidget);
    expect(find.text('K7QF3M2P'), findsOneWidget);
  });

  testWidgets('a non-pairing deep link is ignored', (tester) async {
    final links = StreamController<Uri>();
    addTearDown(links.close);
    await tester.pumpWidget(AudiobookCompanionApp(
      store: _NoopStore(),
      service: PairingService(),
      deepLinks: links.stream,
    ));
    await tester.pumpAndSettle();

    links.add(Uri.parse('https://example.com/'));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('home-status')), findsOneWidget);
    expect(find.text('192.168.1.5:8443'), findsNothing);
  });

  testWidgets('a second deep link does not stack a second pairing screen',
      (tester) async {
    final links = StreamController<Uri>();
    addTearDown(links.close);
    await tester.pumpWidget(AudiobookCompanionApp(
      store: _NoopStore(), service: PairingService(), deepLinks: links.stream));
    await tester.pumpAndSettle();

    // Link 1 — opens PairingScreen with code K7QF3M2P.
    links.add(Uri.parse('https://www.castwright.ai/pair?h=192.168.1.5:8443&c=K7QF3M2P&f=1CR5AYMZRKMGWCTRFPHCFV0H6R'));
    await tester.pumpAndSettle();

    // Link 2 — a different pairing link. It fills the screen already open
    // rather than pushing another. skipOffstage: false also counts a
    // PairingScreen buried under a second one.
    links.add(Uri.parse('https://www.castwright.ai/pair?h=192.168.1.9:8443&c=ZZZZZZZZ&f=1CR5AYMZRKMGWCTRFPHCFV0H6R'));
    await tester.pumpAndSettle();

    expect(find.byType(PairingScreen, skipOffstage: false), findsOneWidget);
  });

  testWidgets('a pair deep link fills a pairing screen that is already open',
      (tester) async {
    final links = StreamController<Uri>();
    addTearDown(links.close);
    await tester.pumpWidget(AudiobookCompanionApp(
        store: _NoopStore(), service: PairingService(), deepLinks: links.stream));
    await tester.pumpAndSettle();

    links.add(Uri.parse(
        'https://www.castwright.ai/pair?h=192.168.1.5:8443&c=K7QF3M2P&f=J4XQ2A7BWZ9K3M5R'));
    await tester.pumpAndSettle();
    links.add(Uri.parse(
        'https://www.castwright.ai/pair?h=192.168.1.9:8443&c=ZZZZZZZZ&f=1CR5AYMZRKMGWCTR'));
    await tester.pumpAndSettle();

    expect(_fieldText(tester, 'field-host'), '192.168.1.9:8443');
    expect(_fieldText(tester, 'field-code'), 'ZZZZZZZZ');
    expect(_fieldText(tester, 'field-fptag'), '1CR5AYMZRKMGWCTR');
    // The confirm banner must name the host that is about to be paired.
    expect(find.textContaining('Pairing with 192.168.1.9:8443'), findsOneWidget);
    expect(find.textContaining('192.168.1.5'), findsNothing);
    expect(find.byType(PairingScreen, skipOffstage: false), findsOneWidget);
  });

  testWidgets('a pair deep link fills a screen opened without a link',
      (tester) async {
    final links = StreamController<Uri>();
    addTearDown(links.close);
    await tester.pumpWidget(AudiobookCompanionApp(
        store: _NoopStore(), service: PairingService(), deepLinks: links.stream));
    await tester.pumpAndSettle();

    // The app's own entry point: no QR, as when a 401 opens the screen.
    await tester.tap(find.text('Pair a device'));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('pair-host-banner')), findsNothing);

    links.add(Uri.parse(
        'https://www.castwright.ai/pair?h=192.168.1.5:8443&c=K7QF3M2P&f=J4XQ2A7BWZ9K3M5R'));
    await tester.pumpAndSettle();

    expect(_fieldText(tester, 'field-host'), '192.168.1.5:8443');
    expect(_fieldText(tester, 'field-code'), 'K7QF3M2P');
    expect(_fieldText(tester, 'field-fptag'), 'J4XQ2A7BWZ9K3M5R');
    expect(find.byKey(const Key('pair-host-banner')), findsOneWidget);
    // A link-supplied host is read-only, same as on a newly opened screen.
    expect(
        tester.widget<TextField>(find.byKey(const Key('field-host'))).readOnly,
        isTrue);
    expect(find.byType(PairingScreen, skipOffstage: false), findsOneWidget);
  });

  testWidgets(
      'a link delivered after the pairing push but before the screen is built '
      'still fills it', (tester) async {
    final links = StreamController<Uri>();
    addTearDown(links.close);
    await tester.pumpWidget(AudiobookCompanionApp(
        store: _NoopStore(), service: PairingService(), deepLinks: links.stream));
    await tester.pumpAndSettle();

    // A 401's repair request pushes the route; no frame has built it yet.
    await tester.tap(find.text('Pair a device'));
    links.add(Uri.parse(_linkB));
    await tester.pumpAndSettle();

    expect(find.byType(PairingScreen, skipOffstage: false), findsOneWidget);
    expect(_fieldText(tester, 'field-host'), '192.168.1.9:8443');
    expect(_fieldText(tester, 'field-code'), 'ZZZZZZZZ');
    expect(find.byKey(const Key('pair-host-banner')), findsOneWidget);
  });

  testWidgets('a link during an in-flight pair is held, then applied on failure',
      (tester) async {
    final ca = Completer<String>();
    final links = StreamController<Uri>();
    addTearDown(links.close);
    await tester.pumpWidget(AudiobookCompanionApp(
        store: _NoopStore(),
        service: PairingService(fetchCa: (_) => ca.future),
        deepLinks: links.stream));
    await tester.pumpAndSettle();

    links.add(Uri.parse(_linkA));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Pair'));
    await tester.pump();
    expect(find.text('Pairing…'), findsOneWidget);

    links.add(Uri.parse(_linkB));
    await tester.pump();
    // The form stays fixed under the request.
    expect(_fieldText(tester, 'field-host'), '192.168.1.5:8443');
    expect(find.textContaining('Pairing with 192.168.1.9'), findsNothing);

    ca.completeError(Exception('connect timed out to 192.168.1.5'));
    await tester.pumpAndSettle();
    // The held link lands once the request is over, and A's error goes with A.
    expect(_fieldText(tester, 'field-host'), '192.168.1.9:8443');
    expect(_fieldText(tester, 'field-code'), 'ZZZZZZZZ');
    expect(find.textContaining('Pairing with 192.168.1.9'), findsOneWidget);
    expect(find.byKey(const Key('pair-error')), findsNothing);
  });

  testWidgets('the same QR scanned again fills a screen a repair opened',
      (tester) async {
    final links = StreamController<Uri>();
    addTearDown(links.close);
    await tester.pumpWidget(AudiobookCompanionApp(
        store: _NoopStore(), service: PairingService(), deepLinks: links.stream));
    await tester.pumpAndSettle();

    links.add(Uri.parse(_linkA));
    await tester.pumpAndSettle();
    tester.state<NavigatorState>(find.byType(Navigator)).pop(); // user backs out
    await tester.pumpAndSettle();

    await tester.tap(find.text('Pair a device')); // stand-in for a 401 open
    await tester.pumpAndSettle();
    links.add(Uri.parse(_linkA)); // same 5-minute code, scanned again
    await tester.pumpAndSettle();

    expect(find.byType(PairingScreen, skipOffstage: false), findsOneWidget);
    expect(_fieldText(tester, 'field-host'), '192.168.1.5:8443');
    expect(_fieldText(tester, 'field-code'), 'K7QF3M2P');
  });

  testWidgets('the same link re-delivered mid-flight is de-duped',
      (tester) async {
    final ca = Completer<String>();
    final links = StreamController<Uri>();
    addTearDown(links.close);
    await tester.pumpWidget(AudiobookCompanionApp(
        store: _NoopStore(),
        service: PairingService(fetchCa: (_) => ca.future),
        deepLinks: links.stream));
    await tester.pumpAndSettle();

    await tester.tap(find.text('Pair a device'));
    await tester.pumpAndSettle();
    links.add(Uri.parse(_linkA));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Pair'));
    await tester.pump();

    // getInitialLink then uriLinkStream can both surface one launch URI. Without
    // the de-dupe the repeat is held, then applied on failure, wiping A's error.
    links.add(Uri.parse(_linkA));
    await tester.pump();
    ca.completeError(Exception('connect timed out to 192.168.1.5'));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('pair-error')), findsOneWidget);
    expect(find.byType(PairingScreen, skipOffstage: false), findsOneWidget);
  });

  testWidgets('a later Pair a device opens an empty, editable form',
      (tester) async {
    final links = StreamController<Uri>();
    addTearDown(links.close);
    await tester.pumpWidget(AudiobookCompanionApp(
        store: _NoopStore(), service: PairingService(), deepLinks: links.stream));
    await tester.pumpAndSettle();

    await tester.tap(find.text('Pair a device'));
    await tester.pumpAndSettle();
    links.add(Uri.parse(_linkA)); // delivered INTO the open screen
    await tester.pumpAndSettle();
    tester.state<NavigatorState>(find.byType(Navigator)).pop(); // user backs out
    await tester.pumpAndSettle();

    await tester.tap(find.text('Pair a device'));
    await tester.pumpAndSettle();

    expect(_fieldText(tester, 'field-host'), '');
    expect(_fieldText(tester, 'field-code'), '');
    expect(find.byKey(const Key('pair-host-banner')), findsNothing);
    expect(
        tester.widget<TextField>(find.byKey(const Key('field-host'))).readOnly,
        isFalse);
  });

  testWidgets('a scan with no link leaves the host editable and no banner',
      (tester) async {
    final links = StreamController<Uri>();
    addTearDown(links.close);
    await tester.pumpWidget(AudiobookCompanionApp(
        store: _NoopStore(), service: PairingService(), deepLinks: links.stream));
    await tester.pumpAndSettle();

    await tester.tap(find.text('Pair a device'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('scan-qr')));
    tester.state<NavigatorState>(find.byType(Navigator)).pop(const PairingQr(
        hostPort: '172.27.80.1:8443', code: 'ZZZZZZZZ', fpTag: '1CR5AYMZRKMGWCTR'));
    await tester.pumpAndSettle();

    expect(_fieldText(tester, 'field-host'), '172.27.80.1:8443');
    expect(_fieldText(tester, 'field-code'), 'ZZZZZZZZ');
    expect(find.byKey(const Key('pair-host-banner')), findsNothing);
    expect(
        tester.widget<TextField>(find.byKey(const Key('field-host'))).readOnly,
        isFalse);
  });

  testWidgets('a scan after a link replaces it: no banner, host editable',
      (tester) async {
    final links = StreamController<Uri>();
    addTearDown(links.close);
    await tester.pumpWidget(AudiobookCompanionApp(
        store: _NoopStore(), service: PairingService(), deepLinks: links.stream));
    await tester.pumpAndSettle();

    await tester.tap(find.text('Pair a device'));
    await tester.pumpAndSettle();
    links.add(Uri.parse(_linkA));
    await tester.pumpAndSettle();

    // The camera view cannot run under flutter test: pop a result instead.
    await tester.tap(find.byKey(const Key('scan-qr')));
    tester.state<NavigatorState>(find.byType(Navigator)).pop(const PairingQr(
        hostPort: '192.168.1.9:8443', code: 'ZZZZZZZZ', fpTag: '1CR5AYMZRKMGWCTR'));
    await tester.pumpAndSettle();

    // The in-app scanner is the trusted path: the link's lock does not outlive it.
    expect(_fieldText(tester, 'field-host'), '192.168.1.9:8443');
    expect(find.byKey(const Key('pair-host-banner')), findsNothing);
    expect(find.textContaining('192.168.1.5'), findsNothing);
    expect(
        tester.widget<TextField>(find.byKey(const Key('field-host'))).readOnly,
        isFalse);
  });

  testWidgets('backing out mid-flight, then a failed pair, throws nothing',
      (tester) async {
    final ca = Completer<String>();
    final links = StreamController<Uri>();
    addTearDown(links.close);
    await tester.pumpWidget(AudiobookCompanionApp(
        store: _NoopStore(),
        service: PairingService(fetchCa: (_) => ca.future),
        deepLinks: links.stream));
    await tester.pumpAndSettle();

    links.add(Uri.parse(_linkA));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Pair'));
    await tester.pump();
    tester.state<NavigatorState>(find.byType(Navigator)).pop(); // system back
    await tester.pumpAndSettle();

    ca.completeError(Exception('connect timed out to 192.168.1.5'));
    await tester.pumpAndSettle();

    expect(tester.takeException(), isNull);
  });

  testWidgets(
      'backing out mid-flight, then a non-PEM answer, throws nothing',
      (tester) async {
    final ca = Completer<String>();
    final links = StreamController<Uri>();
    addTearDown(links.close);
    await tester.pumpWidget(AudiobookCompanionApp(
        store: _NoopStore(),
        service: PairingService(fetchCa: (_) => ca.future),
        deepLinks: links.stream));
    await tester.pumpAndSettle();

    links.add(Uri.parse(_linkA));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Pair'));
    await tester.pump();
    tester.state<NavigatorState>(find.byType(Navigator)).pop(); // system back
    await tester.pumpAndSettle();

    // Whatever answers on that port is not the server: _verifyTag's pemToDer
    // throws a FormatException after the await, the other arm of _pair.
    ca.complete('<html><body>Router login</body></html>');
    await tester.pumpAndSettle();

    expect(tester.takeException(), isNull);
  });

  testWidgets('a repeat of the link after a scan replaced it is applied',
      (tester) async {
    final links = StreamController<Uri>();
    addTearDown(links.close);
    await tester.pumpWidget(AudiobookCompanionApp(
        store: _NoopStore(), service: PairingService(), deepLinks: links.stream));
    await tester.pumpAndSettle();

    await tester.tap(find.text('Pair a device'));
    await tester.pumpAndSettle();
    links.add(Uri.parse(_linkA));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('scan-qr')));
    tester.state<NavigatorState>(find.byType(Navigator)).pop(const PairingQr(
        hostPort: '192.168.1.9:8443', code: 'ZZZZZZZZ', fpTag: '1CR5AYMZRKMGWCTR'));
    await tester.pumpAndSettle();

    links.add(Uri.parse(_linkA)); // the camera app scans A again
    await tester.pumpAndSettle();

    expect(_fieldText(tester, 'field-host'), '192.168.1.5:8443');
    expect(_fieldText(tester, 'field-code'), 'K7QF3M2P');
    expect(find.byKey(const Key('pair-host-banner')), findsOneWidget);
  });

  testWidgets('a repeat of the link after the user edited the form is applied',
      (tester) async {
    final links = StreamController<Uri>();
    addTearDown(links.close);
    await tester.pumpWidget(AudiobookCompanionApp(
        store: _NoopStore(), service: PairingService(), deepLinks: links.stream));
    await tester.pumpAndSettle();

    links.add(Uri.parse(_linkA));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('field-code')), 'XXXXXXXX');
    await tester.pump();

    links.add(Uri.parse(_linkA));
    await tester.pumpAndSettle();

    expect(_fieldText(tester, 'field-code'), 'K7QF3M2P');
  });

  testWidgets('a link clears an error left on the pairing screen',
      (tester) async {
    final links = StreamController<Uri>();
    addTearDown(links.close);
    await tester.pumpWidget(AudiobookCompanionApp(
        store: _NoopStore(), service: PairingService(), deepLinks: links.stream));
    await tester.pumpAndSettle();

    await tester.tap(find.text('Pair a device'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Pair')); // empty form -> validation error
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('pair-error')), findsOneWidget);

    links.add(Uri.parse(_linkA));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('pair-error')), findsNothing);
  });
}
