import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:omp_remote/remote/file_downloads.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/remote/remote_client.dart';

class _DownloadClient extends Fake implements RemoteClient {
  _DownloadClient(this.bytes, {this.changeVersionAtOffset});

  final Uint8List bytes;
  final int? changeVersionAtOffset;
  final List<JsonMap> requests = [];

  @override
  Future<JsonMap> requestRoute(
    String instanceId,
    String type,
    String sessionId, {
    JsonMap fields = const {},
  }) async {
    requests.add({'instanceId': instanceId, 'type': type, ...fields});
    final offset = fields['offset']! as int;
    final end = (offset + FileDownloadClient.chunkBytes).clamp(0, bytes.length);
    return {
      'type': 'file_download_chunk',
      'sessionId': sessionId,
      'path': fields['path'],
      'name': 'transcript.bin',
      'mime': 'application/octet-stream',
      'size': bytes.length,
      'version':
          changeVersionAtOffset != null && offset >= changeVersionAtOffset!
          ? 'changed-file-version'
          : 'stable-file-version',
      'offset': offset,
      'data': base64.encode(bytes.sublist(offset, end)),
    };
  }
}

void main() {
  test('resolves local file links but leaves web links and remote authorities alone', () {
    expect(
      localFilePathFromReference(
        'sandbox:/synthetic-omp/新录音-%E4%BC%9A%E8%AE%AE%20原文.md',
      ),
      '/synthetic-omp/新录音-会议 原文.md',
    );
    expect(
      localFilePathFromReference(
        '/synthetic-omp/新录音-%E4%BC%9A%E8%AE%AE%20原文.md',
      ),
      '/synthetic-omp/新录音-会议 原文.md',
    );
    expect(
      localFilePathFromReference('file:///tmp/meeting%20notes.bin'),
      '/tmp/meeting notes.bin',
    );
    expect(
      localFilePathFromReference('file://localhost/tmp/会议.txt'),
      '/tmp/会议.txt',
    );
    expect(
      localFilePathFromReference('file:///tmp/source.ts:12#L8-L10'),
      '/tmp/source.ts',
    );
    expect(
      localFilePathFromReference('file:///tmp/name%3A12.txt'),
      '/tmp/name:12.txt',
    );
    expect(
      localFilePathFromReference('../transcripts/final.txt'),
      '../transcripts/final.txt',
    );
    expect(localFilePathFromReference('sandbox:relative.txt'), isNull);
    expect(
      localFilePathFromReference('sandbox://remote-host/file.txt'),
      isNull,
    );
    expect(localFilePathFromSelection('meeting.vtt'), 'meeting.vtt');
    expect(
      localFilePathFromSelection('/tmp/name%20with%20spaces.txt'),
      '/tmp/name%20with%20spaces.txt',
    );
    expect(
      localFilePathFromSelection('/tmp/name%2Fwith-percent.txt'),
      '/tmp/name%2Fwith-percent.txt',
    );
    expect(localFilePathFromSelection('/tmp/name:12'), '/tmp/name:12');
    const inline = '查看 `../synthetic-omp/会议记录.txt`';
    final wordStart = inline.indexOf('会议记录');
    expect(
      localFilePathAtSelection(inline, wordStart, wordStart + 4),
      '../synthetic-omp/会议记录.txt',
    );
    expect(localFilePathFromSelection('ordinary words'), isNull);
    expect(localFilePathFromReference('https://example.org/file.txt'), isNull);
    expect(localFilePathFromReference('//example.org/file.txt'), isNull);
    expect(
      localFilePathFromReference('file://other-host/tmp/file.txt'),
      isNull,
    );
    expect(localFilePathFromReference('/tmp/a%2Fb.txt'), isNull);
    expect(localFilePathFromReference('/tmp/a%ZZ.txt'), '/tmp/a%ZZ.txt');
  });

  test('downloads arbitrary binary bytes in ordered bounded chunks', () async {
    final contents = Uint8List.fromList(
      List.generate(FileDownloadClient.chunkBytes + 3, (index) => index % 256),
    );
    final client = _DownloadClient(contents);
    final file = await FileDownloadClient(client).download(
      instanceId: 'instance',
      sessionId: 'session',
      path: '../outside/transcript.bin',
    );

    expect(file.name, 'transcript.bin');
    expect(file.mime, 'application/octet-stream');
    expect(file.bytes, contents);
    expect(client.requests, [
      {
        'instanceId': 'instance',
        'type': 'file_download',
        'path': '../outside/transcript.bin',
        'offset': 0,
      },
      {
        'instanceId': 'instance',
        'type': 'file_download',
        'path': '../outside/transcript.bin',
        'offset': FileDownloadClient.chunkBytes,
      },
    ]);
  });

  test(
    'preserves empty files instead of treating them as failed downloads',
    () async {
      final client = _DownloadClient(Uint8List(0));
      final file = await FileDownloadClient(client).download(
        instanceId: 'instance',
        sessionId: 'session',
        path: 'empty.dat',
      );

      expect(file.bytes, isEmpty);
      expect(client.requests, hasLength(1));
    },
  );

  test('rejects a file whose identity changes between chunks', () async {
    final bytes = Uint8List(FileDownloadClient.chunkBytes + 1);
    final client = _DownloadClient(
      bytes,
      changeVersionAtOffset: FileDownloadClient.chunkBytes,
    );

    await expectLater(
      FileDownloadClient(client).download(
        instanceId: 'instance',
        sessionId: 'session',
        path: 'edited.bin',
      ),
      throwsA(isA<FileDownloadException>()),
    );
  });
}
