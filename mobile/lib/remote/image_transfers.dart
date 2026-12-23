import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';

import 'models.dart';
import 'remote_client.dart';

typedef ImageChunkReader = Future<List<int>> Function(int offset, int length);

typedef TransferProgress = void Function(int complete, int total);

class ImageUpload {
  const ImageUpload({
    required this.transferId,
    required this.mime,
    required this.size,
  });

  final String transferId;
  final String mime;
  final int size;
}

class ImageDownload {
  const ImageDownload({required this.mime, required this.bytes});

  final String mime;
  final Uint8List bytes;
  int get size => bytes.length;
}

class ImageTransferException implements Exception {
  const ImageTransferException(this.message);

  final String message;

  @override
  String toString() => message;
}

/// Sequential 128 KiB image transfer using the current authenticated WSS.
///
/// Each request is acknowledged before the next chunk is sent or requested.
/// The caller supplies original image bytes; this class never resizes or
/// transcodes them.
class ImageTransferClient {
  const ImageTransferClient(this.client);

  static const int maxImageBytes = 32 * 1024 * 1024;
  final RemoteClient client;

  Future<ImageUpload> upload({
    required String instanceId,
    required String sessionId,
    required String mime,
    required String name,
    required int size,
    required ImageChunkReader readChunk,
    bool Function()? isCurrent,
    TransferProgress? onProgress,
  }) async {
    _validateMetadata(mime, size);
    _checkCurrent(isCurrent);

    String? transferId;
    try {
      final begin = await client.requestRoute(
        instanceId,
        'image_begin',
        sessionId,
        fields: {'mime': mime, 'size': size, if (name.isNotEmpty) 'name': name},
      );
      _throwIfError(begin);
      transferId = _string(begin, 'transferId');
      if (begin['type'] != 'image_upload' ||
          begin['sessionId'] != sessionId ||
          transferId.isEmpty ||
          begin['nextOffset'] != 0) {
        throw const ImageTransferException('图片上传初始化响应无效。');
      }
      onProgress?.call(0, size);

      var offset = 0;
      while (offset < size) {
        _checkCurrent(isCurrent);
        final length = math.min(RemoteClient.imageChunkBytes, size - offset);
        final bytes = await readChunk(offset, length);
        if (bytes.length != length) {
          throw const ImageTransferException('所选图片在上传时发生变化。');
        }
        if (offset == 0 && !_matchesMime(bytes, mime)) {
          throw const ImageTransferException('图片 MIME 与原始文件内容不匹配。');
        }
        final response = await client.requestRoute(
          instanceId,
          'image_chunk',
          sessionId,
          fields: {
            'transferId': transferId,
            'offset': offset,
            'data': base64Encode(bytes),
          },
        );
        _throwIfError(response);
        final nextOffset = offset + length;
        if (response['type'] != 'image_upload' ||
            response['sessionId'] != sessionId ||
            response['transferId'] != transferId ||
            response['nextOffset'] != nextOffset) {
          throw const ImageTransferException('图片上传分块确认无效。');
        }
        offset = nextOffset;
        onProgress?.call(offset, size);
      }

      _checkCurrent(isCurrent);
      return ImageUpload(transferId: transferId, mime: mime, size: size);
    } catch (_) {
      if (transferId != null && client.isOpen) {
        await cancel(
          instanceId: instanceId,
          sessionId: sessionId,
          transferId: transferId,
          quiet: true,
        );
      }
      rethrow;
    }
  }

