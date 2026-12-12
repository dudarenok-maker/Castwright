import 'package:drift/native.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:castwright/src/data/library_database.dart';
import 'package:castwright/src/data/listen_stats_service.dart';

// ── Fake API ──────────────────────────────────────────────────────────────────

class FakeListenStatsApi implements ListenStatsApi {
  final List<String> calls = []; // 'bookId|sessionId|date:secs,...'
  bool shouldThrow = false;

  @override
  Future<void> putListenStats(
    String bookId, {
    required String sessionId,
    required List<StatDay> days,
  }) async {
    if (shouldThrow) throw Exception('network error');
    final dayStr = days.map((d) => '${d.date}:${d.seconds}').join(',');
    calls.add('$bookId|$sessionId|$dayStr');
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

LibraryDatabase _makeDb() => LibraryDatabase(NativeDatabase.memory());

ListenStatsFlushService _makeService(
        FakeListenStatsApi api, LibraryDatabase db) =>
    ListenStatsFlushService(api: api, db: db);

// ── Tests ─────────────────────────────────────────────────────────────────────

void main() {
  group('ListenStatsFlushService.flush', () {
    test('PUTs buffered absolutes and clears rows on success', () async {
      final db = _makeDb();
      final api = FakeListenStatsApi();

      await db.upsertListenStatAccrual(
          sessionId: 's1', bookId: 'b1', date: '2026-06-14', seconds: 120);

      await _makeService(api, db).flush();

      expect(api.calls.length, 1);
      expect(api.calls.single, 'b1|s1|2026-06-14:120');
      // Buffer must be empty after a successful flush.
      expect(await db.pendingByBook(), isEmpty);
      await db.close();
    });

    test('a failing API leaves the buffer intact', () async {
      final db = _makeDb();
      final api = FakeListenStatsApi()..shouldThrow = true;

      await db.upsertListenStatAccrual(
          sessionId: 's1', bookId: 'b1', date: '2026-06-14', seconds: 60);

      await _makeService(api, db).flush();

      // No rows cleared — the buffer survived.
      final pending = await db.pendingByBook();
      expect(pending['b1']!['s1']!.single.seconds, 60);
      await db.close();
    });

    test('a re-flush after a partial failure does not double-count', () async {
      final db = _makeDb();
      final api = FakeListenStatsApi();

      await db.upsertListenStatAccrual(
          sessionId: 's1', bookId: 'b1', date: '2026-06-14', seconds: 100);

      // First flush fails.
      api.shouldThrow = true;
      await _makeService(api, db).flush();
      api.shouldThrow = false;
      api.calls.clear();

      // Second flush succeeds — the absolute value is re-sent, not accumulated.
      await _makeService(api, db).flush();

      // The PUT carries the same absolute 100, not 200.
      expect(api.calls.single, 'b1|s1|2026-06-14:100');
      expect(await db.pendingByBook(), isEmpty);
      await db.close();
    });

    test('multiple (bookId, sessionId) pairs each get their own PUT', () async {
      final db = _makeDb();
      final api = FakeListenStatsApi();

      await db.upsertListenStatAccrual(
          sessionId: 's1', bookId: 'b1', date: '2026-06-14', seconds: 10);
      await db.upsertListenStatAccrual(
          sessionId: 's1', bookId: 'b2', date: '2026-06-14', seconds: 20);
      await db.upsertListenStatAccrual(
          sessionId: 's2', bookId: 'b1', date: '2026-06-14', seconds: 30);

      await _makeService(api, db).flush();

      // Three distinct PUTs (b1/s1, b2/s1, b1/s2 — order may vary).
      expect(api.calls.length, 3);
      expect(api.calls, containsAll([
        'b1|s1|2026-06-14:10',
        'b2|s1|2026-06-14:20',
        'b1|s2|2026-06-14:30',
      ]));
      expect(await db.pendingByBook(), isEmpty);
      await db.close();
    });

    test('flush on empty buffer is a no-op', () async {
      final db = _makeDb();
      final api = FakeListenStatsApi();

      await _makeService(api, db).flush();

      expect(api.calls, isEmpty);
      await db.close();
    });

    test('partial (book-level) failure: successful books are cleared, '
        'failed book rows survive', () async {
      final db = _makeDb();

      // We need a controllable per-call failure. Use a custom fake.
      final selectiveApi = _SelectiveFailApi({'b2'});
      final svc = ListenStatsFlushService(api: selectiveApi, db: db);

      await db.upsertListenStatAccrual(
          sessionId: 's1', bookId: 'b1', date: '2026-06-14', seconds: 10);
      await db.upsertListenStatAccrual(
          sessionId: 's1', bookId: 'b2', date: '2026-06-14', seconds: 20);

      await svc.flush();

      final pending = await db.pendingByBook();
      // b1 succeeded → cleared; b2 failed → still buffered.
      expect(pending.containsKey('b1'), isFalse);
      expect(pending['b2']!['s1']!.single.seconds, 20);
      await db.close();
    });
  });

  group('rejected days', () {
    Future<LibraryDatabase> seed(List<List<Object>> rows,
        {String book = 'b1'}) async {
      final db = _makeDb();
      for (final r in rows) {
        await db.upsertListenStatAccrual(
            sessionId: 's1',
            bookId: book,
            date: r[0] as String,
            seconds: r[1] as int);
      }
      return db;
    }

    test('(a) a 1970 day is dropped and the valid day delivered', () async {
      final db = await seed([
        ['1970-01-01', 50],
        ['2026-06-14', 120],
      ]);
      final api = _RejectOldApi();
      await ListenStatsFlushService(api: api, db: db).flush();
      expect(api.calls, contains('b1|s1|2026-06-14:120'));
      expect(await db.pendingByBook(), isEmpty);
      await db.close();
    });

    test('(b) only the bad day is dropped; second flush makes no PUT',
        () async {
      final db = await seed([
        ['2026-06-13', 10],
        ['1970-01-01', 50],
        ['2026-06-15', 30],
      ]);
      final api = _RejectOldApi();
      final svc = ListenStatsFlushService(api: api, db: db);
      await svc.flush();
      expect(api.calls, containsAll(['b1|s1|2026-06-13:10', 'b1|s1|2026-06-15:30']));
      expect(await db.pendingByBook(), isEmpty);
      api.calls.clear();
      api.attempts = 0;
      await svc.flush();
      expect(api.attempts, 0);
      await db.close();
    });

    test('(c) a rejected single-day group is dropped with no re-send',
        () async {
      final db = await seed([
        ['1970-01-01', 50],
      ]);
      final api = _RejectOldApi();
      await ListenStatsFlushService(api: api, db: db).flush();
      expect(api.attempts, 1);
      expect(await db.pendingByBook(), isEmpty);
      await db.close();
    });

    test('(d) a clean group makes exactly one PUT', () async {
      final db = await seed([
        ['2026-06-13', 10],
        ['2026-06-14', 20],
      ]);
      final api = _RejectOldApi();
      await ListenStatsFlushService(api: api, db: db).flush();
      expect(api.attempts, 1);
      expect(api.calls.single, 'b1|s1|2026-06-13:10,2026-06-14:20');
      await db.close();
    });

    test('(e) a non-400 failure in the per-day phase keeps unsent rows',
        () async {
      final db = await seed([
        ['1970-01-01', 50],
        ['2026-06-13', 10],
        ['2026-06-14', 20],
      ]);
      final api = _RejectOldApi()..failDates = {'2026-06-13'};
      await ListenStatsFlushService(api: api, db: db).flush();
      final left = (await db.pendingByBook())['b1']!['s1']!
          .map((r) => r.date)
          .toSet();
      expect(left, containsAll(['2026-06-13', '2026-06-14']));
      expect(left, isNot(contains('1970-01-01')));
      await db.close();
    });

    test('(f) another book is unaffected by a rejected day', () async {
      final db = await seed([
        ['1970-01-01', 50],
        ['2026-06-14', 120],
      ]);
      await db.upsertListenStatAccrual(
          sessionId: 's1', bookId: 'b2', date: '2026-06-14', seconds: 7);
      final api = _RejectOldApi();
      await ListenStatsFlushService(api: api, db: db).flush();
      expect(api.calls, contains('b2|s1|2026-06-14:7'));
      expect(api.calls, contains('b1|s1|2026-06-14:120'));
      expect(await db.pendingByBook(), isEmpty);
      await db.close();
    });

    test('(g) a valid day rejected as too far in the future stays buffered '
        'and lands once the server accepts it', () async {
      final db = await seed([
        ['2026-12-11', 600],
        ['2026-12-12', 1800],
      ]);
      final api = _FutureBoundApi('2026-12-11');
      final svc = ListenStatsFlushService(api: api, db: db);
      await svc.flush();
      expect(api.calls, ['b1|s1|2026-12-11:600']);
      final left = (await db.pendingByBook())['b1']!['s1']!;
      expect(left.map((r) => '${r.date}:${r.seconds}'), ['2026-12-12:1800']);
      api.maxDate = '2026-12-12';
      await svc.flush();
      expect(api.calls.last, 'b1|s1|2026-12-12:1800');
      expect(await db.pendingByBook(), isEmpty);
      await db.close();
    });

    test('(h) a single-day group rejected as future stays buffered',
        () async {
      final db = await seed([
        ['2026-12-12', 1800],
      ]);
      await ListenStatsFlushService(api: _FutureBoundApi('2026-12-11'), db: db)
          .flush();
      expect((await db.pendingByBook())['b1']!['s1']!, hasLength(1));
      await db.close();
    });

    test('(i) seconds outside [0, 86400] are dropped as impossible', () async {
      final db = await seed([
        ['2026-06-13', 86401],
        ['2026-06-14', 120],
      ]);
      final api = _FutureBoundApi('2026-12-31')..rejectLongDays = true;
      await ListenStatsFlushService(api: api, db: db).flush();
      expect(api.calls, ['b1|s1|2026-06-14:120']);
      expect(await db.pendingByBook(), isEmpty);
      await db.close();
    });
  });
}

/// Throws [ListenStatsRejected] for a whole PUT when any day is after
/// [maxDate] (the server's clock) or, with [rejectLongDays], over 86400 s.
class _FutureBoundApi implements ListenStatsApi {
  _FutureBoundApi(this.maxDate);
  String maxDate;
  bool rejectLongDays = false;
  final List<String> calls = [];

  @override
  Future<void> putListenStats(
    String bookId, {
    required String sessionId,
    required List<StatDay> days,
  }) async {
    if (days.any((d) => d.date.compareTo(maxDate) > 0)) {
      throw const ListenStatsRejected('day.date is too far in the future');
    }
    if (rejectLongDays && days.any((d) => d.seconds > 86400)) {
      throw const ListenStatsRejected('day.seconds is out of range');
    }
    calls.add('$bookId|$sessionId|${days.map((d) => '${d.date}:${d.seconds}').join(',')}');
  }
}

/// Throws [ListenStatsRejected] for a whole PUT when any day is before 2020,
/// and a plain Exception for single-day PUTs of [failDates].
class _RejectOldApi implements ListenStatsApi {
  final List<String> calls = [];
  int attempts = 0;
  Set<String> failDates = {};

  @override
  Future<void> putListenStats(
    String bookId, {
    required String sessionId,
    required List<StatDay> days,
  }) async {
    attempts++;
    if (days.any((d) => d.date.compareTo('2020-01-01') < 0)) {
      throw const ListenStatsRejected('day.date is too far in the past');
    }
    if (days.any((d) => failDates.contains(d.date))) {
      throw Exception('network error');
    }
    calls.add('$bookId|$sessionId|${days.map((d) => '${d.date}:${d.seconds}').join(',')}');
  }
}

/// Fake that throws only for books in [_failBookIds].
class _SelectiveFailApi implements ListenStatsApi {
  _SelectiveFailApi(this._failBookIds);
  final Set<String> _failBookIds;

  @override
  Future<void> putListenStats(
    String bookId, {
    required String sessionId,
    required List<StatDay> days,
  }) async {
    if (_failBookIds.contains(bookId)) throw Exception('fail $bookId');
  }
}
