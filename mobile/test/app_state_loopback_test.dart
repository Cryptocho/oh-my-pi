import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_secure_storage/test/test_flutter_secure_storage_platform.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:flutter_secure_storage_platform_interface/flutter_secure_storage_platform_interface.dart';
import 'package:omp_remote/remote/app_state.dart';
import 'package:omp_remote/remote/foreground_notifications.dart';
import 'package:omp_remote/remote/remote_client.dart';

class _ForegroundService extends ForegroundNotificationService {
  final starts = <(String, String)>[];

  @override
  void initialize() {}

  @override
  Future<void> restoreRunningState() async {}

  @override
  Future<bool> start({
    required String endpoint,
    required String credential,
    required bool notificationsEnabled,
    required bool ownSessionsOnly,
    required Map<String, bool> categories,
    bool requestPermission = false,
  }) async {
    starts.add((endpoint, credential));
    enabled = true;
    connected = false;
    status = '正在连接服务器…';
    notifyListeners();
    return true;
  }

  @override
  Future<void> stop() async {
    enabled = false;
    connected = false;
    status = '后台常驻接收已关闭';
    notifyListeners();
  }

  @override
  void updateNotificationPreferences({
    required bool notificationsEnabled,
    required bool ownSessionsOnly,
    required Map<String, bool> categories,
  }) {}
}

