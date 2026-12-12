import 'dart:convert';
import 'dart:io';

import 'package:castwright/src/data/api_client.dart';
import 'package:castwright/src/data/library_database.dart';
import 'package:castwright/src/data/listen_stats_service.dart';
import 'package:castwright/src/data/pairing_service.dart';
import 'package:castwright/src/domain/listen_stats_accumulator.dart';
import 'package:castwright/src/domain/paired_server.dart';
import 'package:drift/native.dart';
import 'package:flutter_test/flutter_test.dart';

/// #5597 step 2: the real HTTP path must surface a server 400 as
/// [ListenStatsRejected], and the whole flush must survive a 1970 day.
void main() {
  late HttpServer server;
  late List<Map<String, Object?>> puts;
  var forceStatus = 0;
  var forceBody = '';

  setUp(() async {
    puts = [];
    forceStatus = 0;
    forceBody = '';
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((req) async {
      final body = await utf8.decodeStream(req);
      final json = jsonDecode(body) as Map<String, Object?>;
      final days = (json['days'] as List).cast<Map<String, Object?>>();
      final tooOld = days.any((d) =>
          (d['date'] as String).compareTo('2020-01-01') < 0 ||
          (d['seconds'] as int) > 86400);
      if (forceStatus != 0) {
        req.response.statusCode = forceStatus;
        req.response.write(forceBody);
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

  test('(a2) the 400 body\'s error text becomes the rejection reason', () async {
    await expectLater(
      api().listenStatsApi.putListenStats('b1', sessionId: 's1', days: [old]),
      throwsA(isA<ListenStatsRejected>()
          .having((e) => e.reason, 'reason', 'day.date is too far in the past')),
    );
  });

  test('(a3) a 400 with no JSON error falls back to the fixed message',
      () async {
    for (final body in ['', 'not json', '{"other":1}', '{"error":5}']) {
      forceStatus = 400;
      forceBody = body;
      await expectLater(
        api().listenStatsApi.putListenStats('b1', sessionId: 's1', days: [old]),
        throwsA(isA<ListenStatsRejected>().having(
            (e) => e.reason, 'reason', 'listen-stats PUT failed')),
      );
    }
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

  test('(e) clock corrected mid-play: the real minute on the new day lands',
      () async {
    // Server also refuses a day over 86400 s, like the real route.
    var wall = 300000; // 1970-01-01T00:05Z
    var mono = 0;
    var date = '1970-01-01';
    final acc = StatsAccumulator('b1', () => wall, () => date, () => mono);
    acc.onPlay();
    wall += 60000;
    mono += 60000;
    acc.tick();
    wall = 1796029200000; // 2026-12-12T09:00Z
    date = '2026-12-12';
    acc.tick();
    wall += 60000;
    mono += 60000;
    acc.tick();
    acc.onPause();
    final db = LibraryDatabase(NativeDatabase.memory());
    for (final d in acc.drain().days) {
      await db.upsertListenStatAccrual(
          sessionId: 's1', bookId: 'b1', date: d.date, seconds: d.seconds);
    }
    await ListenStatsFlushService(api: api().listenStatsApi, db: db).flush();
    final sent = {
      for (final p in puts)
        for (final d in (p['days'] as List).cast<Map<String, Object?>>())
          d['date'] as String: d['seconds'] as int
    };
    expect(sent, {'2026-12-12': 60});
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
