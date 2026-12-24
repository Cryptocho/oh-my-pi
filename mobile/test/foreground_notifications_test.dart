import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_foreground_task/flutter_foreground_task.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_secure_storage/test/test_flutter_secure_storage_platform.dart';
import 'package:flutter_secure_storage_platform_interface/flutter_secure_storage_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:omp_remote/remote/foreground_notifications.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/remote/remote_client.dart';

const _foregroundChannel = MethodChannel('flutter_foreground_task/methods');
const _localNotificationChannel = MethodChannel(
  'dexterous.com/flutter/local_notifications',
);
const _expectedIcon = {
  'metaDataName': 'dev.ohmypi.omp_remote.NOTIFICATION_ICON',
  'backgroundColorRgb': '166,96,239',
};

class _FakeClient extends Fake implements RemoteClient {
  _FakeClient({
    this.authenticationError,
    this.onGetInstances,
    this.onGetLaunchers,
  });

  final Object? authenticationError;
  final Future<JsonMap> Function()? onGetInstances;
  final Future<JsonMap> Function()? onGetLaunchers;
  final StreamController<JsonMap> _frames = StreamController.broadcast(
    sync: true,
  );
  String? authenticatedCredential;
  bool closed = false;
  int getInstancesCalls = 0;
  int getLaunchersCalls = 0;

  @override
  bool get isOpen => !closed;

  @override
  Stream<JsonMap> get frames => _frames.stream;

  @override
  Future<AuthenticatedDevice> authenticate(String credential) async {
    authenticatedCredential = credential;
    if (authenticationError case final error?) throw error;
    return AuthenticatedDevice(
      credential: credential,
      response: const {'identityId': 'identity-a', 'deviceId': 'phone-a'},
    );
  }

  @override
  Future<JsonMap> getInstances() async {
    getInstancesCalls++;
    if (onGetInstances case final handler?) return handler();
    const instances = <JsonMap>[];
    emit({'v': 1, 'type': 'instances', 'instances': instances});
    return {'instances': instances};
  }

  @override
  Future<JsonMap> getLaunchers() async {
    getLaunchersCalls++;
    if (onGetLaunchers case final handler?) return handler();
    const launchers = <JsonMap>[];
    emit({'v': 1, 'type': 'launchers', 'launchers': launchers});
    return {'launchers': launchers};
  }

  @override
  Future<void> close() async {
    closed = true;
    if (!_frames.isClosed) await _frames.close();
  }

  void emit(JsonMap frame) => _frames.add(frame);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late TargetPlatform? originalPlatform;
  late FlutterSecureStoragePlatform originalStorage;
  var running = false;
  var permission = NotificationPermission.granted;
  var stopCalls = 0;
  final foregroundCalls = <MethodCall>[];

