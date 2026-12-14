import 'package:castwright/src/data/pairing_store.dart';
import 'package:castwright/src/domain/paired_server.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';

// Pins the storage contract SecurePairingStore depends on across a
// flutter_secure_storage major bump (#5919): the literal keys, the JSON shape,
// and tolerance of bad values. The Android Keystore itself cannot run in a Dart
// test; the on-device install-over check is covered separately.
const _pairedKey = 'paired_server';
const _caKey = 'paired_server_ca_pem';

// Exactly what PairedServer.toJson wrote under a 10.x install, written out
// literally so a change to the serialised shape is caught here.
const _legacyJson =
    '{"url":"https://192.168.1.20:3443","token":"tok-abc",'
    '"caFingerprint":"AA:BB:CC","pairedAt":"2026-06-07T10:00:00.000Z"}';

const _server = PairedServer(
  url: 'https://192.168.1.20:3443',
  token: 'tok-abc',
  caFingerprint: 'AA:BB:CC',
  pairedAt: '2026-06-07T10:00:00.000Z',
);

void _expectSame(PairedServer? actual, PairedServer expected) {
  expect(actual, isNotNull);
  expect(actual!.url, expected.url);
  expect(actual.token, expected.token);
  expect(actual.caFingerprint, expected.caFingerprint);
  expect(actual.pairedAt, expected.pairedAt);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  Future<Map<String, String>> dump() =>
      const FlutterSecureStorage().readAll();

  test('save then load round-trips a PairedServer', () async {
    FlutterSecureStorage.setMockInitialValues(<String, String>{});
    final store = SecurePairingStore();
    await store.save(_server);
    _expectSame(await store.load(), _server);
    expect((await dump()).keys, contains(_pairedKey));
  });

  test('a value in the 10.x keys and JSON shape loads as the same PairedServer',
      () async {
    FlutterSecureStorage.setMockInitialValues(
        <String, String>{_pairedKey: _legacyJson});
    _expectSame(await SecurePairingStore().load(), _server);
  });

  test('the CA PEM round-trips under paired_server_ca_pem', () async {
    FlutterSecureStorage.setMockInitialValues(<String, String>{});
    final store = SecurePairingStore();
    await store.saveCaPem('-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----');
    expect(await store.loadCaPem(),
        '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----');
    expect((await dump())[_caKey], contains('BEGIN CERTIFICATE'));
  });

  test('clear removes both keys', () async {
    FlutterSecureStorage.setMockInitialValues(
        <String, String>{_pairedKey: _legacyJson, _caKey: 'pem'});
    final store = SecurePairingStore();
    await store.clear();
    final left = await dump();
    expect(left.containsKey(_pairedKey), isFalse);
    expect(left.containsKey(_caKey), isFalse);
    expect(await store.load(), isNull);
    expect(await store.loadCaPem(), isNull);
  });

  test('an empty or malformed stored value loads null without throwing',
      () async {
    for (final bad in <String>['', 'not json', '[1,2]', '{"url":"x"}']) {
      FlutterSecureStorage.setMockInitialValues(
          <String, String>{_pairedKey: bad});
      expect(await SecurePairingStore().load(), isNull, reason: bad);
    }
  });
}
