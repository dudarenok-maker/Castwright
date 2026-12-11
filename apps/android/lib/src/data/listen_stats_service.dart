import 'package:flutter/foundation.dart' show debugPrint, kDebugMode;

import 'library_database.dart';

/// A single (date, seconds) pair for the PUT body.
class StatDay {
  const StatDay({required this.date, required this.seconds});
  final String date;
  final int seconds;
}

/// The server refused the request itself (HTTP 400): re-sending the same body can never
/// succeed, so the flush must isolate the offending day instead of retrying (#5597).
class ListenStatsRejected implements Exception {
  const ListenStatsRejected([this.reason = '']);
  final String reason;
  @override
  String toString() => 'ListenStatsRejected($reason)';
}

/// The listen-stats PUT endpoint, injectable for tests.
/// Real implementation is [ApiClient.listenStatsApi].
abstract class ListenStatsApi {
  /// PUT /api/books/[bookId]/listen-stats — absolute accrual per day.
  /// Server performs max() upsert keyed by (date, sessionId), so re-sending
  /// is idempotent.
  ///
  /// An implementation throws [ListenStatsRejected] for an HTTP 400 and any
  /// other [Exception] for everything else (network, 5xx, 401...).
  Future<void> putListenStats(
    String bookId, {
    required String sessionId,
    required List<StatDay> days,
  });
}

/// Reads all buffered (sessionId, bookId, date, seconds) rows from the drift
/// offline buffer, PUTs each (bookId, sessionId) group to the server, and
/// clears the rows that were acknowledged. API failures are silently swallowed
/// so the buffer survives for the next reconnect; because the PUT is idempotent
/// (server uses max()), re-sending the same absolutes is always safe.
class ListenStatsFlushService {
  ListenStatsFlushService({
    required this._api,
    required this._db,
  });

  final ListenStatsApi _api;
  final LibraryDatabase _db;

  /// Flush all pending rows. Iterates each (bookId → sessionId) group in turn;
  /// per-group failures leave ONLY that group's rows in the buffer.
  Future<void> flush() async {
    final pending = await _db.pendingByBook();
    for (final bookEntry in pending.entries) {
      final bookId = bookEntry.key;
      for (final sessionEntry in bookEntry.value.entries) {
        final sessionId = sessionEntry.key;
        final dayRows = sessionEntry.value;
        if (dayRows.isEmpty) continue;

        final days = dayRows.map((r) => StatDay(date: r.date, seconds: r.seconds)).toList();
        try {
          await _api.putListenStats(bookId, sessionId: sessionId, days: days);
          await _clear(bookId, sessionId, dayRows.map((r) => r.date).toList());
        } on ListenStatsRejected catch (e) {
          // The server validates the whole body and stored nothing. Find the
          // offending day(s) one request at a time and drop only those (#5597).
          if (dayRows.length == 1) {
            _logDropped(dayRows.single.date, bookId, e.reason);
            await _clear(bookId, sessionId, [dayRows.single.date]);
            continue;
          }
          for (final row in dayRows) {
            try {
              await _api.putListenStats(bookId,
                  sessionId: sessionId,
                  days: [StatDay(date: row.date, seconds: row.seconds)]);
              await _clear(bookId, sessionId, [row.date]);
            } on ListenStatsRejected catch (e) {
              _logDropped(row.date, bookId, e.reason);
              await _clear(bookId, sessionId, [row.date]);
            } on Exception {
              // Unreachable or failing server, not a rejection: keep this and
              // the remaining unsent rows for the next flush.
              break;
            }
          }
        } on Exception {
          // Leave the rows; they will be re-sent on the next flush.
          // Re-sending absolutes is safe because the server uses max().
        }
      }
    }
  }

  Future<void> _clear(String bookId, String sessionId, List<String> dates) =>
      _db.clearFlushedListenStats(
          sessionId: sessionId, bookId: bookId, dates: dates);

  void _logDropped(String date, String bookId, String reason) {
    if (kDebugMode) {
      debugPrint(
          'dropped listen-stats day $date for $bookId: the server rejected it ($reason)');
    }
  }
}
