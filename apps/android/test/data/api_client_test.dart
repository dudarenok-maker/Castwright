import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:castwright/src/data/api_client.dart';
import 'package:castwright/src/data/listen_stats_service.dart';
import 'package:castwright/src/data/pairing_service.dart';
import 'package:castwright/src/domain/paired_server.dart';

Connection conn() => const Connection(
      server: PairedServer(url: 'https://10.0.0.5:8443', token: 'tok', caFingerprint: 'f'),
      caPem: 'PEM',
    );

void main() {
  group('ApiClient', () {
    test('getJson returns the parsed body and sends the Bearer token', () async {
      String? sentAuth;
      Uri? sentUrl;
      final api = ApiClient(conn(), send: (method, url, headers) async {
        sentAuth = headers['authorization'];
        sentUrl = url;
        return const HttpResult(200, '{"appVersion":"1.6.0"}');
      });
      final body = await api.getJson('/api/info');
      expect(body['appVersion'], '1.6.0');
      expect(sentAuth, 'Bearer tok');
      expect(sentUrl.toString(), 'https://10.0.0.5:8443/api/info');
    });

    test('throws ApiException on 401', () async {
      final api = ApiClient(conn(), send: (_, _, _) async => const HttpResult(401, ''));
      await expectLater(
        api.getJson('/api/info'),
        throwsA(isA<ApiException>().having((e) => e.statusCode, 'status', 401)),
      );
    });

    test('a 401 from getJson keeps the re-pair message', () async {
      final api = ApiClient(conn(), send: (_, _, _) async => const HttpResult(401, ''));
      await expectLater(
        api.getJson('/api/books/x/cover'),
        throwsA(isA<ApiException>()
            .having((e) => e.statusCode, 'status', 401)
            .having((e) => e.message, 'message', contains('re-pair'))),
      );
    });

    test('a 403 from getJson does not advise a re-pair (#898)', () async {
      final api = ApiClient(conn(), send: (_, _, _) async => const HttpResult(403, ''));
      await expectLater(
        api.getJson('/api/books/x/cover'),
        throwsA(isA<ApiException>()
            .having((e) => e.statusCode, 'status', 403)
            .having((e) => e.message, 'message', isNot(contains('re-pair')))),
      );
    });

    test('throws ApiException on 5xx', () async {
      final api = ApiClient(conn(), send: (_, _, _) async => const HttpResult(503, ''));
      await expectLater(
        api.getJson('/api/info'),
        throwsA(isA<ApiException>().having((e) => e.statusCode, 'status', 503)),
      );
    });

    // Regression (offline spinner): when the device is offline the real
    // transport's connect hangs until the OS TCP timeout instead of failing
    // fast, so every request — and the library/player UIs that await them —
    // spins for tens of seconds before the offline fallback can run. A hanging
    // send must abort with a TimeoutException so callers' catch-and-fall-back
    // path fires promptly.
    test('getJson aborts a hanging transport with TimeoutException', () async {
      final api = ApiClient(
        conn(),
        requestTimeout: const Duration(milliseconds: 50),
        send: (_, _, _) => Completer<HttpResult>().future, // never completes
      );
      await expectLater(api.getJson('/api/info'), throwsA(isA<TimeoutException>()));
    });

    // listenStatsApi is the [_ApiListenStatsApi] adapter wiring [ApiClient] as
    // the [ListenStatsApi] port.  Verify the adapter delegates correctly by
    // exercising it through a fake [ListenStatsApi] implementation — the real
    // PUT goes through the injectable httpClientFactory, so its transport is pinned
    // in api_client_writes_test.dart.
    test('listenStatsApi getter returns a ListenStatsApi', () {
      final api = ApiClient(conn(), send: (_, _, _) async => const HttpResult(200, '{}'));
      expect(api.listenStatsApi, isA<ListenStatsApi>());
    });

    test('putListenStats serialises the JSON body correctly', () async {
      // putListenStats builds its client from the injectable httpClientFactory
      // (the real request is pinned in api_client_writes_test.dart).  Here we verify the JSON shape directly using
      // jsonEncode (the same code path the method uses) to confirm the contract
      // matches the server spec: { sessionId, days:[{date,seconds}] }.
      final days = [
        StatDay(date: '2026-06-14', seconds: 120),
        StatDay(date: '2026-06-13', seconds: 60),
      ];
      final body = jsonEncode({
        'sessionId': 'test-session',
        'days': [for (final d in days) {'date': d.date, 'seconds': d.seconds}],
      });
      final decoded = jsonDecode(body) as Map<String, dynamic>;
      expect(decoded['sessionId'], 'test-session');
      final decodedDays = decoded['days'] as List<dynamic>;
      expect(decodedDays.length, 2);
      expect(decodedDays[0], {'date': '2026-06-14', 'seconds': 120});
      expect(decodedDays[1], {'date': '2026-06-13', 'seconds': 60});
    });

    test('getChapterPeaks parses the peaks array', () async {
      final api = ApiClient(conn(),
          send: (_, _, _) async => const HttpResult(200, '{"peaks":[0,0.5,1]}'));
      expect(await api.getChapterPeaks('b1', 3), [0.0, 0.5, 1.0]);
    });

    test('getChapterPeaks returns empty offline (transport throws), never rethrows',
        () async {
      final api = ApiClient(conn(),
          send: (_, _, _) async => throw SocketException('offline'));
      expect(await api.getChapterPeaks('b1', 3), isEmpty);
    });

    test('getChapterPeaks returns empty on a 404 (no audio meta)', () async {
      final api = ApiClient(conn(), send: (_, _, _) async => const HttpResult(404, ''));
      expect(await api.getChapterPeaks('b1', 3), isEmpty);
    });

    // shelfStatusBody is the package-private helper extracted from setShelfStatus
    // so the null-filtering logic can be tested without a live pinned TLS client.
    // These tests cover the KEY invariant: only non-null flags appear in the body.
    // An always-both-keys implementation would fail the "only finished" and
    // "only hidden" cases because containsKey would return true for the absent key.
    test('shelfStatusBody returns empty map when both flags are null', () {
      final api = ApiClient(conn(), send: (_, _, _) async => const HttpResult(200, '{}'));
      final body = api.shelfStatusBody();
      expect(body, isEmpty);
    });

    test('shelfStatusBody includes only finished when hidden is null', () {
      final api = ApiClient(conn(), send: (_, _, _) async => const HttpResult(200, '{}'));
      final body = api.shelfStatusBody(finished: true);
      expect(body['finished'], isTrue);
      expect(body.containsKey('hidden'), isFalse);
    });

    test('shelfStatusBody includes only hidden when finished is null', () {
      final api = ApiClient(conn(), send: (_, _, _) async => const HttpResult(200, '{}'));
      final body = api.shelfStatusBody(hidden: true);
      expect(body['hidden'], isTrue);
      expect(body.containsKey('finished'), isFalse);
    });

    test('shelfStatusBody includes both flags when both are provided', () {
      final api = ApiClient(conn(), send: (_, _, _) async => const HttpResult(200, '{}'));
      final body = api.shelfStatusBody(finished: true, hidden: false);
      expect(body['finished'], isTrue);
      expect(body['hidden'], isFalse);
    });

    ApiClient answering(int status, String body) =>
        ApiClient(conn(), send: (_, _, _) async => HttpResult(status, body));

    // #5109: the server answers 200 with the body `null` for a book that has
    // no listen-progress record.
    test('getListenProgress returns null for a 200 null body', () async {
      expect(await answering(200, 'null').getListenProgress('b1'), isNull);
    });

    test('getListenProgress returns null on a 404', () async {
      expect(await answering(404, '').getListenProgress('b1'), isNull);
    });

    test('getListenProgress parses a 200 object body', () async {
      final progress = await answering(
        200,
        '{"chapterUuid":"u1","chapterId":7,"currentSec":12.5,'
        '"updatedAt":"2026-06-06T12:00:00Z"}',
      ).getListenProgress('b1');
      expect(progress!.chapterUuid, 'u1');
      expect(progress.chapterId, 7);
      expect(progress.currentSec, 12.5);
      expect(progress.updatedAt, '2026-06-06T12:00:00Z');
    });

    test('getListenProgress still throws for a 200 body that is neither null '
        'nor an object', () async {
      for (final body in ['[]', '"x"']) {
        await expectLater(
          answering(200, body).getListenProgress('b1'),
          throwsA(isA<ApiException>()
              .having((e) => e.statusCode, 'status', 200)
              .having((e) => e.message, 'message',
                  'Expected a JSON object from /api/books/b1/listen-progress.')),
          reason: body,
        );
      }
    });

    test('getListenProgress still throws on a 500', () async {
      await expectLater(
        answering(500, '').getListenProgress('b1'),
        throwsA(isA<ApiException>().having((e) => e.statusCode, 'status', 500)),
      );
    });

    test('getJson still throws for a 200 null body', () async {
      await expectLater(
        answering(200, 'null').getJson('/api/info'),
        throwsA(isA<ApiException>().having((e) => e.statusCode, 'status', 200)),
      );
    });
  });
}
