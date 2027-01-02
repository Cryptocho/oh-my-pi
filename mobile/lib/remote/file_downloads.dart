import 'dart:convert';
import 'dart:typed_data';

import 'remote_client.dart';

class LocalFileDownload {
  const LocalFileDownload({
    required this.name,
    required this.mime,
    required this.bytes,
  });

  final String name;
  final String mime;
  final Uint8List bytes;
}

class FileDownloadException implements Exception {
  const FileDownloadException(this.message);

  final String message;

  @override
  String toString() => message;
}

/// Resolves only local Markdown references; web links are never sent as paths.
String? localFilePathFromReference(String reference) =>
    _resolveLocalPath(reference, decodePlainPath: true);

String? _resolveLocalPath(String reference, {required bool decodePlainPath}) {
  final value = reference.trim();
  if (value.isEmpty ||
      utf8.encode(value).length > FileDownloadClient.maxPathBytes ||
      value.contains(RegExp(r'[\x00-\x1f\x7f-\x9f]'))) {
    return null;
  }

  if (decodePlainPath &&
      !value.startsWith('file:') &&
      !value.startsWith('sandbox:') &&
      _stripLineLocation(value) != value) {
    return _resolveLocalPath(
      _stripLineLocation(value),
      decodePlainPath: decodePlainPath,
    );
  }
  final uri = Uri.tryParse(value);
  if (uri == null) return null;
  if ((decodePlainPath || uri.hasScheme) &&
      RegExp(r'%(?:2f|5c)', caseSensitive: false).hasMatch(value)) {
    return null;
  }
  if (uri.hasScheme) {
    try {
      if (uri.scheme != 'file' && uri.scheme != 'sandbox') return null;
      if (uri.scheme == 'sandbox' && uri.hasAuthority) return null;
      if (uri.scheme == 'file' &&
          uri.hasAuthority &&
          (uri.host.isNotEmpty && uri.host != 'localhost' ||
              uri.userInfo.isNotEmpty ||
              uri.hasPort)) {
        return null;
      }
      if (!_hasSupportedLineMetadata(uri)) return null;
      final uriPath = uri.path;
      if (uri.scheme == 'sandbox' && !uriPath.startsWith('/')) return null;
      final path = Uri.decodeComponent(_stripLineLocation(uriPath));
      return path.isEmpty ? null : path;
    } on FormatException {
      return null;
    } on ArgumentError {
      return null;
    } on UnsupportedError {
      return null;
    }
  }
  if (uri.hasAuthority || value.startsWith('//')) return null;
  if (!decodePlainPath) return value;
  try {
    final path = Uri.decodeComponent(uri.path);
    return path.isEmpty ? null : path;
  } on FormatException {
    return null;
  } on ArgumentError {
    return null;
  }
}

String? localFilePathFromSelection(String selection) {
  final value = selection.trim();
  if (value.startsWith('/') ||
      value.startsWith('./') ||
      value.startsWith('../') ||
      value.contains('/') ||
      RegExp(r'^[^\\\s]+\.[^\\\s]+$').hasMatch(value)) {
    return _resolveLocalPath(value, decodePlainPath: false);
  }
  return null;
}

String? localFilePathAtSelection(String text, int start, int end) {
  final low = start.clamp(0, text.length);
  final high = end.clamp(low, text.length);
  final selected = text.substring(low, high);
  final fromSelection = localFilePathFromSelection(selected);
  var first = low;
  var last = high;
  while (first > 0 && !_isReferenceBoundary(text[first - 1])) {
    first--;
  }
  while (last < text.length && !_isReferenceBoundary(text[last])) {
    last++;
  }
  if (first == last) return null;
  final candidate = text
      .substring(first, last)
      .replaceFirst(RegExp(r'[.,;!?]+$'), '');
  final expanded = localFilePathFromSelection(candidate);
  if (expanded != null && candidate != selected) return expanded;
  return fromSelection ?? expanded;
}

String _stripLineLocation(String path) =>
    path.replaceFirst(RegExp(r':\d+(?::\d+)?$'), '');

