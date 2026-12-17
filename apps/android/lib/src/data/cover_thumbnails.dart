import 'dart:typed_data';

import 'package:image/image.dart' as img;

import 'file_store.dart';

/// Minimal store seam the thumbnail cache reads/writes — satisfied by
/// [DriftLocalLibrary] without changes.
abstract class ThumbnailStore {
  Future<String?> coverThumbPath(String bookId);
  Future<void> setCoverThumbPath(String bookId, String path);
}

/// Fetches the full-resolution cover bytes for a book (the cert-pinned
/// `GET /api/books/:id/cover`). Injectable for tests.
typedef CoverFetcher = Future<List<int>> Function(String bookId);

/// Downscales source JPEG bytes to a target width. Injectable so the cache
/// orchestration tests without real image decoding.
typedef JpegResizer = List<int> Function(List<int> src, int targetWidth);

/// Caches a small (~250 px) cover thumbnail per book for lists/grids and the
/// lock-screen media session — fetching the full-res cover once per cover
/// version and downscaling on-device (the D11 server `?width=` resize is a later
/// optimization). The full-res cover is fetched separately only for the
/// now-playing screen.
class ThumbnailCache {
  ThumbnailCache({
    required FileStore fs,
    required ThumbnailStore store,
    required CoverFetcher fetch,
    String root = '',
    int width = 250,
    JpegResizer? resize,
  })  : _fileStore = fs,
        _thumbStore = store,
        _fetcher = fetch,
        _rootPath = root,
        _targetWidth = width,
        _resize = resize ?? resizeJpegToWidth;

  final FileStore _fileStore;
  final ThumbnailStore _thumbStore;
  final CoverFetcher _fetcher;
  final String _rootPath;
  final int _targetWidth;
  final JpegResizer _resize;

  /// Returns the on-disk path to the book's thumbnail, fetching (then
  /// downscaling and writing) it when the cache does not match [coverUrl].
  ///
  /// [coverUrl] is the manifest's cover URL; its integer `v` query changes with
  /// every cover change. Files are `thumbs/<bookId>-<v>.jpg`; a `<bookId>.jpg`
  /// is of unknown version.
  ///
  /// - null (local snapshot, offline): the cached file or null; never fetches.
  /// - with `v`: the cached file if it is that version, else a fetch that
  ///   replaces it. A failed fetch returns the stale file.
  /// - without `v` (older server): any cached file, else a fetch.
  Future<String?> ensureThumbnail(String bookId, {String? coverUrl}) async {
    final cached = await _cachedPath(bookId);
    if (coverUrl == null) return cached;

    final v = int.tryParse(Uri.tryParse(coverUrl)?.queryParameters['v'] ?? '');
    final name = v == null ? '$bookId.jpg' : '$bookId-$v.jpg';
    if (cached != null && (v == null || cached.endsWith('/thumbs/$name'))) {
      return cached;
    }

    final path = '$_rootPath/thumbs/$name';
    try {
      final src = await _fetcher(bookId);
      await _fileStore.writeBytes(path, _resize(src, _targetWidth));
      await _thumbStore.setCoverThumbPath(bookId, path);
    } catch (_) {
      if (cached != null) return cached;
      rethrow;
    }
    if (cached != null) await _fileStore.delete(cached);
    return path;
  }

  /// The recorded thumbnail, or a legacy `<bookId>.jpg`, if it is on disk.
  /// [FileStore] cannot list a directory, so those are the only two handles.
  Future<String?> _cachedPath(String bookId) async {
    final recorded = await _thumbStore.coverThumbPath(bookId);
    for (final path in [recorded, '$_rootPath/thumbs/$bookId.jpg']) {
      if (path != null && await _fileStore.exists(path)) return path;
    }
    return null;
  }
}

/// Decode [src], downscale to [targetWidth] (never upscaling), and re-encode as
/// JPEG. Returns [src] unchanged if `decodeImage` finds no recognisable image
/// (non-image bytes, or a JPEG cut inside its header). A JPEG cut mid-header
/// may throw (`ImageException`), and one cut inside the scan is decoded
/// partially and re-encoded; callers must handle the throw.
List<int> resizeJpegToWidth(List<int> src, int targetWidth) {
  final decoded = img.decodeImage(Uint8List.fromList(src));
  if (decoded == null) return src;
  final resized = decoded.width <= targetWidth
      ? decoded
      : img.copyResize(decoded, width: targetWidth);
  return img.encodeJpg(resized, quality: 80);
}
