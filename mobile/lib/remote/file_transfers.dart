import 'dart:convert';
import 'dart:math' as math;

import 'models.dart';
import 'remote_client.dart';

typedef FileChunkReader = Future<List<int>> Function(int offset, int length);

typedef FileTransferProgress = void Function(int complete, int total);

class FileUpload {
  const FileUpload({
    required this.transferId,
    required this.mime,
    required this.size,
  });

  final String transferId;
  final String mime;
  final int size;
}

class FileTransferException implements Exception {
  const FileTransferException(this.message);

  final String message;

  @override
  String toString() => message;
}

/// Sequential 128 KiB generic file transfer over the authenticated WSS.
class FileTransferClient {
  const FileTransferClient(this.client);

  static const int maxFileBytes = 32 * 1024 * 1024;
  static const int maxStagedBytes = 64 * 1024 * 1024;
  static const int maxFiles = 32;

  final RemoteClient client;

  Future<FileUpload> upload({
    required String instanceId,
    required String sessionId,
    required String mime,
    required String name,
    required int size,
    required FileChunkReader readChunk,
    bool Function()? isCurrent,
    FileTransferProgress? onProgress,
  }) async {
    _validateMetadata(mime, name, size);
    _checkCurrent(isCurrent);

    String? transferId;
    try {
      final begin = await client.requestRoute(
        instanceId,
        'file_begin',
        sessionId,
        fields: {'mime': mime, 'name': name, 'size': size},
      );
      _throwIfError(begin);
      transferId = _string(begin, 'transferId');
      if (begin['type'] != 'file_upload' ||
          begin['sessionId'] != sessionId ||
          transferId.isEmpty ||
          begin['nextOffset'] != 0) {
        throw const FileTransferException('文件上传初始化响应无效。');
      }
      onProgress?.call(0, size);

      var offset = 0;
      while (offset < size) {
        _checkCurrent(isCurrent);
        final length = math.min(RemoteClient.imageChunkBytes, size - offset);
        final bytes = await readChunk(offset, length);
        if (bytes.length != length) {
          throw const FileTransferException('所选文件在上传时发生变化。');
        }
        final response = await client.requestRoute(
          instanceId,
          'file_chunk',
          sessionId,
          fields: {
            'transferId': transferId,
            'offset': offset,
            'data': base64Encode(bytes),
          },
        );
        _throwIfError(response);
        final nextOffset = offset + length;
        if (response['type'] != 'file_upload' ||
            response['sessionId'] != sessionId ||
            response['transferId'] != transferId ||
            response['nextOffset'] != nextOffset) {
          throw const FileTransferException('文件上传分块确认无效。');
        }
        offset = nextOffset;
        onProgress?.call(offset, size);
      }

      _checkCurrent(isCurrent);
      return FileUpload(transferId: transferId, mime: mime, size: size);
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

  Future<void> cancel({
    required String instanceId,
    required String sessionId,
    required String transferId,
    bool quiet = false,
  }) async {
    try {
      final response = await client.requestRoute(
        instanceId,
        'file_cancel',
        sessionId,
        fields: {'transferId': transferId},
      );
      _throwIfError(response);
      if (response['type'] != 'ack') {
        throw const FileTransferException('文件上传取消响应无效。');
      }
    } catch (_) {
      if (!quiet) rethrow;
    }
  }

  static void _validateMetadata(String mime, String name, int size) {
    if (!RegExp(
          r'^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$',
          caseSensitive: false,
        ).hasMatch(mime) ||
        name.isEmpty ||
        utf8.encode(name).length > 512 ||
        name == '.' ||
        name == '..' ||
        RegExp(r'[/\\\x00-\x1F\x7F\u0080-\u009F]').hasMatch(name) ||
        size < 0 ||
        size > maxFileBytes) {
      throw const FileTransferException('文件名或格式无效；单个文件不能超过 32 MiB。');
    }
  }

  static void _checkCurrent(bool Function()? isCurrent) {
    if (isCurrent != null && !isCurrent()) {
      throw const FileTransferException('会话已切换，文件传输已取消。');
    }
  }

  static void _throwIfError(JsonMap response) {
    if (response['type'] == 'error') {
      throw FileTransferException('${response['message'] ?? '文件传输失败'}');
    }
  }

  static String _string(JsonMap json, String key) =>
      json[key] is String ? json[key]! as String : '';
}
