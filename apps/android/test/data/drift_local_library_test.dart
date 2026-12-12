import 'dart:convert';

import 'package:drift/native.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:castwright/src/data/drift_local_library.dart';
import 'package:castwright/src/data/file_store.dart';
import 'package:castwright/src/data/library_database.dart';
import 'package:castwright/src/domain/storage_policy.dart';

DriftLocalLibrary makeLib(FileStore fs) =>
    DriftLocalLibrary(LibraryDatabase(NativeDatabase.memory()), fs, root: '/data');

void main() {
  group('DriftLocalLibrary (LocalLibrary port)', () {
    test('records chapters + book updatedAt and reads them back', () async {
      final fs = InMemoryFileStore();
      final lib = makeLib(fs);
      // The downloaded file exists on disk before recording.
      await fs.writeBytes('/data/books/b1/u1/audio.mp3', [1, 2, 3]);
      await lib.setBookUpdatedAt('b1', '2026-06-06T10:00:00Z');
      await lib.recordChapter('b1', 'u1', 'fp1', 'audio.mp3');

      expect(await lib.syncedBookUpdatedAt(), {'b1': '2026-06-06T10:00:00Z'});
      expect(await lib.chapterFingerprints('b1'), {'u1': 'fp1'});
      await lib.close();
    });

    test('recordChapterMeta persists id/title/duration for offline + orders by id', () async {
      final fs = InMemoryFileStore();
      final lib = makeLib(fs);
      await fs.writeBytes('/data/books/b1/u2/audio.mp3', [1, 2]);
      await fs.writeBytes('/data/books/b1/u1/audio.mp3', [3, 4]);
      await lib.recordChapterMeta(
          bookId: 'b1', uuid: 'u2', chapterId: 2, title: 'Two',
          fingerprint: 'fp2', urlSuffix: 'audio.mp3', durationSec: 120.5);
      await lib.recordChapterMeta(
          bookId: 'b1', uuid: 'u1', chapterId: 1, title: 'One',
          fingerprint: 'fp1', urlSuffix: 'audio.mp3', durationSec: 60.0);

      final chs = await lib.chaptersForBook('b1');
      expect(chs.map((c) => c.uuid), ['u1', 'u2']); // ordered by chapterId
      expect(chs.first.title, 'One');
      expect(chs.last.durationSec, 120.5);
      await lib.close();
    });

    test('recordChapterMeta clears the finished flag on re-download', () async {
      final fs = InMemoryFileStore();
      final lib = makeLib(fs);
      await fs.writeBytes('/data/books/b1/u1/audio.mp3', [1]);
      await lib.recordChapterMeta(
          bookId: 'b1', uuid: 'u1', chapterId: 1, title: 'One',
          fingerprint: 'fp1', urlSuffix: 'audio.mp3', durationSec: 10);
      await lib.setChapterFinished('u1', true);
      await lib.recordChapterMeta(
          bookId: 'b1', uuid: 'u1', chapterId: 1, title: 'One',
          fingerprint: 'fp1b', urlSuffix: 'audio.mp3', durationSec: 11);

      final usage = await lib.bookUsages();
      expect(usage.single.chapters.single.finished, isFalse);
      await lib.close();
    });

    test('clearBookFinished clears the chapters\' finished flags (replay)', () async {
      final fs = InMemoryFileStore();
      final lib = makeLib(fs);
      await fs.writeBytes('/data/books/b1/u1/audio.mp3', [1]);
      await lib.recordChapter('b1', 'u1', 'fp1', 'audio.mp3');
      await lib.markBookFinished('b1');
      expect((await lib.bookUsages()).single.chapters.single.finished, isTrue);

      await lib.clearBookFinished('b1');
      expect((await lib.bookUsages()).single.chapters.single.finished, isFalse);
      await lib.close();
    });

    test('clearAllBooks evicts every book + its files', () async {
      final fs = InMemoryFileStore();
      final lib = makeLib(fs);
      await fs.writeBytes('/data/books/b1/u1/audio.mp3', [1]);
      await fs.writeBytes('/data/books/b2/u1/audio.mp3', [2]);
      await lib.recordChapter('b1', 'u1', 'fp1', 'audio.mp3');
      await lib.recordChapter('b2', 'u1', 'fp2', 'audio.mp3');
      expect((await lib.listBooks()).length, 2);

      await lib.clearAllBooks();
      expect(await lib.listBooks(), isEmpty);
      expect(await fs.read('/data/books/b1/u1/audio.mp3'), isNull);
      await lib.close();
    });

    test('recordChapter stats the on-disk file for byte accounting', () async {
      final fs = InMemoryFileStore();
      final lib = makeLib(fs);
      await fs.writeBytes('/data/books/b1/u1/audio.mp3', List.filled(500, 7));
      await lib.recordChapter('b1', 'u1', 'fp1', 'audio.mp3');

      final usages = await lib.bookUsages();
      expect(usages.single.chapters.single.bytes, 500);
      await lib.close();
    });

    test('audioPath matches the app-3 path scheme', () async {
      final lib = makeLib(InMemoryFileStore());
      expect(lib.audioPath('b1', 'u1', 'audio.m4a'), '/data/books/b1/u1/audio.m4a');
      await lib.close();
    });

    test('evictChapter deletes the file and forgets the chapter', () async {
      final fs = InMemoryFileStore();
      final lib = makeLib(fs);
      await fs.writeBytes('/data/books/b1/u1/audio.mp3', [1]);
      await lib.recordChapter('b1', 'u1', 'fp1', 'audio.mp3');

      await lib.evictChapter('b1', 'u1');
      expect(await lib.chapterFingerprints('b1'), isEmpty);
      expect(await fs.exists('/data/books/b1/u1/audio.mp3'), isFalse);
      await lib.close();
    });

    test('evictBook deletes all files and forgets the book + chapters', () async {
      final fs = InMemoryFileStore();
      final lib = makeLib(fs);
      await lib.setBookUpdatedAt('b1', 't');
      await fs.writeBytes('/data/books/b1/u1/audio.mp3', [1]);
      await lib.recordChapter('b1', 'u1', 'fp1', 'audio.mp3');

      await lib.evictBook('b1');
      expect(await lib.syncedBookUpdatedAt(), isEmpty);
      expect(await lib.chapterFingerprints('b1'), isEmpty);
      expect(await fs.exists('/data/books/b1/u1/audio.mp3'), isFalse);
      await lib.close();
    });

    test('savePeaks + loadPeaks round-trips; loadPeaks is null when unsaved', () async {
      final fs = InMemoryFileStore();
      final lib = makeLib(fs);
      await fs.writeBytes('/data/books/b1/u1/audio.mp3', [1]);
      await lib.recordChapterMeta(
          bookId: 'b1', uuid: 'u1', chapterId: 1, title: 'One',
          fingerprint: 'fp1', urlSuffix: 'audio.mp3', durationSec: 10);

      expect(await lib.loadPeaks('u1'), isNull); // nothing saved yet
      await lib.savePeaks('u1', [0.0, 0.5, 1.0]);
      expect(await lib.loadPeaks('u1'), [0.0, 0.5, 1.0]);
      await lib.close();
    });

    test('chaptersMissingPeaks returns only audio chapters (chapterId>0) lacking peaks', () async {
      final fs = InMemoryFileStore();
      final lib = makeLib(fs);
      await fs.writeBytes('/data/books/b1/u1/audio.mp3', [1]);
      await fs.writeBytes('/data/books/b1/u2/audio.mp3', [2]);
      // u1: has audio, no peaks → SHOULD appear.
      await lib.recordChapterMeta(
          bookId: 'b1', uuid: 'u1', chapterId: 1, title: 'One',
          fingerprint: 'fp1', urlSuffix: 'audio.mp3', durationSec: 10);
      // u2: has audio + peaks already → SHOULD NOT appear.
      await lib.recordChapterMeta(
          bookId: 'b1', uuid: 'u2', chapterId: 2, title: 'Two',
          fingerprint: 'fp2', urlSuffix: 'audio.mp3', durationSec: 10);
      await lib.savePeaks('u2', [1.0]);
      // u3: legacy/sync-engine row with chapterId 0 (no usable peaks URL) →
      // SHOULD NOT appear (excluded by the chapterId > 0 filter).
      await fs.writeBytes('/data/books/b1/u3/audio.mp3', [3]);
      await lib.recordChapter('b1', 'u3', 'fp3', 'audio.mp3'); // chapterId 0

      final missing = await lib.chaptersMissingPeaks();
      expect(missing.map((c) => c.uuid), ['u1']);
      expect(missing.single.bookId, 'b1');
      expect(missing.single.chapterId, 1);
      await lib.close();
    });
  });

  group('DriftLocalLibrary (app-4 store)', () {
    test('markPlayed and setChapterFinished surface in bookUsages', () async {
      final fs = InMemoryFileStore();
      final lib = makeLib(fs);
      await fs.writeBytes('/data/books/b1/u1/audio.mp3', [1, 2]);
      await lib.recordChapter('b1', 'u1', 'fp1', 'audio.mp3');
      await lib.markPlayed('b1', '2026-06-06T12:00:00Z');
      await lib.setChapterFinished('u1', true);

      final usage = (await lib.bookUsages()).single;
      expect(usage.lastPlayedAt, '2026-06-06T12:00:00Z');
      expect(usage.chapters.single.finished, isTrue);
      await lib.close();
    });

    test('applyEviction drops a chapter file (keeps row) and evicts a book', () async {
      final fs = InMemoryFileStore();
      final lib = makeLib(fs);
      await fs.writeBytes('/data/books/b1/u1/audio.mp3', [1, 2, 3]);
      await fs.writeBytes('/data/books/b2/u9/audio.mp3', [9]);
      await lib.recordChapter('b1', 'u1', 'fp1', 'audio.mp3');
      await lib.setBookUpdatedAt('b1', 't');
      await lib.recordChapter('b2', 'u9', 'fp9', 'audio.mp3');
      await lib.setBookUpdatedAt('b2', 't');
      await lib.setChapterFinished('u1', true); // a plan only drops finished chapters

      await lib.applyEviction(const EvictionPlan(
        chapterFilesToDrop: [ChapterRef('b1', 'u1')],
        booksToEvict: ['b2'],
      ));

      // b1/u1 file gone but the row stays (fingerprint cleared, bytes 0).
      expect(await fs.exists('/data/books/b1/u1/audio.mp3'), isFalse);
      expect(await lib.chapterFingerprints('b1'), {'u1': ''});
      final b1 = (await lib.bookUsages()).firstWhere((b) => b.bookId == 'b1');
      expect(b1.chapters.single.bytes, 0);
      // b2 fully gone.
      expect(await fs.exists('/data/books/b2/u9/audio.mp3'), isFalse);
      expect((await lib.syncedBookUpdatedAt()).containsKey('b2'), isFalse);
      await lib.close();
    });

    group('applyEviction re-checks at deletion time (#5535)', () {
      Future<(InMemoryFileStore, DriftLocalLibrary)> seed() async {
        final fs = InMemoryFileStore();
        final lib = makeLib(fs);
        await fs.writeBytes('/data/books/X/u1/audio.mp3', [1, 2, 3]);
        await lib.recordChapter('X', 'u1', 'fp1', 'audio.mp3');
        await lib.setChapterFinished('u1', true);
        await fs.writeBytes('/data/books/Y/u9/audio.mp3', [9]);
        await lib.recordChapter('Y', 'u9', 'fp9', 'audio.mp3');
        await lib.setBookUpdatedAt('Y', 't');
        return (fs, lib);
      }

      const plan = EvictionPlan(
        chapterFilesToDrop: [ChapterRef('X', 'u1')],
        booksToEvict: ['Y'],
      );

      test('a book held after planning keeps its chapter file and row', () async {
        final (fs, lib) = await seed();
        final removed = await lib.applyEviction(plan, isHeld: (b) => b == 'X');
        expect(await fs.exists('/data/books/X/u1/audio.mp3'), isTrue);
        expect(await lib.chapterFingerprints('X'), {'u1': 'fp1'});
        // Y was not held: still evicted.
        expect(await fs.exists('/data/books/Y/u9/audio.mp3'), isFalse);
        expect(removed, isTrue);
        await lib.close();
      });

      test('a book held after planning is not evicted', () async {
        final (fs, lib) = await seed();
        final removed = await lib.applyEviction(plan, isHeld: (b) => b == 'Y');
        expect(await fs.exists('/data/books/Y/u9/audio.mp3'), isTrue);
        expect((await lib.syncedBookUpdatedAt()).containsKey('Y'), isTrue);
        // X was not held and is still finished: dropped.
        expect(await fs.exists('/data/books/X/u1/audio.mp3'), isFalse);
        expect(removed, isTrue);
        await lib.close();
      });

      test('a chapter un-finished after planning survives', () async {
        final (fs, lib) = await seed();
        await lib.setChapterFinished('u1', false); // replay between plan and apply
        await lib.applyEviction(plan);
        expect(await fs.exists('/data/books/X/u1/audio.mp3'), isTrue);
        expect(await lib.chapterFingerprints('X'), {'u1': 'fp1'});
        await lib.close();
      });

      test('positive control: un-held, still-finished items are deleted', () async {
        final (fs, lib) = await seed();
        final removed = await lib.applyEviction(plan, isHeld: (_) => false);
        expect(await fs.exists('/data/books/X/u1/audio.mp3'), isFalse);
        expect(await lib.chapterFingerprints('X'), {'u1': ''});
        expect(await fs.exists('/data/books/Y/u9/audio.mp3'), isFalse);
        expect(removed, isTrue);
        await lib.close();
      });

      test('returns false when every planned item was skipped', () async {
        final (_, lib) = await seed();
        final removed = await lib.applyEviction(plan, isHeld: (_) => true);
        expect(removed, isFalse);
        await lib.close();
      });
    });

    test('a finished book re-downloaded then enforced keeps its audio (auto-delete on)',
        () async {
      final fs = InMemoryFileStore();
      final lib = makeLib(fs);
      Future<void> download() async {
        for (final u in ['u1', 'u2']) {
          await fs.writeBytes('/data/books/A/$u/audio.mp3', [1, 2, 3]);
          await lib.recordChapterMeta(
              bookId: 'A', uuid: u, chapterId: u == 'u1' ? 1 : 2, title: u,
              fingerprint: 'fp$u', urlSuffix: 'audio.mp3');
        }
      }

      Future<void> enforce({Set<String> protect = const {}}) async =>
          lib.applyEviction(planStorageEviction(
            books: await lib.bookUsages(),
            capBytes: 1 << 30,
            autoDeleteFinished: true,
            keepRecentBooks: 1,
            protectedBookIds: protect,
          ));

      await download();
      await lib.markBookFinished('A');
      await enforce();
      expect(await fs.exists('/data/books/A/u1/audio.mp3'), isFalse);

      await lib.clearBookFinished('A'); // user replays
      await download(); // downloadBook step
      await enforce(protect: {'A'}); // enforceStorageCap right after it

      expect(await fs.exists('/data/books/A/u1/audio.mp3'), isTrue);
      expect(await fs.exists('/data/books/A/u2/audio.mp3'), isTrue);
      expect(await lib.chapterFingerprints('A'), {'u1': 'fpu1', 'u2': 'fpu2'});
      await lib.close();
    });

    test('listBooks returns display metadata set via upsertBookMeta', () async {
      final lib = makeLib(InMemoryFileStore());
      await lib.upsertBookMeta(
        bookId: 'b1',
        title: 'Title',
        author: 'Author',
        series: 'Saga',
        seriesPosition: 3,
      );
      final books = await lib.listBooks();
      expect(books.single.bookId, 'b1');
      expect(books.single.title, 'Title');
      expect(books.single.author, 'Author');
      expect(books.single.series, 'Saga');
      expect(books.single.seriesPosition, 3);
      await lib.close();
    });

    test('cover thumbnail path round-trips', () async {
      final lib = makeLib(InMemoryFileStore());
      await lib.setBookUpdatedAt('b1', 't');
      await lib.setCoverThumbPath('b1', '/data/thumbs/b1.jpg');
      expect(await lib.coverThumbPath('b1'), '/data/thumbs/b1.jpg');
      await lib.close();
    });

    test('totalBytes sums all chapter bytes', () async {
      final fs = InMemoryFileStore();
      final lib = makeLib(fs);
      await fs.writeBytes('/data/books/b1/u1/audio.mp3', List.filled(100, 1));
      await fs.writeBytes('/data/books/b2/u2/audio.mp3', List.filled(250, 1));
      await lib.recordChapter('b1', 'u1', 'fp', 'audio.mp3');
      await lib.recordChapter('b2', 'u2', 'fp', 'audio.mp3');
      expect(await lib.totalBytes(), 350);
      await lib.close();
    });
  });

  group('DriftLocalLibrary (Android Auto browse support)', () {
    test('mostRecentlyPlayedBookId returns the book with the latest playback updatedAt',
        () async {
      final lib = makeLib(InMemoryFileStore());
      await lib.savePlayback('b1', 'u1', 1000, '2026-06-10T10:00:00Z');
      await lib.savePlayback('b2', 'u2', 2000, '2026-06-12T09:00:00Z');
      await lib.savePlayback('b3', 'u3', 500, '2026-06-11T08:00:00Z');

      expect(await lib.mostRecentlyPlayedBookId(), 'b2');
      await lib.close();
    });

    test('mostRecentlyPlayedBookId is null when nothing has been played', () async {
      final lib = makeLib(InMemoryFileStore());
      expect(await lib.mostRecentlyPlayedBookId(), isNull);
      await lib.close();
    });

    test('chaptersForBook exposes downloaded bytes — 0 after a file is evicted',
        () async {
      final fs = InMemoryFileStore();
      final lib = makeLib(fs);
      await fs.writeBytes('/data/books/b1/u1/audio.mp3', List.filled(300, 1));
      await lib.recordChapterMeta(
          bookId: 'b1', uuid: 'u1', chapterId: 1, title: 'One',
          fingerprint: 'fp', urlSuffix: 'audio.mp3');

      expect((await lib.chaptersForBook('b1')).single.bytes, 300);
      await lib.setChapterFinished('u1', true); // a plan only drops finished chapters

      // Eviction drops the file but keeps the row at bytes=0 — must read as 0.
      await lib.applyEviction(const EvictionPlan(
        chapterFilesToDrop: [ChapterRef('b1', 'u1')],
        booksToEvict: [],
      ));
      expect((await lib.chaptersForBook('b1')).single.bytes, 0);
      await lib.close();
    });
  });

  group('DriftLocalLibrary (app-19 cross-device finished-sync)', () {
    test('setBookSyncState persists finished+hidden; listBooks surfaces finished', () async {
      final lib = makeLib(InMemoryFileStore());
      await lib.upsertBookMeta(bookId: 'b1', title: 'T', author: 'A', series: '', seriesPosition: null);
      await lib.setBookSyncState('b1', finished: true, hidden: false);
      expect((await lib.listBooks()).single.finished, isTrue);
      await lib.close();
    });

    test('markPlayed clears hidden but NOT finished', () async {
      final lib = makeLib(InMemoryFileStore());
      await lib.upsertBookMeta(bookId: 'b1', title: 'T', author: 'A', series: '', seriesPosition: null);
      await lib.setBookSyncState('b1', finished: true, hidden: true);
      await lib.markPlayed('b1', '2026-06-20T12:00:00Z');
      final b = (await lib.listBooks()).single;
      expect(b.hidden, isFalse);
      expect(b.finished, isTrue);
      await lib.close();
    });
  });

  group('DriftLocalLibrary (app-14 finished-shelf)', () {
    test('setBookHidden persists and surfaces via listBooks', () async {
      final lib = makeLib(InMemoryFileStore());
      await lib.upsertBookMeta(
          bookId: 'b1', title: 'T', author: 'A', series: '', seriesPosition: null);
      expect((await lib.listBooks()).single.hidden, isFalse);
      await lib.setBookHidden('b1', true);
      expect((await lib.listBooks()).single.hidden, isTrue);
      await lib.close();
    });

    test('markPlayed clears hidden (replay restores the book)', () async {
      final lib = makeLib(InMemoryFileStore());
      await lib.upsertBookMeta(
          bookId: 'b1', title: 'T', author: 'A', series: '', seriesPosition: null);
      await lib.setBookHidden('b1', true);
      await lib.markPlayed('b1', '2026-06-20T12:00:00Z');
      expect((await lib.listBooks()).single.hidden, isFalse);
      await lib.close();
    });

    test('markBookFinished ticks every chapter and hides the book', () async {
      final lib = makeLib(InMemoryFileStore());
      await lib.upsertBookMeta(
          bookId: 'b1', title: 'T', author: 'A', series: '', seriesPosition: null);
      await lib.recordChapterMeta(
          bookId: 'b1', uuid: 'u1', chapterId: 1, title: 'One',
          fingerprint: 'fp', urlSuffix: 'audio.mp3', durationSec: 10);
      await lib.recordChapterMeta(
          bookId: 'b1', uuid: 'u2', chapterId: 2, title: 'Two',
          fingerprint: 'fp', urlSuffix: 'audio.mp3', durationSec: 10);
      await lib.markBookFinished('b1');
      expect(await lib.finishedChapterUuids('b1'), {'u1', 'u2'});
      expect((await lib.listBooks()).single.hidden, isTrue);
      await lib.close();
    });
  });

  group('DriftLocalLibrary (player cues)', () {
    test('finishedChapterUuids returns only chapters flagged finished', () async {
      final lib = DriftLocalLibrary(
          LibraryDatabase(NativeDatabase.memory()), InMemoryFileStore(),
          root: '/t');
      await lib.recordChapterMeta(
          bookId: 'b1', uuid: 'u1', chapterId: 1, title: 'One',
          fingerprint: 'demo|10', urlSuffix: 'audio.mp3', durationSec: 100);
      await lib.recordChapterMeta(
          bookId: 'b1', uuid: 'u2', chapterId: 2, title: 'Two',
          fingerprint: 'demo|10', urlSuffix: 'audio.mp3', durationSec: 100);
      await lib.recordChapterMeta(
          bookId: 'b2', uuid: 'u3', chapterId: 1, title: 'Other',
          fingerprint: 'demo|10', urlSuffix: 'audio.mp3', durationSec: 100);

      await lib.setChapterFinished('u1', true);
      await lib.setChapterFinished('u3', true); // different book

      expect(await lib.finishedChapterUuids('b1'), {'u1'});
    });
  });

  group('DriftLocalLibrary legacy JSON import', () {
    test('imports an app-3 sync-state.json then deletes it', () async {
      final fs = InMemoryFileStore();
      // Seed the app-3 JSON snapshot shape.
      final legacy = {
        'books': {
          'b1': {
            'updatedAt': '2026-06-06T10:00:00Z',
            'chapters': {
              'u1': {'fingerprint': 'fp1', 'urlSuffix': 'audio.mp3'},
            },
          },
        },
      };
      await fs.writeBytes('/data/sync-state.json', utf8.encode(jsonEncode(legacy)));
      await fs.writeBytes('/data/books/b1/u1/audio.mp3', [1, 2, 3, 4]);

      final lib = makeLib(fs);
      await lib.importLegacyJsonIfPresent();

      expect(await lib.syncedBookUpdatedAt(), {'b1': '2026-06-06T10:00:00Z'});
      expect(await lib.chapterFingerprints('b1'), {'u1': 'fp1'});
      // bytes picked up from the on-disk file.
      expect((await lib.bookUsages()).single.chapters.single.bytes, 4);
      // The legacy file is removed so the import runs once.
      expect(await fs.exists('/data/sync-state.json'), isFalse);
      await lib.close();
    });

    test('is a no-op when there is no legacy file', () async {
      final lib = makeLib(InMemoryFileStore());
      await lib.importLegacyJsonIfPresent(); // must not throw
      expect(await lib.syncedBookUpdatedAt(), isEmpty);
      await lib.close();
    });
  });

  // ── Task 5: isBookFinished / clearBookFinished ────────────────────────────

  group('isBookFinished / clearBookFinished', () {
    test('isBookFinished returns true after setBookSyncState with finished:true',
        () async {
      final lib = makeLib(InMemoryFileStore());
      await lib.upsertBookMeta(
          bookId: 'b1',
          title: 'T',
          author: 'A',
          series: '',
          seriesPosition: null);
      // Simulate a server pull that set finished:true on this book.
      await lib.setBookSyncState('b1', finished: true, hidden: true);
      expect(await lib.isBookFinished('b1'), isTrue);
      await lib.close();
    });

    test('isBookFinished returns true after markBookFinished (every chapter ticked)',
        () async {
      final lib = makeLib(InMemoryFileStore());
      await lib.upsertBookMeta(
          bookId: 'b1',
          title: 'T',
          author: 'A',
          series: '',
          seriesPosition: null);
      // markBookFinished sets hidden=true and finished=true (the local finish
      // that precedes any server pull).
      await lib.recordChapterMeta(
          bookId: 'b1',
          uuid: 'u1',
          chapterId: 1,
          title: 'One',
          fingerprint: 'fp',
          urlSuffix: 'audio.mp3');
      await lib.markBookFinished('b1');
      final b = (await lib.listBooks()).single;
      expect(b.hidden, isTrue,
          reason: 'sanity: markBookFinished sets hidden=true');
      expect(b.finished, isTrue,
          reason: 'markBookFinished also sets the book own finished');
      expect(await lib.isBookFinished('b1'), isTrue,
          reason: 'every chapter ticked finished is a truly finished book');
      await lib.close();
    });

    // A book finished offline fails its finished:true POST, and the next pull
    // writes books.finished=false while every chapter stays ticked: the
    // all-chapters-ticked branch is what still reads it as finished (#5110).
    test('isBookFinished is true when a pull overwrites books.finished but every chapter is ticked',
        () async {
      final lib = makeLib(InMemoryFileStore());
      await lib.recordChapterMeta(
          bookId: 'b1',
          uuid: 'u1',
          chapterId: 1,
          title: 'One',
          fingerprint: 'fp',
          urlSuffix: 'audio.mp3');
      await lib.markBookFinished('b1');
      await lib.setBookSyncState('b1', finished: false, hidden: false);
      expect((await lib.listBooks()).single.finished, isFalse,
          reason: 'sanity: the pull cleared the book own flag');
      expect(await lib.isBookFinished('b1'), isTrue);
      await lib.close();
    });

    // clearBookFinished announces the release so an open pane re-reads its ticks.
    test('clearBookFinished emits the released book on bookReleased', () async {
      final lib = makeLib(InMemoryFileStore());
      final seen = <String>[];
      final sub = lib.bookReleased.listen(seen.add);
      await lib.clearBookFinished('b1');
      await Future<void>.delayed(Duration.zero);
      expect(seen, ['b1']);
      await sub.cancel();
      await lib.close();
    });

    // A book with no chapter rows (its download removed, then streamed to the
    // end) must read as finished before the next pull (#5110).
    test('isBookFinished is true after markBookFinished on a book with no chapter rows',
        () async {
      final lib = makeLib(InMemoryFileStore());
      await lib.markBookFinished('b1');
      expect(await lib.isBookFinished('b1'), isTrue);
      await lib.close();
    });

    // Owner decision 2026-12-06 (#5110): a manual "Remove from Continue
    // listening" sets hidden on a mid-book book; that is not finished.
    test('isBookFinished is false for a book only hidden from the shelf',
        () async {
      final lib = makeLib(InMemoryFileStore());
      await lib.recordChapterMeta(
          bookId: 'b1',
          uuid: 'u1',
          chapterId: 1,
          title: 'One',
          fingerprint: 'fp',
          urlSuffix: 'audio.mp3');
      await lib.recordChapterMeta(
          bookId: 'b1',
          uuid: 'u2',
          chapterId: 2,
          title: 'Two',
          fingerprint: 'fp2',
          urlSuffix: 'audio.mp3');
      await lib.setChapterFinished('u1', true);
      await lib.setBookHidden('b1', true);
      expect(await lib.isBookFinished('b1'), isFalse);
      await lib.close();
    });

    test('clearBookFinished clears BOTH finished and hidden; isBookFinished reflects it',
        () async {
      final lib = makeLib(InMemoryFileStore());
      await lib.upsertBookMeta(
          bookId: 'b1',
          title: 'T',
          author: 'A',
          series: '',
          seriesPosition: null);
      // Simulate a server pull that set finished:true.
      await lib.setBookSyncState('b1', finished: true, hidden: true);
      expect(await lib.isBookFinished('b1'), isTrue,
          reason: 'sanity: finished after setBookSyncState(finished:true)');
      await lib.clearBookFinished('b1');
      expect(await lib.isBookFinished('b1'), isFalse,
          reason: 'clearBookFinished must clear the finished state');
      final b = (await lib.listBooks()).single;
      expect(b.finished, isFalse,
          reason: 'clearBookFinished must set finished=false');
      expect(b.hidden, isFalse,
          reason: 'clearBookFinished must also set hidden=false');
      await lib.close();
    });

    test('isBookFinished returns false for a book that was never finished',
        () async {
      final lib = makeLib(InMemoryFileStore());
      await lib.upsertBookMeta(
          bookId: 'b1',
          title: 'T',
          author: 'A',
          series: '',
          seriesPosition: null);
      expect(await lib.isBookFinished('b1'), isFalse);
      await lib.close();
    });
  });
}