  setUp(() {
    originalPlatform = debugDefaultTargetPlatformOverride;
    originalStorage = FlutterSecureStoragePlatform.instance;
    FlutterSecureStoragePlatform.instance = TestFlutterSecureStoragePlatform(
      {},
    );
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    AndroidFlutterLocalNotificationsPlugin.registerWith();
    FlutterForegroundTask.resetStatic();
    FlutterForegroundTask.skipServiceResponseCheck = true;
    running = false;
    stopCalls = 0;
    permission = NotificationPermission.granted;
    foregroundCalls.clear();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(_foregroundChannel, (call) async {
          foregroundCalls.add(call);
          switch (call.method) {
            case 'checkNotificationPermission':
            case 'requestNotificationPermission':
              if (call.method == 'requestNotificationPermission' &&
                  permission == NotificationPermission.denied) {
                permission = NotificationPermission.granted;
              }
              return permission.index;
            case 'isRunningService':
              return running;
            case 'startService':
              running = true;
              return null;
            case 'stopService':
              stopCalls++;
              running = false;
              return null;
            default:
              return null;
          }
        });
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(_localNotificationChannel, (call) async {
          if (call.method == 'areNotificationsEnabled') return true;
          if (call.method == 'initialize') return true;
          return null;
        });
  });

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(_foregroundChannel, null);
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(_localNotificationChannel, null);
    FlutterForegroundTask.resetStatic();
    FlutterSecureStoragePlatform.instance = originalStorage;
    debugDefaultTargetPlatformOverride = originalPlatform;
  });

  test(
    'resident service starts after permission and stops on opt-out',
    () async {
      final service = ForegroundNotificationService();
      addTearDown(service.dispose);
      service.initialize();

      final started = await service.start(
        endpoint: 'wss://relay.example/v1',
        credential: 'device-secret',
        notificationsEnabled: true,
        ownSessionsOnly: false,
        categories: const {'complete': true},
        requestPermission: true,
      );

      expect(started, isTrue);
      expect(service.enabled, isTrue);
      expect(service.status, '正在连接服务器…');
      expect(running, isTrue);
      final start = foregroundCalls.firstWhere(
        (call) => call.method == 'startService',
      );
      expect(start.arguments.toString(), isNot(contains('device-secret')));
      expect((start.arguments as Map)['icon'], _expectedIcon);

      await service.stop();
      expect(service.enabled, isFalse);
      expect(service.connected, isFalse);
      expect(service.status, '后台常驻接收已关闭');
      expect(running, isFalse);
    },
  );

  test(
    'denied OS notification permission prevents background service',
    () async {
      permission = NotificationPermission.denied;
      final service = ForegroundNotificationService();
      addTearDown(service.dispose);
      service.initialize();

      final started = await service.start(
        endpoint: 'wss://relay.example/v1',
        credential: 'device-secret',
        notificationsEnabled: true,
        ownSessionsOnly: false,
        categories: const {'complete': true},
      );

      expect(started, isFalse);
      expect(service.enabled, isFalse);
      expect(service.status, contains('通知权限'));
      expect(running, isFalse);
      expect(
        foregroundCalls.map((call) => call.method),
        isNot(contains('startService')),
      );
    },
  );

  test('a disabled resident preference blocks OS task recreation', () async {
    running = true;
    FlutterSecureStoragePlatform.instance = TestFlutterSecureStoragePlatform({
      'remote.server': 'wss://relay.example/v1',
      'remote.credential': 'protected-device-secret',
      'notifications.resident_enabled': 'false',
    });
    var connectionAttempts = 0;
    final task = createRemoteNotificationTask(
      connect: (_) async {
        connectionAttempts++;
        return _FakeClient();
      },
    );

    await task.onStart(DateTime.now(), TaskStarter.system);
    await Future<void>.delayed(Duration.zero);

    expect(connectionAttempts, 0);
    expect(stopCalls, 1);
    expect(running, isFalse);
    await task.onDestroy(DateTime.now(), false);
  });

  test(
    'recreated task reloads protected credentials and dispatches directly',
    () async {
      running = true;
      FlutterSecureStoragePlatform.instance = TestFlutterSecureStoragePlatform({
        'remote.server': 'wss://relay.example/v1',
        'remote.credential': 'protected-device-secret',
        'notifications.resident_enabled': 'true',
        'notifications.enabled': 'true',
        'notifications.category.ask': 'true',
      });
      final client = _FakeClient();
      final delivered = <RemoteNotification>[];
      Uri? connectedTo;
      final task = createRemoteNotificationTask(
        connect: (endpoint) async {
          connectedTo = endpoint;
          return client;
        },
        deliver: (event) async => delivered.add(event),
      );

      await task.onStart(DateTime.now(), TaskStarter.system);
      await Future<void>.delayed(Duration.zero);
      expect(connectedTo, Uri.parse('wss://relay.example/v1'));
      expect(client.authenticatedCredential, 'protected-device-secret');
      final updates = foregroundCalls
          .where((call) => call.method == 'updateService')
          .map((call) => call.arguments as Map);
      expect(updates.last['notificationContentText'], '已连接 · 正在接收通知');
      expect(updates.map((args) => args['icon']), everyElement(_expectedIcon));

      client.emit({
        'v': 1,
        'type': 'notification',
        'kind': 'ask',
        'instanceId': 'omp-a',
        'sessionId': 'session-a',
        'at': 321,
      });
      await Future<void>.delayed(Duration.zero);
      expect(delivered.single.sessionId, 'session-a');
      task.onReceiveData({
        'type': 'preferences',
        'notificationsEnabled': true,
        'categories': const {'ask': false},
      });
      client.emit({
        'v': 1,
        'type': 'notification',
        'kind': 'ask',
        'instanceId': 'omp-a',
        'sessionId': 'session-suppressed',
        'at': 322,
      });
      await Future<void>.delayed(Duration.zero);
      expect(delivered, hasLength(1));
      await task.onDestroy(DateTime.now(), false);
    },
  );

  test(
    'own-session filter defers cold-start notices and uses owner IDs',
    () async {
      running = true;
      const instances = [
        {
          'instanceId': 'omp-own',
          'computerId': 'computer-own',
          'computerLabel': 'same desktop',
          'ownerId': 'identity-a',
          'ownerName': 'Same name',
          'online': true,
          'status': {},
        },
        {
          'instanceId': 'omp-other',
          'computerId': 'computer-other',
          'computerLabel': 'same desktop',
          'ownerId': 'identity-b',
          'ownerName': 'Same name',
          'online': true,
          'status': {},
        },
      ];
      late final _FakeClient client;
      client = _FakeClient(
        onGetInstances: () async {
          client.emit({
            'v': 1,
            'type': 'notification',
            'kind': 'complete',
            'instanceId': 'omp-own',
            'sessionId': 'own-before-snapshot',
            'at': 1,
          });
          client.emit({
            'v': 1,
            'type': 'notification',
            'kind': 'complete',
            'instanceId': 'omp-other',
            'sessionId': 'other-before-snapshot',
            'at': 2,
          });
          client.emit({'v': 1, 'type': 'instances', 'instances': instances});
          return {'instances': instances};
        },
      );
      FlutterSecureStoragePlatform.instance = TestFlutterSecureStoragePlatform({
        'remote.server': 'wss://relay.example/v1',
        'remote.credential': 'protected-device-secret',
        'remote.identity': 'identity-a',
        'remote.device': 'phone-a',
        'notifications.resident_enabled': 'true',
        'notifications.enabled': 'true',
        'notifications.own_sessions_only': 'true',
      });
      final delivered = <RemoteNotification>[];
      final task = createRemoteNotificationTask(
        connect: (_) async => client,
        deliver: (event) async => delivered.add(event),
      );

      await task.onStart(DateTime.now(), TaskStarter.system);
      await Future<void>.delayed(const Duration(milliseconds: 20));

      expect(client.getInstancesCalls, 1);
      expect(delivered.map((event) => event.sessionId), [
        'own-before-snapshot',
      ]);

      client.emit({
        'v': 1,
        'type': 'notification',
        'kind': 'complete',
        'instanceId': 'omp-other',
        'sessionId': 'other-after-snapshot',
        'at': 3,
      });
      client.emit({
        'v': 1,
        'type': 'notification',
        'kind': 'complete',
        'instanceId': 'omp-own',
        'sessionId': 'own-after-snapshot',
        'at': 4,
      });
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(delivered.map((event) => event.sessionId), [
        'own-before-snapshot',
        'own-after-snapshot',
      ]);
      client.emit({
        'v': 1,
        'type': 'notification',
        'kind': 'complete',
        'instanceId': 'unknown-instance',
        'sessionId': 'unknown-owner',
        'at': 5,
      });
      await Future<void>.delayed(const Duration(milliseconds: 5100));
      expect(delivered.map((event) => event.sessionId), [
        'own-before-snapshot',
        'own-after-snapshot',
      ]);
      await task.onDestroy(DateTime.now(), false);
    },
  );

  test(
    'launch approval notification bypasses own-session filtering for owner',
    () async {
      running = true;
      final client = _FakeClient(
        onGetLaunchers: () async => {
          'launchers': [
            {
              'computerId': 'computer-a',
              'label': 'Gentoo 工作站',
              'ownerId': 'identity-a',
              'ownerName': '小林',
              'projects': [
                {
                  'projectId': 'opaque-project',
                  'label': '/work/omp-demo',
                  'models': ['openai-codex/gpt-6-luna'],
                  'effortsByModel': {
                    'openai-codex/gpt-6-luna': ['medium'],
                  },
                },
              ],
            },
          ],
        },
      );
      FlutterSecureStoragePlatform.instance = TestFlutterSecureStoragePlatform({
        'remote.server': 'wss://relay.example/v1',
        'remote.credential': 'protected-device-secret',
        'remote.identity': 'identity-a',
        'remote.device': 'phone-a',
        'notifications.resident_enabled': 'true',
        'notifications.enabled': 'true',
        'notifications.own_sessions_only': 'true',
        'notifications.category.launch_request': 'true',
      });
      final delivered = <RemoteNotification>[];
      final task = createRemoteNotificationTask(
        connect: (_) async => client,
        deliver: (event) async => delivered.add(event),
      );

      await task.onStart(DateTime.now(), TaskStarter.system);
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(client.getLaunchersCalls, 1);
      expect(client.getInstancesCalls, 1);

      client.emit({
        'v': 1,
        'type': 'launch_pending',
        'requestId': 'launch-request-1',
        'computerId': 'computer-a',
        'projectId': 'opaque-project',
        'model': 'openai-codex/gpt-6-luna',
        'effort': 'medium',
        'expiresAt': 5000,
        'requester': {
          'identityId': 'identity-b',
          'deviceId': 'phone-b',
          'name': '小周',
        },
      });
      await Future<void>.delayed(Duration.zero);

      expect(delivered, hasLength(1));
      expect(delivered.single.kind, 'launch_request');
      expect(delivered.single.requesterName, '小周');
      expect(delivered.single.computerLabel, 'Gentoo 工作站');
      expect(delivered.single.projectLabel, '/work/omp-demo');
      expect(delivered.single.model, 'openai-codex/gpt-6-luna');
      expect(delivered.single.effort, 'medium');
      expect(delivered.single.ownerId, 'identity-a');

      client.emit({
        'v': 1,
        'type': 'launch_pending',
        'requestId': 'owner-direct-1',
        'computerId': 'computer-a',
        'projectId': 'opaque-project',
        'requester': {
          'identityId': 'identity-a',
          'deviceId': 'phone-a',
          'name': '小林',
        },
      });
      await Future<void>.delayed(Duration.zero);
      expect(delivered, hasLength(1));
      await task.onDestroy(DateTime.now(), false);
    },
  );

  test(
    'enabling own-session filtering live loads resident ownership',
    () async {
      running = true;
      const instances = [
        {
          'instanceId': 'omp-own',
          'computerId': 'computer-a',
          'computerLabel': 'desktop',
          'ownerId': 'identity-a',
          'ownerName': 'Same name',
          'online': true,
          'status': {},
        },
      ];
      final client = _FakeClient(
        onGetInstances: () async => {'instances': instances},
      );
      FlutterSecureStoragePlatform.instance = TestFlutterSecureStoragePlatform({
        'remote.server': 'wss://relay.example/v1',
        'remote.credential': 'protected-device-secret',
        'remote.identity': 'identity-a',
        'remote.device': 'phone-a',
        'notifications.resident_enabled': 'true',
        'notifications.enabled': 'true',
      });
      final delivered = <RemoteNotification>[];
      final task = createRemoteNotificationTask(
        connect: (_) async => client,
        deliver: (event) async => delivered.add(event),
      );

      await task.onStart(DateTime.now(), TaskStarter.system);
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(client.getInstancesCalls, 0);

      task.onReceiveData({
        'type': 'preferences',
        'notificationsEnabled': true,
        'ownSessionsOnly': true,
        'categories': const {'complete': true},
      });
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(client.getInstancesCalls, 1);
      client.emit({
        'v': 1,
        'type': 'notification',
        'kind': 'complete',
        'instanceId': 'omp-own',
        'sessionId': 'enabled-without-reconnect',
        'at': 5,
      });
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(delivered.map((event) => event.sessionId), [
        'enabled-without-reconnect',
      ]);
      await task.onDestroy(DateTime.now(), false);
    },
  );

  test(
    'own-session filtering refreshes its ownership snapshot on reconnect',
    () async {
      running = true;
      const ownInstances = [
        {
          'instanceId': 'omp-changing-owner',
          'computerId': 'computer-a',
          'computerLabel': 'desktop',
          'ownerId': 'identity-a',
          'ownerName': 'Same name',
          'online': true,
          'status': {},
        },
      ];
      const otherInstances = [
        {
          'instanceId': 'omp-changing-owner',
          'computerId': 'computer-a',
          'computerLabel': 'desktop',
          'ownerId': 'identity-b',
          'ownerName': 'Same name',
          'online': true,
          'status': {},
        },
      ];
      final first = _FakeClient(
        onGetInstances: () async => {'instances': ownInstances},
      );
      final second = _FakeClient(
        onGetInstances: () async => {'instances': otherInstances},
      );
      var connectCount = 0;
      FlutterSecureStoragePlatform.instance = TestFlutterSecureStoragePlatform({
        'remote.server': 'wss://relay.example/v1',
        'remote.credential': 'protected-device-secret',
        'remote.identity': 'identity-a',
        'remote.device': 'phone-a',
        'notifications.resident_enabled': 'true',
        'notifications.enabled': 'true',
        'notifications.own_sessions_only': 'true',
      });
      final delivered = <RemoteNotification>[];
      final task = createRemoteNotificationTask(
        connect: (_) async => ++connectCount == 1 ? first : second,
        deliver: (event) async => delivered.add(event),
      );

      await task.onStart(DateTime.now(), TaskStarter.system);
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(first.getInstancesCalls, 1);

      task.onReceiveData({
        'type': 'connect',
        'endpoint': 'wss://relay.example/v1',
        'credential': 'protected-device-secret',
        'notificationsEnabled': true,
        'ownSessionsOnly': true,
        'categories': const {'complete': true},
      });
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(second.getInstancesCalls, 1);
      second.emit({
        'v': 1,
        'type': 'notification',
        'kind': 'complete',
        'instanceId': 'omp-changing-owner',
        'sessionId': 'now-other',
        'at': 10,
      });
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(delivered, isEmpty);
      await task.onDestroy(DateTime.now(), false);
    },
  );

  test(
    'live ownership lookup failure schedules retry without escaping',
    () async {
      running = true;
      late final _FakeClient client;
      client = _FakeClient(
        onGetInstances: () async {
          client.closed = true;
          throw const RemoteProtocolException('disconnected', 'disconnected');
        },
      );
      FlutterSecureStoragePlatform.instance = TestFlutterSecureStoragePlatform({
        'remote.server': 'wss://relay.example/v1',
        'remote.credential': 'protected-device-secret',
        'remote.identity': 'identity-a',
        'remote.device': 'phone-a',
        'notifications.resident_enabled': 'true',
        'notifications.enabled': 'true',
      });
      final task = createRemoteNotificationTask(connect: (_) async => client);

      await task.onStart(DateTime.now(), TaskStarter.system);
      await Future<void>.delayed(const Duration(milliseconds: 20));
      task.onReceiveData({
        'type': 'preferences',
        'notificationsEnabled': true,
        'ownSessionsOnly': true,
        'categories': const {'complete': true},
      });
      await Future<void>.delayed(const Duration(milliseconds: 20));

      expect(
        foregroundCalls
            .where((call) => call.method == 'updateService')
            .any((call) => call.arguments.toString().contains('重试')),
        isTrue,
      );
      await task.onDestroy(DateTime.now(), false);
    },
  );

  test(
    'temporary auth disconnect and relay busy retry instead of stopping',
    () async {
      running = true;
      var attempts = 0;
      final recoveredClient = _FakeClient();
      final busyClient = _FakeClient(
        authenticationError: const RemoteProtocolException(
          'server_busy',
          'busy',
        ),
      );
      final task = createRemoteNotificationTask(
        connect: (_) async {
          attempts++;
          return attempts == 1 ? busyClient : recoveredClient;
        },
      );

      task.onReceiveData({
        'type': 'connect',
        'endpoint': 'wss://relay.example/v1',
        'credential': 'device-secret',
      });
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(attempts, 1);
      expect(stopCalls, 0);
      expect(busyClient.closed, isTrue);
      await Future<void>.delayed(const Duration(milliseconds: 1050));
      expect(attempts, 2);
      expect(recoveredClient.authenticatedCredential, 'device-secret');
      expect(stopCalls, 0);
      expect(
        foregroundCalls
            .where((call) => call.method == 'updateService')
            .any((call) => call.arguments.toString().contains('重试')),
        isTrue,
      );
      await task.onDestroy(DateTime.now(), false);
    },
  );

  test(
    'auth-time disconnect is retryable and revoked credentials stop',
    () async {
      running = true;
      final disconnectedClient = _FakeClient(
        authenticationError: const RemoteProtocolException(
          'disconnected',
          'disconnected',
        ),
      );
      final disconnectedTask = createRemoteNotificationTask(
        connect: (_) async => disconnectedClient,
      );
      disconnectedTask.onReceiveData({
        'type': 'connect',
        'endpoint': 'wss://relay.example/v1',
        'credential': 'device-secret',
      });
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(stopCalls, 0);
      expect(disconnectedClient.closed, isTrue);
      await disconnectedTask.onDestroy(DateTime.now(), false);

      final revokedClient = _FakeClient(
        authenticationError: const RemoteProtocolException(
          'invalid_credential',
          'revoked',
        ),
      );
      final revokedTask = createRemoteNotificationTask(
        connect: (_) async => revokedClient,
      );
      revokedTask.onReceiveData({
        'type': 'connect',
        'endpoint': 'wss://relay.example/v1',
        'credential': 'device-secret',
      });
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(stopCalls, 1);
      expect(running, isFalse);
      expect(revokedClient.closed, isTrue);
      await revokedTask.onDestroy(DateTime.now(), false);
    },
  );
}