bool _hasSupportedLineMetadata(Uri uri) {
  if (uri.hasQuery &&
      !(uri.queryParameters.length == 1 &&
          int.tryParse(uri.queryParameters['line'] ?? '') != null)) {
    return false;
  }
  return !uri.hasFragment ||
      RegExp(
        r'^L\d+(?:-L?\d+)?(?:C\d+)?$',
        caseSensitive: false,
      ).hasMatch(uri.fragment);
}

bool _isReferenceBoundary(String character) =>
    character.trim().isEmpty ||
    const {
      '`',
      '"',
      "'",
      '<',
      '>',
      '(',
      ')',
      '[',
      ']',
      '{',
      '}',
      ',',
      ';',
    }.contains(character);

/// Reads owner-accessible host files sequentially, keeping every frame bounded.
class FileDownloadClient {
  const FileDownloadClient(this.client);

  static const int maxFileBytes = 32 * 1024 * 1024;
  static const int maxPathBytes = 4 * 1024;
  static const int chunkBytes = RemoteClient.imageChunkBytes;

  final RemoteClient client;

  Future<LocalFileDownload> download({
    required String instanceId,
    required String sessionId,
    required String path,
    bool Function()? isCurrent,
  }) async {
    if (path.isEmpty ||
        utf8.encode(path).length > maxPathBytes ||
        path.contains('\u0000')) {
      throw const FileDownloadException('文件路径无效。');
    }

    final contents = BytesBuilder(copy: false);
    String? name;
    String? mime;
    String? version;
    int? size;
    var offset = 0;
    do {
      _checkCurrent(isCurrent);
      final response = await client.requestRoute(
        instanceId,
        'file_download',
        sessionId,
        fields: {'path': path, 'offset': offset},
      );
      if (response['type'] == 'error') {
        throw FileDownloadException(
          response['message'] is String
              ? response['message']! as String
              : '电脑无法提供此文件。',
        );
      }
      final responseName = response['name'];
      final responseMime = response['mime'];
      final responseSize = response['size'];
      final responseVersion = response['version'];
      final responseOffset = response['offset'];
      final encoded = response['data'];
      if (response['type'] != 'file_download_chunk' ||
          response['sessionId'] != sessionId ||
          response['path'] != path ||
          responseName is! String ||
          responseName.isEmpty ||
          responseName.contains('/') ||
          responseName.contains('\\') ||
          responseName == '.' ||
          responseName == '..' ||
          responseMime is! String ||
          responseMime.isEmpty ||
          responseMime.length > 128 ||
          responseSize is! int ||
          responseSize < 0 ||
          responseSize > maxFileBytes ||
          responseVersion is! String ||
          responseVersion.isEmpty ||
          responseVersion.length > 256 ||
          responseOffset != offset ||
          encoded is! String) {
        throw const FileDownloadException('电脑返回的文件分块无效。');
      }
      if (name != null &&
          (responseName != name ||
              responseMime != mime ||
              responseSize != size ||
              responseVersion != version)) {
        throw const FileDownloadException('文件在下载过程中发生变化。');
      }
      name ??= responseName;
      mime ??= responseMime;
      version ??= responseVersion;
      size ??= responseSize;

      late final List<int> chunk;
      try {
        chunk = base64.decode(encoded);
      } on FormatException {
        throw const FileDownloadException('电脑返回的文件数据无效。');
      }
      final expectedLength = responseSize == 0
          ? 0
          : (responseSize - offset < chunkBytes
                ? responseSize - offset
                : chunkBytes);
      if (offset > responseSize ||
          expectedLength < 0 ||
          chunk.length != expectedLength) {
        throw const FileDownloadException('电脑返回的文件分块长度无效。');
      }
      contents.add(chunk);
      offset += chunk.length;
      if (responseSize == 0 || offset == responseSize) break;
    } while (true);

    _checkCurrent(isCurrent);
    if (offset != size) {
      throw const FileDownloadException('文件下载未完整完成。');
    }
    return LocalFileDownload(
      name: name,
      mime: mime,
      bytes: contents.takeBytes(),
    );
  }

  static void _checkCurrent(bool Function()? isCurrent) {
    if (isCurrent != null && !isCurrent()) {
      throw const FileDownloadException('会话已切换或连接已断开。');
    }
  }
}
