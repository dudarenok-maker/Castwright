/// Book-level audio orchestration for selecting/opening a book (app-21), as a pure
/// function over injected callables so it unit-tests without a real runtime. The
/// per-book *view* state (chapter list, finished ticks, cover header, peaks, scroll)
/// is owned by PlayerPane — this only drives engine + persistence + server reconcile.
Future<void> runActivateBook({
  required String bookId,
  required String title,
  String? artPath,
  required String? currentBookId,
  required Future<void> Function(String bookId) ensureDetail,
  required Future<String?> Function(String bookId) coverThumbPath,
  required Future<void> Function() saveIfChanged,
  required Future<void> Function(String bookId) syncBook,
  // The outgoing book's sync: pushes or pulls its row only, never moves the
  // player (#4722).
  required Future<void> Function(String bookId) syncLeavingBook,
  required Future<void> Function(String bookId, String title, String? art) switchBook,
  required Future<void> Function(String bookId, String title, String? art) openBook,
  // Called before markPlayed, which clears the local-finish `hidden` flag:
  // opening a finished book is a replay, so its finished state must be read
  // (and un-finished) first (#5110).
  required Future<void> Function(String bookId) releaseIfFinished,
  required Future<void> Function(String bookId) markPlayed,
}) async {
  // 0. Early idempotency guard: re-selecting the open book changes nothing but
  // its finished state: a finished one-chapter book tapped again while still
  // loaded is a replay no backward navigation will ever signal (#5110).
  if (currentBookId == bookId) {
    await releaseIfFinished(bookId);
    return;
  }

  // 1. Ensure detail so PlayerPane can read sync.chaptersOf.
  await ensureDetail(bookId);

  // 2. Resolve cover art if not supplied.
  final art = artPath ?? await coverThumbPath(bookId);

  // 3. Hand off (fresh outgoing position) or open.
  if (currentBookId != null) {
    // Persist the LIVE outgoing position, unless unchanged: a pulled row the
    // player could not adopt then survives, offline too (#4722).
    await saveIfChanged();
    try { await syncLeavingBook(currentBookId); } catch (_) {/* offline */}
    await switchBook(bookId, title, art);
  } else {
    await openBook(bookId, title, art);
  }

  // 4. Opening a finished book is a replay (clear its finished state), then
  // Continue-listening + LRU eviction ordering.
  await releaseIfFinished(bookId);
  await markPlayed(bookId);

  // 5. Reconcile the newly-active book (bidirectional; offline-safe).
  try { await syncBook(bookId); } catch (_) {/* offline */}
}