  Future<ImageDownload> download({
    required String instanceId,
    required String sessionId,
    required String attachmentId,
    bool Function()? isCurrent,
    TransferProgress? onProgress,
  }) async {
    var offset = 0;
    int? size;
    String? mime;
    final contents = BytesBuilder(copy: false);
    while (size == null || offset < size) {
      _checkCurrent(isCurrent);
      final response = await client.requestRoute(
        instanceId,
        'attachment',
        sessionId,
        fields: {'attachmentId': attachmentId, 'offset': offset},
      );
      _throwIfError(response);
      if (response['type'] != 'attachment_chunk' ||
          response['sessionId'] != sessionId ||
          response['attachmentId'] != attachmentId ||
          response['offset'] != offset) {
        throw const ImageTransferException('图片附件分块响应无效。');
      }
      final responseSize = response['size'];
      final responseMime = response['mime'];
      final encoded = response['data'];
      if (responseSize is! int ||
          responseSize <= 0 ||
          responseSize > maxImageBytes ||
          responseMime is! String ||
          !responseMime.startsWith('image/') ||
          encoded is! String ||
          (size != null && responseSize != size) ||
          (mime != null && responseMime != mime)) {
        throw const ImageTransferException('图片附件元数据不一致。');
      }
      size = responseSize;
      mime = responseMime;
      final chunk = _decodeChunk(encoded);
      final expected = math.min(RemoteClient.imageChunkBytes, size - offset);
      if (chunk.length != expected) {
        throw const ImageTransferException('图片附件分块长度无效。');
      }
      if (offset == 0 && !_matchesMime(chunk, mime)) {
        throw const ImageTransferException('图片 MIME 与附件内容不匹配。');
      }
      contents.add(chunk);
      offset += chunk.length;
      onProgress?.call(offset, size);
    }
    _checkCurrent(isCurrent);
    return ImageDownload(mime: mime!, bytes: contents.takeBytes());
  }

  Future<void> cancel({
    required String instanceId,
    required String sessionId,
    required String transferId,
    bool quiet = false,
  }) async {
    try {
      final response = await client.requestRoute(
        instanceId,
        'image_cancel',
        sessionId,
        fields: {'transferId': transferId},
      );
      _throwIfError(response);
      if (response['type'] != 'ack') {
        throw const ImageTransferException('图片上传取消响应无效。');
      }
    } catch (_) {
      if (!quiet) rethrow;
    }
  }

  static void _validateMetadata(String mime, int size) {
    if (!mime.startsWith('image/') || size <= 0 || size > maxImageBytes) {
      throw const ImageTransferException('图片格式无效或大小超过 32 MiB；原图不会被压缩。');
    }
  }

  static void _checkCurrent(bool Function()? isCurrent) {
    if (isCurrent != null && !isCurrent()) {
      throw const ImageTransferException('会话已切换，图片传输已取消。');
    }
  }

  static void _throwIfError(JsonMap response) {
    if (response['type'] == 'error') {
      throw ImageTransferException('${response['message'] ?? '图片传输失败'}');
    }
  }

  static String _string(JsonMap json, String key) =>
      json[key] is String ? json[key]! as String : '';

  static Uint8List _decodeChunk(String encoded) {
    final bytes = base64Decode(encoded);
    if (bytes.length > RemoteClient.imageChunkBytes) {
      throw const ImageTransferException('图片分块超过 128 KiB。');
    }
    return bytes;
  }

  static bool _matchesMime(List<int> bytes, String mime) {
    bool starts(List<int> signature) {
      if (bytes.length < signature.length) return false;
      for (var index = 0; index < signature.length; index++) {
        if (bytes[index] != signature[index]) return false;
      }
      return true;
    }

    final normalizedMime = mime.toLowerCase();
    switch (normalizedMime) {
      case 'image/jpeg':
      case 'image/jpg':
        return starts(const [0xff, 0xd8, 0xff]);
      case 'image/png':
        return starts(const [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      case 'image/gif':
        return starts(const [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
            starts(const [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
      case 'image/webp':
        return bytes.length >= 12 &&
            starts(const [0x52, 0x49, 0x46, 0x46]) &&
            String.fromCharCodes(bytes.sublist(8, 12)) == 'WEBP';
      case 'image/bmp':
        return starts(const [0x42, 0x4d]);
      case 'image/tiff':
        return starts(const [0x49, 0x49, 0x2a, 0x00]) ||
            starts(const [0x4d, 0x4d, 0x00, 0x2a]);
      case 'image/heic':
      case 'image/heif':
      case 'image/avif':
        if (bytes.length < 12 ||
            String.fromCharCodes(bytes.sublist(4, 8)) != 'ftyp') {
          return false;
        }
        final brand = String.fromCharCodes(bytes.sublist(8, 12));
        return normalizedMime == 'image/avif'
            ? brand == 'avif' || brand == 'avis'
            : brand.startsWith('hei') || brand == 'mif1' || brand == 'msf1';
      default:
        return false;
    }
  }
}
