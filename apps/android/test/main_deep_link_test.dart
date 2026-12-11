import 'dart:async';

import 'package:castwright/main.dart';
import 'package:castwright/src/data/pairing_service.dart';
import 'package:castwright/src/data/pairing_store.dart';
import 'package:castwright/src/domain/paired_server.dart';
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
}
