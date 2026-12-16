import 'dart:math';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:image/image.dart' as img;
import 'package:castwright/src/data/cover_thumbnails.dart';
import 'package:castwright/src/data/file_store.dart';

class _FakeStore implements ThumbnailStore {
  final Map<String, String> paths = {};
  @override
  Future<String?> coverThumbPath(String bookId) async => paths[bookId];
  @override
  Future<void> setCoverThumbPath(String bookId, String path) async =>
      paths[bookId] = path;
}

/// 1000x600 deterministic-noise JPEG (~2 MB) so the entropy-coded scan is
/// large enough to cut part-way through.
Uint8List _noiseJpeg() {
  final rng = Random(42);
  final image = img.Image(width: 1000, height: 600);
  for (final p in image) {
    p.setRgb(rng.nextInt(256), rng.nextInt(256), rng.nextInt(256));
  }
  return img.encodeJpg(image);
}

void main() {
  group('resizeJpegToWidth', () {
    test('downscales a large JPEG to the target width', () {
      final big = img.Image(width: 1000, height: 600);
      img.fill(big, color: img.ColorRgb8(10, 20, 30));
      final srcBytes = img.encodeJpg(big);

      final out = resizeJpegToWidth(srcBytes, 250);
      final decoded = img.decodeImage(Uint8List.fromList(out))!;
      expect(decoded.width, 250);
      expect(out.length, lessThan(srcBytes.length));
    });

    test('does not upscale an already-small image', () {
      final small = img.Image(width: 100, height: 80);
      final srcBytes = img.encodeJpg(small);
      final out = resizeJpegToWidth(srcBytes, 250);
      final decoded = img.decodeImage(Uint8List.fromList(out))!;
      expect(decoded.width, 100);
    });

    test('downscales a large PNG to the target width and re-encodes as JPEG', () {
      final big = img.Image(width: 1000, height: 600);
      img.fill(big, color: img.ColorRgb8(10, 20, 30));
      final srcBytes = img.encodePng(big);

      final out = resizeJpegToWidth(srcBytes, 250);
      final decoded = img.decodeImage(Uint8List.fromList(out))!;
      expect(decoded.width, 250);
      expect(img.findFormatForData(Uint8List.fromList(out)), img.ImageFormat.jpg);
    });

    test('returns non-image bytes unchanged', () {
      final srcBytes = 'not an image'.codeUnits;
      final out = resizeJpegToWidth(srcBytes, 250);
      expect(out, orderedEquals(srcBytes));
    });

    test('returns a header-only JPEG cut (40 bytes) unchanged', () {
      final truncated = _noiseJpeg().sublist(0, 40);
      expect(resizeJpegToWidth(truncated, 250), orderedEquals(truncated));
    });

    // The next two pin `image` 4.13 decode behaviour for a short cover body
    // (4.9.1 threw RangeError for both cuts).
    test('throws ImageException for a JPEG cut inside the headers (600 bytes)', () {
      final truncated = _noiseJpeg().sublist(0, 600);
      expect(() => resizeJpegToWidth(truncated, 250),
          throwsA(isA<img.ImageException>()));
    });

    test('partially decodes a JPEG cut after the scan start and re-encodes it', () {
      final full = _noiseJpeg();
      final truncated = full.sublist(0, full.length ~/ 2);
      final out = resizeJpegToWidth(truncated, 250);
      final decoded = img.decodeImage(Uint8List.fromList(out))!;
      expect(decoded.width, 250);
      expect(img.findFormatForData(Uint8List.fromList(out)), img.ImageFormat.jpg);
    });
  });

  group('ThumbnailCache', () {
    test('fetches + resizes + stores on first call, returns the cached path', () async {
      final fs = InMemoryFileStore();
      final store = _FakeStore();
      var fetches = 0;
      final cache = ThumbnailCache(
        fs: fs,
        store: store,
        root: '/data',
        fetch: (bookId) async {
          fetches++;
          return [1, 2, 3, 4];
        },
        resize: (src, width) => [9, 9], // fake resize for orchestration test
      );

      final path = await cache.ensureThumbnail('b1', coverUrl: '/api/books/b1/cover');
      expect(path, '/data/thumbs/b1.jpg');
      expect(await fs.read(path!), [9, 9]);
      expect(store.paths['b1'], path);
      expect(fetches, 1);
    });

    test('returns the cached file without re-fetching', () async {
      final fs = InMemoryFileStore();
      final store = _FakeStore();
      var fetches = 0;
      final cache = ThumbnailCache(
        fs: fs,
        store: store,
        root: '/data',
        fetch: (bookId) async {
          fetches++;
          return [1];
        },
        resize: (src, width) => [9],
      );

      await cache.ensureThumbnail('b1', coverUrl: '/api/books/b1/cover');
      await cache.ensureThumbnail('b1', coverUrl: '/api/books/b1/cover');
      expect(fetches, 1); // second call hit the cache
    });

    test('re-fetches when the recorded thumbnail file is missing', () async {
      final fs = InMemoryFileStore();
      final store = _FakeStore()..paths['b1'] = '/data/thumbs/b1.jpg';
      var fetches = 0;
      final cache = ThumbnailCache(
        fs: fs,
        store: store,
        root: '/data',
        fetch: (bookId) async {
          fetches++;
          return [1];
        },
        resize: (src, width) => [9],
      );

      await cache.ensureThumbnail('b1', coverUrl: '/api/books/b1/cover'); // path recorded but no file on disk
      expect(fetches, 1);
      expect(await fs.exists('/data/thumbs/b1.jpg'), isTrue);
    });
  });

  group('ThumbnailCache cover versions', () {
    late InMemoryFileStore fs;
    late _FakeStore store;
    late int fetches;
    late bool offline;
    late ThumbnailCache cache;

    setUp(() {
      fs = InMemoryFileStore();
      store = _FakeStore();
      fetches = 0;
      offline = false;
      cache = ThumbnailCache(
        fs: fs,
        store: store,
        root: '/data',
        fetch: (bookId) async {
          fetches++;
          if (offline) throw StateError('offline');
          return [fetches];
        },
        resize: (src, width) => src,
      );
    });

    String url(int v) => '/api/books/b1/cover?v=$v';

    Future<void> seedLegacy() async {
      await fs.writeBytes('/data/thumbs/b1.jpg', [7]);
      store.paths['b1'] = '/data/thumbs/b1.jpg';
    }

    test('re-fetches when the version changes and deletes the old file', () async {
      final first = await cache.ensureThumbnail('b1', coverUrl: url(1));
      final second = await cache.ensureThumbnail('b1', coverUrl: url(2));

      expect(first, '/data/thumbs/b1-1.jpg');
      expect(second, '/data/thumbs/b1-2.jpg');
      expect(fetches, 2);
      expect(await fs.read(second!), [2]);
      expect(await fs.exists(first!), isFalse);
      expect(store.paths['b1'], second);
    });

    test('same version fetches once', () async {
      final first = await cache.ensureThumbnail('b1', coverUrl: url(1));
      final second = await cache.ensureThumbnail('b1', coverUrl: url(1));

      expect(second, first);
      expect(fetches, 1);
    });

    test('null coverUrl returns the cached file and never fetches', () async {
      expect(await cache.ensureThumbnail('b1'), isNull);

      await fs.writeBytes('/data/thumbs/b1-5.jpg', [5]);
      store.paths['b1'] = '/data/thumbs/b1-5.jpg';

      expect(await cache.ensureThumbnail('b1'), '/data/thumbs/b1-5.jpg');
      expect(fetches, 0);
    });

    test('legacy <bookId>.jpg is served offline and replaced online', () async {
      await seedLegacy();

      expect(await cache.ensureThumbnail('b1'), '/data/thumbs/b1.jpg');
      expect(fetches, 0);

      expect(await cache.ensureThumbnail('b1', coverUrl: url(3)),
          '/data/thumbs/b1-3.jpg');
      expect(fetches, 1);
      expect(await fs.exists('/data/thumbs/b1.jpg'), isFalse);
    });

    test('failed fetch returns the stale file', () async {
      final old = await cache.ensureThumbnail('b1', coverUrl: url(1));
      offline = true;

      expect(await cache.ensureThumbnail('b1', coverUrl: url(2)), old);
      expect(fetches, 2);
      expect(await fs.exists(old!), isTrue);
      expect(store.paths['b1'], old);
    });

    test('failed fetch with nothing cached throws', () async {
      offline = true;

      await expectLater(cache.ensureThumbnail('b1', coverUrl: url(1)),
          throwsA(isA<StateError>()));
    });

    test('a coverUrl without v reuses any file and fetches only if none', () async {
      const plain = '/api/books/b1/cover';

      final first = await cache.ensureThumbnail('b1', coverUrl: plain);
      final second = await cache.ensureThumbnail('b1', coverUrl: plain);

      expect(first, '/data/thumbs/b1.jpg');
      expect(second, first);
      expect(fetches, 1);
    });
  });
}
