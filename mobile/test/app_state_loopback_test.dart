import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_secure_storage/test/test_flutter_secure_storage_platform.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:flutter_secure_storage_platform_interface/flutter_secure_storage_platform_interface.dart';
import 'package:omp_remote/remote/app_state.dart';

void main() {
  test('AppState closes a timed-out socket before user retry', () async {
    final originalStorage = FlutterSecureStoragePlatform.instance;
    FlutterSecureStoragePlatform.instance = TestFlutterSecureStoragePlatform(
      {},
    );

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
    final requests = <Map<String, Object?>>[];
    final sockets = <WebSocket>[];
    var deviceRequestCount = 0;
    final subscription = server.listen((request) async {
      final socket = await WebSocketTransformer.upgrade(request);
      sockets.add(socket);
      socket.listen((raw) {
        final frame = Map<String, Object?>.from(jsonDecode(raw) as Map);
        requests.add(frame);
        final id = frame['id'];
        switch (frame['type']) {
          case 'auth':
            socket.add(
              jsonEncode({
                'v': 1,
                'type': 'authenticated',
                'id': id,
                'connectionId': 'connection-a',
                'identityId': 'identity-a',
                'name': 'Test owner',
                'deviceId': 'phone-a',
                'kind': 'phone',
                'label': 'loopback test phone',
              }),
            );
          case 'push_set':
            socket.add(jsonEncode({'v': 1, 'type': 'ok', 'id': id}));
          case 'instances_get':
            socket.add(
              jsonEncode({
                'v': 1,
                'type': 'instances',
                'id': id,
                'instances': [],
              }),
            );
          case 'devices_get':
            deviceRequestCount++;
            if (deviceRequestCount > 1) {
              socket.add(
                jsonEncode({
                  'v': 1,
                  'type': 'devices',
                  'id': id,
                  'devices': [
                    {
                      'deviceId': 'desktop-a',
                      'kind': 'desktop',
                      'label': 'Loopback desktop',
                      'createdAt': 1,
                    },
                  ],
                }),
              );
            }
          case 'pair_confirm':
            socket.add(
              jsonEncode({
                'v': 1,
                'type': 'paired',
                'id': id,
                'computer': {
                  'computerId': 'computer-a',
                  'label': 'Loopback desktop',
                  'enabled': true,
                },
                'ownerId': 'identity-a',
                'ownerName': 'Test owner',
              }),
            );
        }
      });
    });

    final httpClient = HttpClient(context: clientContext);
    final app = RemoteAppState.testing(httpClient: httpClient);
    try {
      app
        ..server = 'wss://127.0.0.1:${server.port}/v1'
        ..credential = 'synthetic-test-credential'
        ..identityId = 'identity-a'
        ..deviceId = 'phone-a'
        ..authenticated = true;
      await app.connectSaved();
      expect(app.authenticated, isTrue, reason: app.error);
      expect(app.client?.isOpen, isTrue);

      final firstSocket = app.client!;
      final reconnected = app.connectionEvents.firstWhere(
        (client) => client?.isOpen == true,
      );
      await expectLater(app.getDevices(), throwsA(isA<TimeoutException>()));
      expect(firstSocket.isOpen, isFalse);
      final nextClient = await reconnected.timeout(const Duration(seconds: 8));
      expect(nextClient, isNot(same(firstSocket)));
      expect(app.client, same(nextClient));
      expect(deviceRequestCount, 1);

      final devices = await app.getDevices();
      expect(devices.single.computerPaired, isFalse);
      final devicesRequest = requests.firstWhere(
        (frame) => frame['type'] == 'devices_get',
      );
      expect(devicesRequest['v'], 1);
      expect(devicesRequest['id'], isA<String>());
      expect(deviceRequestCount, 2);
      final computer = await app.pairComputer('00123456');
      expect(computer.enabled, isTrue);
      expect(app.pairedComputers.single.computerId, 'computer-a');
      expect(requests.map((frame) => frame['type']), contains('devices_get'));
      expect(requests.map((frame) => frame['type']), contains('pair_confirm'));
      final pairRequest = requests.lastWhere(
        (frame) => frame['type'] == 'pair_confirm',
      );
      expect(pairRequest['code'], '00123456');
      expect(pairRequest['id'], isA<String>());
      expect(sockets.length, 2);
    } finally {
      await app.pauseConnection();
      app.dispose();
      await subscription.cancel();
      for (final socket in sockets) {
        await socket.close();
      }
      await server.close(force: true);
      httpClient.close(force: true);
      FlutterSecureStoragePlatform.instance = originalStorage;
    }
  });
}
