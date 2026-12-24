import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:omp_remote/remote/image_transfers.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/remote/remote_client.dart';

void main() {
  test('uploads and downloads 128 KiB chunks with acknowledgments', () async {
    final certificate = File('test/fixtures/loopback.crt.pem')
        .readAsStringSync();
    final key = File('test/fixtures/loopback.key.pem').readAsStringSync();
    final serverContext = SecurityContext()
      ..useCertificateChainBytes(utf8.encode(certificate))
      ..usePrivateKeyBytes(utf8.encode(key));
    final clientContext = SecurityContext()
      ..setTrustedCertificatesBytes(utf8.encode(certificate));
    final server = await HttpServer.bindSecure(
      InternetAddress.loopbackIPv4,
      0,
      serverContext,
    );
    final socketList = <WebSocket>[];
    final uploaded = BytesBuilder(copy: false);
    final attachments = <String, Uint8List>{};
    final chunkSizes = <int>[];
    var uploadOffset = 0;
    final subscription = server.listen((request) async {
      final socket = await WebSocketTransformer.upgrade(request);
      socketList.add(socket);
      socket.listen((raw) {
        final frame = Map<String, Object?>.from(jsonDecode(raw) as Map);
        if (frame['type'] == 'auth') {
          socket.add(
            jsonEncode({
              'v': 1,
              'type': 'authenticated',
              'id': frame['id'],
              'connectionId': 'connection-a',
              'identityId': 'identity-a',
              'name': 'Alice',
              'deviceId': 'device-a',
              'kind': 'phone',
              'label': 'test phone',
            }),
          );
          return;
        }
        if (frame['type'] != 'send') return;
        final instanceId = frame['instanceId'];
        final request = asJsonMap(frame['payload']);
        final sessionId = request['sessionId'];
        final id = request['id'];
        switch (request['type']) {
          case 'image_begin':
            uploadOffset = 0;
            uploaded.clear();
            socket.add(
              jsonEncode({
                'v': 1,
                'type': 'delivery',
                'instanceId': instanceId,
                'payload': {
                  'type': 'image_upload',
                  'id': id,
                  'sessionId': sessionId,
                  'transferId': 'transfer-a',
                  'nextOffset': 0,
                },
              }),
            );
          case 'image_chunk':
            final offset = request['offset'] as int;
            final bytes = base64Decode(request['data'] as String);
            expect(offset, uploadOffset);
            chunkSizes.add(bytes.length);
            uploaded.add(bytes);
            uploadOffset += bytes.length;
            socket.add(
              jsonEncode({
                'v': 1,
                'type': 'delivery',
                'instanceId': instanceId,
                'payload': {
                  'type': 'image_upload',
                  'id': id,
                  'sessionId': sessionId,
                  'transferId': request['transferId'],
                  'nextOffset': uploadOffset,
                },
              }),
            );
          case 'attachment':
            final offset = request['offset'] as int;
            final source =
                attachments[request['attachmentId']] ?? uploaded.toBytes();
            final end = (offset + RemoteClient.imageChunkBytes)
                .clamp(0, source.length)
                .toInt();
            socket.add(
              jsonEncode({
                'v': 1,
                'type': 'delivery',
                'instanceId': instanceId,
                'payload': {
                  'type': 'attachment_chunk',
                  'id': id,
                  'sessionId': sessionId,
                  'attachmentId': request['attachmentId'],
                  'mime': 'image/jpeg',
                  'size': source.length,
                  'offset': offset,
                  'data': base64Encode(source.sublist(offset, end)),
                },
              }),
            );
          case 'image_cancel':
            socket.add(
              jsonEncode({
                'v': 1,
                'type': 'delivery',
                'instanceId': instanceId,
                'payload': {'type': 'ack', 'id': id, 'accepted': true},
              }),
            );
        }
      });
    });

    final httpClient = HttpClient(context: clientContext);
    final client = await RemoteClient.connect(
      Uri.parse('wss://127.0.0.1:${server.port}/v1'),
      httpClient: httpClient,
    );
    addTearDown(() async {
      await client.close();
      for (final socket in socketList) {
        await socket.close();
      }
      await subscription.cancel();
      await server.close(force: true);
      httpClient.close(force: true);
    });
    await client.authenticate('test-credential');

    final original = Uint8List(300000);
    original.setRange(0, 3, const [0xff, 0xd8, 0xff]);
    for (var index = 3; index < original.length; index++) {
      original[index] = index % 251;
    }
    final transfer = ImageTransferClient(client);
    final progress = <int>[];
    final uploadedImage = await transfer.upload(
      instanceId: 'instance-a',
      sessionId: 'session-a',
      mime: 'image/jpeg',
      name: 'original.jpg',
      size: original.length,
      readChunk: (offset, length) async =>
          original.sublist(offset, offset + length),
      onProgress: (complete, _) => progress.add(complete),
    );

    expect(uploadedImage.transferId, 'transfer-a');
    expect(uploaded.toBytes(), original);
    expect(chunkSizes, [
      RemoteClient.imageChunkBytes,
      RemoteClient.imageChunkBytes,
      37856,
    ]);
    expect(progress.last, original.length);

    attachments['attachment-a'] = original;
    final downloaded = await transfer.download(
      instanceId: 'instance-a',
      sessionId: 'session-a',
      attachmentId: 'attachment-a',
    );
    expect(downloaded.mime, 'image/jpeg');
    expect(downloaded.bytes, original);

    const observedKilobytes = [121, 94, 118, 91, 72];
    for (var batch = 0; batch < 3; batch++) {
      final batchAttachments = <String, Uint8List>{};
      for (final size in observedKilobytes) {
        final id = 'batch-$batch-$size';
        final bytes = Uint8List(size * 1024);
        bytes.setRange(0, 3, const [0xff, 0xd8, 0xff]);
        for (var index = 3; index < bytes.length; index++) {
          bytes[index] = (index + size + batch) % 251;
        }
        attachments[id] = bytes;
        batchAttachments[id] = bytes;
      }

      final results = await Future.wait(
        batchAttachments.entries.map(
          (entry) => transfer.download(
            instanceId: 'instance-a',
            sessionId: 'session-a',
            attachmentId: entry.key,
          ),
        ),
      );
      for (var index = 0; index < batchAttachments.length; index++) {
        expect(results[index].bytes, batchAttachments.values.elementAt(index));
      }
    }

    await transfer.cancel(
      instanceId: 'instance-a',
      sessionId: 'session-a',
      transferId: uploadedImage.transferId,
    );
  });
}
