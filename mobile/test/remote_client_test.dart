import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/remote/remote_client.dart';

// A self-signed loopback-only fixture; never use this key for an app release.
void main() {
  test(
    'authenticates over test-CA WSS and returns activation credential',
    () async {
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
      final incoming = StreamController<JsonMap>.broadcast();
      final sockets = <WebSocket>[];
      final subscription = server.listen((request) async {
        final socket = await WebSocketTransformer.upgrade(request);
        sockets.add(socket);
        socket.listen((raw) {
          final frame = Map<String, Object?>.from(jsonDecode(raw) as Map);
          incoming.add(frame);
          switch (frame['type']) {
            case 'activate':
              socket.add(
                jsonEncode({
                  'v': 1,
                  'type': 'activated',
                  'id': frame['id'],
                  'credential': 'test-device-credential',
                  'identityId': 'identity-a',
                  'name': 'Alice',
                  'deviceId': 'device-a',
                  'kind': 'phone',
                  'label': 'test phone',
                }),
              );
            case 'auth':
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
            case 'instances_get':
              socket.add(
                jsonEncode({
                  'v': 1,
                  'type': 'instances',
                  'id': frame['id'],
                  'instances': [],
                }),
              );
            case 'push_set':
              socket.add(jsonEncode({'v': 1, 'type': 'ok', 'id': frame['id']}));
            case 'pair_confirm':
              socket.add(
                jsonEncode({
                  'v': 1,
                  'type': 'paired',
                  'id': frame['id'],
                  'computer': {
                    'computerId': 'computer-a',
                    'label': 'Alice desktop',
                    'enabled': true,
                  },
                  'ownerId': 'identity-a',
                  'ownerName': 'Alice',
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
        await incoming.close();
        for (final socket in sockets) {
          await socket.close();
        }
        await subscription.cancel();
        await server.close(force: true);
        httpClient.close(force: true);
      });

      final activation = await client.activateAndAuthenticate(
        code: 'test-only-code',
        name: 'Alice',
        label: 'test phone',
      );
      expect(activation.credential, 'test-device-credential');
      expect(activation.response['type'], 'authenticated');
      expect(activation.response['identityId'], 'identity-a');
      expect(activation.response['deviceId'], 'device-a');

      final instances = await client.getInstances();
      expect(instances['type'], 'instances');
      expect(instances['instances'], isEmpty);

      final actionFrame = incoming.stream.firstWhere((frame) {
        final payload = asJsonMap(frame['payload']);
        return frame['type'] == 'send' && payload['type'] == 'action';
      });
      final actionId = await client.sendAction('instance-a', 'session-a', {
        'kind': 'queue',
        'text': '请继续',
      });
      final sent = await actionFrame;
      expect(sent['v'], 1);
      expect(sent['instanceId'], 'instance-a');
      expect(asJsonMap(sent['payload'])['id'], actionId);
      expect(asJsonMap(sent['payload'])['action'], {
        'kind': 'queue',
        'text': '请继续',
      });

      final pairing = await client.confirmPairing('one-time-pair-code');
      expect(pairing['type'], 'paired');
      expect(asJsonMap(pairing['computer'])['computerId'], 'computer-a');

      final pushedEndpoint = 'https://ntfy.example/upabcdefghijkl';
      final endpointSet = incoming.stream.firstWhere(
        (frame) => frame['type'] == 'push_set',
      );
      await client.setPushEndpoint(pushedEndpoint);
      expect((await endpointSet)['endpoint'], pushedEndpoint);
    },
  );

  test('validates WSS addresses and permits loopback test ports', () {
    expect(
      RemoteClient.endpointFromInput('127.0.0.1:42819').toString(),
      'wss://127.0.0.1:42819/v1',
    );
    expect(
      RemoteClient.endpointFromInput('203.0.113.5').toString(),
      'wss://203.0.113.5/v1',
    );
    expect(
      () => RemoteClient.endpointFromInput('example.org'),
      throwsFormatException,
    );
    expect(
      () => RemoteClient.endpointFromInput('wss://203.0.113.5:8443/v1'),
      throwsFormatException,
    );
    expect(
      () => RemoteClient.endpointFromInput('http://127.0.0.1:8080/v1'),
      throwsFormatException,
    );
  });
}