void main() {
  test('session order persists through the app local storage', () async {
    final originalStorage = FlutterSecureStoragePlatform.instance;
    final values = <String, String>{};
    FlutterSecureStoragePlatform.instance = TestFlutterSecureStoragePlatform(
      values,
    );
    final httpClient = HttpClient();
    final app = RemoteAppState.testing(httpClient: httpClient);
    final restoredApp = RemoteAppState.testing(httpClient: httpClient);
    try {
      await app.saveInstanceOrder('computer-1', ['session-b', 'session-a']);
      expect(values['instances.order.computer-1'], '["session-b","session-a"]');
      expect(await restoredApp.loadInstanceOrder('computer-1'), [
        'session-b',
        'session-a',
      ]);
    } finally {
      app.dispose();
      restoredApp.dispose();
      httpClient.close(force: true);
      FlutterSecureStoragePlatform.instance = originalStorage;
    }
  });

  test('owner starting directories are shortcuts while guests keep project approvals', () async {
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
    final launchFrames = StreamController<Map<String, Object?>>.broadcast(
      sync: true,
    );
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
                'identityId': frame['credential'] == 'guest-credential'
                    ? 'guest-2'
                    : 'owner-1',
                'name': '测试用户',
                'deviceId': frame['credential'] == 'guest-credential'
                    ? 'guest-phone'
                    : 'owner-phone',
                'kind': 'phone',
                'label': 'loopback phone',
              }),
            );
          case 'instances_get':
            socket.add(
              jsonEncode({
                'v': 1,
                'type': 'instances',
                'id': id,
                'instances': [],
              }),
            );
          case 'launchers_get':
            socket.add(
              jsonEncode({
                'v': 1,
                'type': 'launchers',
                'id': id,
                'launchers': [
                  {
                    'computerId': 'computer-a',
                    'label': '工作站',
                    'ownerId': 'owner-1',
                    'ownerName': '所有者',
                    'directoryMode': 'owner',
                    'projects': [
                      {'projectId': 'fixed-one', 'label': '/allowed/one'},
                      {'projectId': 'fixed-two', 'label': '/safe/two'},
                    ],
                  },
                ],
              }),
            );
          case 'launch_directory_request':
            final action = frame['action'] as String;
            final path = frame['path'] as String?;
            socket.add(
              jsonEncode({
                'v': 1,
                'type': 'launch_directory_result',
                'requestId': id,
                'computerId': frame['computerId'],
                'action': action,
                'state': 'ok',
                if (action == 'list') ...{
                  'path': path ?? '/allowed/one',
                  'entries': [],
                  'offset': frame['offset'] ?? 0,
                  'hasMore': false,
                  if (path == null)
                    'startingDirectories': ['/allowed/one', '/safe/two'],
                },
                if (action == 'mkdir') 'path': '$path/${frame['name']}',
                if (action == 'select') ...{
                  'path': path,
                  'directoryId': 'selected-$path',
                  'models': ['provider/model'],
                  'effortsByModel': {
                    'provider/model': ['high'],
                  },
                },
              }),
            );
          case 'launch_request':
            launchFrames.add(frame);
        }
      });
    });
    final httpClient = HttpClient(context: clientContext);
    final owner = RemoteAppState.testing(httpClient: httpClient);
    final guest = RemoteAppState.testing(httpClient: httpClient);
    try {
      final address = 'wss://127.0.0.1:${server.port}/v1';
      await owner.connect(address, 'owner-credential');
      await owner.refreshLaunchers();
      final shortcuts = await owner.requestLaunchDirectory(
        computerId: 'computer-a',
        action: 'list',
      );
      expect(shortcuts.startingDirectories, ['/allowed/one', '/safe/two']);
      final reopenedShortcuts = await owner.requestLaunchDirectory(
        computerId: 'computer-a',
        action: 'list',
      );
      expect(reopenedShortcuts.startingDirectories, [
        '/allowed/one',
        '/safe/two',
      ]);
      final outsideList = await owner.requestLaunchDirectory(
        computerId: 'computer-a',
        action: 'list',
        path: '/allowed/one/../../outside',
      );
      expect(outsideList.path, '/allowed/one/../../outside');
      final created = await owner.requestLaunchDirectory(
        computerId: 'computer-a',
        action: 'mkdir',
        path: '/outside',
        name: 'new-folder',
      );
      expect(created.path, '/outside/new-folder');
      final selected = await owner.requestLaunchDirectory(
        computerId: 'computer-a',
        action: 'select',
        path: '/outside/project',
      );
      expect(selected.directoryId, 'selected-/outside/project');
      final dynamicLaunchFrame = launchFrames.stream.first;
      final dynamicRequestId = owner.requestDirectoryLaunch(
        computerId: 'computer-a',
        directoryId: selected.directoryId!,
        path: '/outside/project',
        model: 'provider/model',
        effort: 'high',
      );
      final dynamicRequest = await dynamicLaunchFrame;
      expect(dynamicRequest['id'], dynamicRequestId);
      expect(dynamicRequest['directoryId'], selected.directoryId);
      expect(dynamicRequest.containsKey('projectId'), isFalse);

      await guest.connect(address, 'guest-credential');
      await guest.refreshLaunchers();
      await expectLater(
        guest.requestLaunchDirectory(computerId: 'computer-a', action: 'list'),
        throwsA(isA<StateError>()),
      );
      final guestLaunchFrame = launchFrames.stream.first;
      final guestRequestId = guest.requestLaunch(
        computerId: 'computer-a',
        projectId: 'fixed-one',
      );
      final guestRequest = await guestLaunchFrame;
      expect(guestRequest['id'], guestRequestId);
      expect(guestRequest['projectId'], 'fixed-one');
      expect(guestRequest.containsKey('directoryId'), isFalse);
    } finally {
      owner.dispose();
      guest.dispose();
      httpClient.close(force: true);
      for (final socket in sockets) {
        await socket.close();
      }
      await subscription.cancel();
      await launchFrames.close();
      await server.close(force: true);
      FlutterSecureStoragePlatform.instance = originalStorage;
    }
  });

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
    final activationSockets = <WebSocket>[];
    var deviceRequestCount = 0;
    var computerPaired = false;
    var nameRequestCount = 0;
    var identityHasName = false;
    var rejectNextRename = true;
    var canonicalIdentityName = 'Test owner';
    String? nextAuthError;
    var instanceSnapshot = <Map<String, Object?>>[];
    final subscription = server.listen((request) async {
      final socket = await WebSocketTransformer.upgrade(request);
      sockets.add(socket);
      socket.listen((raw) {
        final frame = Map<String, Object?>.from(jsonDecode(raw) as Map);
        requests.add(frame);
        final id = frame['id'];
        switch (frame['type']) {
          case 'auth':
            final authError = nextAuthError;
            nextAuthError = null;
            if (authError != null) {
              socket.add(
                jsonEncode({
                  'v': 1,
                  'type': 'error',
                  'id': id,
                  'code': authError,
                  'message': authError,
                }),
              );
            } else {
              socket.add(
                jsonEncode({
                  'v': 1,
                  'type': 'authenticated',
                  'id': id,
                  'connectionId': 'connection-a',
                  'identityId': 'identity-a',
                  'name': canonicalIdentityName,
                  'deviceId': 'phone-a',
                  'kind': 'phone',
                  'label': 'loopback test phone',
                }),
              );
            }
          case 'instances_get':
            socket.add(
              jsonEncode({
                'v': 1,
                'type': 'instances',
                'id': id,
                'instances': instanceSnapshot,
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
                      'label': 'Old device label',
                      'createdAt': 1,
                      if (computerPaired)
                        'computer': {
                          'computerId': 'computer-a',
                          'label': 'Canonical computer label',
                          'enabled': true,
                        },
                    },
                  ],
                }),
              );
            }
          case 'pair_confirm':
            computerPaired = true;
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
          case 'device_revoke':
            socket.add(jsonEncode({'v': 1, 'type': 'ok', 'id': id}));
          case 'activate':
            activationSockets.add(socket);
            if (frame['name'] == null && !identityHasName) {
              nameRequestCount++;
              socket.add(
                jsonEncode({
                  'v': 1,
                  'type': 'error',
                  'id': id,
                  'code': 'name_required',
                  'message': '请输入用户名。',
                }),
              );
            } else {
              if (frame['name'] is String) {
                identityHasName = true;
                canonicalIdentityName = frame['name']! as String;
              }
              socket.add(
                jsonEncode({
                  'v': 1,
                  'type': 'activated',
                  'id': id,
                  'credential': 'renamed-test-credential',
                }),
              );
            }
          case 'identity_rename':
            final name = frame['name'] as String;
            if (rejectNextRename) {
              rejectNextRename = false;
              socket.add(
                jsonEncode({
                  'v': 1,
                  'type': 'error',
                  'id': id,
                  'code': 'name_rejected',
                  'message': '该用户名暂时不可用。',
                }),
              );
            } else {
              canonicalIdentityName = name;
              socket.add(
                jsonEncode({
                  'v': 1,
                  'type': 'identity_updated',
                  'identityId': 'identity-a',
                  'name': name,
                }),
              );
              socket.add(
                jsonEncode({
                  'v': 1,
                  'type': 'identity_renamed',
                  'id': id,
                  'identityId': 'identity-a',
                  'name': name,
                }),
              );
            }
        }
      });
    });

    final httpClient = HttpClient(context: clientContext);
    final foreground = _ForegroundService();
    final app = RemoteAppState.testing(
      httpClient: httpClient,
      startResidentService: true,
      foregroundService: foreground,
    );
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
      expect(foreground.starts, [
        ('wss://127.0.0.1:${server.port}/v1', 'synthetic-test-credential'),
      ]);
      nextAuthError = 'disconnected';
      final coldRetry = app.connectionEvents.firstWhere(
        (client) => client?.isOpen == true,
      );
      await app.connectSaved();
      expect(app.authenticated, isTrue);
      expect(app.credential, 'synthetic-test-credential');
      expect(
        await const FlutterSecureStorage().read(key: 'remote.credential'),
        'synthetic-test-credential',
      );
      await coldRetry.timeout(const Duration(seconds: 5));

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
      expect(devices.single.displayLabel, 'Old device label');
      final devicesRequest = requests.firstWhere(
        (frame) => frame['type'] == 'devices_get',
      );
      expect(devicesRequest['v'], 1);
      expect(devicesRequest['id'], isA<String>());
      expect(deviceRequestCount, 2);
      final computer = await app.pairComputer('00123456');
      expect(computer.enabled, isTrue);
      expect(app.devices.single.computerId, 'computer-a');
      expect(app.devices.single.displayLabel, 'Canonical computer label');
      expect(app.devices.single.computerEnabled, isTrue);
      expect(requests.map((frame) => frame['type']), contains('devices_get'));
      expect(requests.map((frame) => frame['type']), contains('pair_confirm'));
      final pairRequest = requests.lastWhere(
        (frame) => frame['type'] == 'pair_confirm',
      );
      expect(pairRequest['code'], '00123456');
      expect(pairRequest['id'], isA<String>());
      await app.revokeDevice('desktop-a');
      expect(app.devices, isEmpty);

      Map<String, Object?> instanceJson(
        String id, {
        bool online = true,
        String title = 'Live session',
      }) => {
        'instanceId': id,
        'computerId': 'computer-$id',
        'computerLabel': 'Computer $id',
        'ownerId': 'identity-a',
        'ownerName': 'Test owner',
        'online': online,
        'status': {
          'sessionId': 'session-$id',
          'project': '/project',
          'title': title,
          'state': 'idle',
        },
      };

      instanceSnapshot = [
        instanceJson('instance-a', title: 'Older duplicate'),
        instanceJson('instance-a', title: 'Latest duplicate'),
        instanceJson('instance-b'),
        instanceJson('offline-c', online: false),
      ];
      await app.refreshInstances();
      expect(app.instances.map((item) => item.instanceId), [
        'instance-a',
        'instance-b',
      ]);
      expect(
        app.instances
            .firstWhere((item) => item.instanceId == 'instance-a')
            .status
            .title,
        'Latest duplicate',
      );

      final liveSocket = sockets.last;
      liveSocket.add(
        jsonEncode({
          'v': 1,
          'type': 'instance_remove',
          'instanceId': 'instance-a',
        }),
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(app.instances.map((item) => item.instanceId), ['instance-b']);
      liveSocket.add(
        jsonEncode({
          'v': 1,
          'type': 'instance',
          'instance': instanceJson('instance-b', online: false),
        }),
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(app.instances, isEmpty);
      liveSocket.add(
        jsonEncode({
          'v': 1,
          'type': 'instance',
          'instance': instanceJson('instance-b'),
        }),
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(app.instances.map((item) => item.instanceId), ['instance-b']);

      instanceSnapshot = [instanceJson('instance-b')];
      await app.pauseConnection();
      expect(app.instances.map((item) => item.instanceId), ['instance-b']);
      canonicalIdentityName = 'Changed while disconnected';
      nextAuthError = 'server_busy';
      final warmRetry = app.connectionEvents.firstWhere(
        (client) => client?.isOpen == true,
      );
      await app.resumeConnection();
      expect(app.authenticated, isTrue);
      expect(app.credential, 'synthetic-test-credential');
      expect(
        await const FlutterSecureStorage().read(key: 'remote.credential'),
        'synthetic-test-credential',
      );
      await warmRetry.timeout(const Duration(seconds: 5));
      await app.refreshInstances();
      expect(app.instances.map((item) => item.instanceId), ['instance-b']);
      expect(app.displayName, 'Changed while disconnected');

      instanceSnapshot = [];
      final disconnected = app.connectionEvents.firstWhere(
        (client) => client == null,
      );
      final restored = app.connectionEvents.firstWhere(
        (client) => client?.isOpen == true,
      );
      await sockets.last.close();
      await disconnected.timeout(const Duration(seconds: 3));
      expect(app.instances, isEmpty);
      await restored.timeout(const Duration(seconds: 8));
      await app.refreshInstances();
      expect(app.instances, isEmpty);
      instanceSnapshot = [instanceJson('instance-b')];
      await app.refreshInstances();
      expect(app.instances.map((item) => item.instanceId), ['instance-b']);

      var namePromptCount = 0;
      await app.activate(
        address: app.server,
        code: 'validated-code',
        deviceLabel: 'new phone',
        onNameRequired: () async {
          namePromptCount++;
          return 'Cryptocho';
        },
      );
      expect(nameRequestCount, 1);
      expect(namePromptCount, 1);
      expect(activationSockets, hasLength(2));
      expect(
        identical(activationSockets.first, activationSockets.last),
        isTrue,
      );
      expect(
        requests
            .where((frame) => frame['type'] == 'activate')
            .map((frame) => frame['name']),
        [null, 'Cryptocho'],
      );
      expect(app.displayName, 'Cryptocho');
      expect(app.authenticated, isTrue);

      var existingIdentityPromptCount = 0;
      await app.activate(
        address: app.server,
        code: 'existing-identity-code',
        deviceLabel: 'another phone',
        onNameRequired: () async {
          existingIdentityPromptCount++;
          return 'not used';
        },
      );
      expect(existingIdentityPromptCount, 0);
      expect(
        requests
            .where((frame) => frame['type'] == 'activate')
            .map((frame) => frame['name']),
        [null, 'Cryptocho', null],
      );
      expect(app.displayName, 'Cryptocho');

      await expectLater(
        app.renameIdentity('name not accepted'),
        throwsA(isA<RemoteProtocolException>()),
      );
      expect(app.displayName, 'Cryptocho');
      expect(app.authenticated, isTrue);
      expect(app.client?.isOpen, isTrue);

      await app.renameIdentity('cryptocho');
      expect(app.displayName, 'cryptocho');
      expect(app.authenticated, isTrue);
      expect(app.client?.isOpen, isTrue);
      expect(requests.last['type'], 'identity_rename');
      expect(requests.last['name'], 'cryptocho');

      await app.pauseConnection();
      nextAuthError = 'invalid_credential';
      await app.resumeConnection();
      expect(app.authenticated, isFalse);
      expect(app.credential, isNull);
      expect(
        await const FlutterSecureStorage().read(key: 'remote.credential'),
        isNull,
      );

      app
        ..credential = 'synthetic-test-credential'
        ..identityId = 'identity-a'
        ..deviceId = 'phone-a'
        ..authenticated = true;
      nextAuthError = 'invalid_credential';
      await app.connectSaved();
      expect(app.authenticated, isFalse);
      expect(app.credential, isNull);
      expect(
        await const FlutterSecureStorage().read(key: 'remote.credential'),
        isNull,
      );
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
