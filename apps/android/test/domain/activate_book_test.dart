import 'package:flutter_test/flutter_test.dart';
import 'package:castwright/src/domain/activate_book.dart';

void main() {
  ({List<String> log, Future<void> Function(String, {required String title, String? artPath, String? currentBookId}) run}) harness() {
    final log = <String>[];
    Future<void> run(String bookId, {required String title, String? artPath, String? currentBookId}) {
      return runActivateBook(
        bookId: bookId, title: title, artPath: artPath, currentBookId: currentBookId,
        ensureDetail: (b) async => log.add('ensureDetail:$b'),
        coverThumbPath: (b) async { log.add('coverThumbPath:$b'); return '/art/$b.jpg'; },
        saveIfChanged: () async => log.add('saveIfChanged'),
        syncBook: (b) async => log.add('syncBook:$b'),
        syncLeavingBook: (b) async => log.add('syncLeavingBook:$b'),
        switchBook: (b, t, a) async => log.add('switchBook:$b:$t:$a'),
        openBook: (b, t, a) async => log.add('openBook:$b:$t:$a'),
        releaseIfFinished: (b) async => log.add('releaseIfFinished:$b'),
        markPlayed: (b) async => log.add('markPlayed:$b'),
      );
    }
    return (log: log, run: run);
  }

  test('first activation: ensureDetail → openBook → markPlayed → reconcile', () async {
    final h = harness();
    await h.run('A', title: 'Book A', artPath: '/art/a.jpg', currentBookId: null);
    expect(h.log, ['ensureDetail:A', 'openBook:A:Book A:/art/a.jpg', 'releaseIfFinished:A', 'markPlayed:A', 'syncBook:A']);
  });

  // #4722: the save skips an unchanged position, so a pulled row the player
  // could not adopt survives; the outgoing sync never moves the player.
  test('switch: saveIfChanged → sync outgoing (row only) → switch, then reconcile', () async {
    final h = harness();
    await h.run('B', title: 'Book B', artPath: '/art/b.jpg', currentBookId: 'A');
    expect(h.log, [
      'ensureDetail:B', 'saveIfChanged', 'syncLeavingBook:A',
      'switchBook:B:Book B:/art/b.jpg', 'releaseIfFinished:B', 'markPlayed:B', 'syncBook:B',
    ]);
  });

  test('resolves cover when artPath omitted', () async {
    final h = harness();
    await h.run('A', title: 'Book A', currentBookId: null);
    expect(h.log, ['ensureDetail:A', 'coverThumbPath:A', 'openBook:A:Book A:/art/A.jpg', 'releaseIfFinished:A', 'markPlayed:A', 'syncBook:A']);
  });

  // A finished one-chapter book tapped again while still loaded is a replay no
  // backward navigation signals, so the early return still releases it (#5110).
  test('re-activating the already-open book only releases a finished one', () async {
    final h = harness();
    await h.run('A', title: 'Book A', currentBookId: 'A');
    expect(h.log, ['releaseIfFinished:A']);
  });
}
