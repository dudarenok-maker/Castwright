import 'dart:convert';
import 'dart:io';

import 'package:castwright/src/data/api_client.dart';
import 'package:castwright/src/data/library_database.dart';
import 'package:castwright/src/data/listen_stats_service.dart';
import 'package:castwright/src/data/pairing_service.dart';
import 'package:castwright/src/domain/paired_server.dart';
import 'package:drift/native.dart';
import 'package:flutter_test/flutter_test.dart';

/// #5597 step 2: the real HTTP path must surface a server 400 as
/// [ListenStatsRejected], and the whole flush must survive a 1970 day.
void main() {
  late HttpServer server;
  late List<Map<String, Object?>> puts;
  var forceStatus = 0;

  setUp(() async {
    puts = [];
    forceStatus = 0;
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((req) async {
      final body = await utf8.decodeStream(req);
      final json = jsonDecode(body) as Map<String, Object?>;
      final days = (json['days'] as List).cast<Map<String, Object?>>();
      final tooOld = days.any((d) => (d['date'] as String).compareTo('2020-01-01') < 0);
      if (forceStatus != 0) {
        req.response.statusCode = forceStatus;
      } else if (tooOld) {
        req.response.statusCode = 400;
        req.response.write('{"error":"day.date is too far in the past"}');
      } else {
        puts.add(json);
        req.response.statusCode = 200;
      }
      await req.response.close();
    });
  });

  tearDown(() async => server.close(force: true));

  ApiClient api() => ApiClient(
        Connection(
          server: PairedServer(
              url: 'http://127.0.0.1:${server.port}', token: 'tok', caFingerprint: 'f'),
          caPem: 'PEM',
        ),
        httpClientFactory: (_) => HttpClient(),
      );

  const old = StatDay(date: '1970-01-01', seconds: 50);

  test('(a) adapter maps a 400 to ListenStatsRejected', () async {
    await expectLater(
      api().listenStatsApi.putListenStats('b1', sessionId: 's1', days: [old]),
      throwsA(isA<ListenStatsRejected>()),
    );
  });

  test('(b) adapter leaves 500 and 401 as ApiException', () async {
    for (final code in [500, 401]) {
      forceStatus = code;
      await expectLater(
        api().listenStatsApi.putListenStats('b1', sessionId: 's1', days: [old]),
        throwsA(isA<ApiException>()
            .having((e) => e.statusCode, 'statusCode', code)),
      );
    }
  });

  Future<LibraryDatabase> seed() async {
    final db = LibraryDatabase(NativeDatabase.memory());
    await db.upsertListenStatAccrual(
        sessionId: 's1', bookId: 'b1', date: '1970-01-01', seconds: 50);
    await db.upsertListenStatAccrual(
        sessionId: 's1', bookId: 'b1', date: '2026-06-14', seconds: 120);
    return db;
  }

  test('(c) end to end: a 1970 day does not block the valid day', () async {
    final db = await seed();
    await ListenStatsFlushService(api: api().listenStatsApi, db: db).flush();
    expect(puts, isNotEmpty);
    final sent = puts
        .expand((p) => (p['days'] as List).cast<Map<String, Object?>>())
        .map((d) => d['date'])
        .toList();
    expect(sent, contains('2026-06-14'));
    expect(sent, isNot(contains('1970-01-01')));
    expect(await db.pendingByBook(), isEmpty);
    await db.close();
  });

  test('(d) a 500 keeps the whole buffer', () async {
    final db = await seed();
    forceStatus = 500;
    await ListenStatsFlushService(api: api().listenStatsApi, db: db).flush();
    final pending = await db.pendingByBook();
    expect(pending['b1']!['s1']!, hasLength(2));
    await db.close();
  });
}
