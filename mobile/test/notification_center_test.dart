import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_secure_storage/test/test_flutter_secure_storage_platform.dart';
import 'package:flutter_secure_storage_platform_interface/flutter_secure_storage_platform_interface.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/remote/notification_center.dart';

const _notificationChannel = MethodChannel(
  'dexterous.com/flutter/local_notifications',
);

const _event = RemoteNotification(
  kind: 'complete',
  instanceId: 'omp-a',
  sessionId: 'session-specific',
  at: 123456,
);

String _payload(RemoteNotification event) => jsonEncode({
  'v': 1,
  'type': 'notification',
  'kind': event.kind,
  'instanceId': event.instanceId,
  'sessionId': event.sessionId,
  'at': event.at,
});

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late TargetPlatform? originalPlatform;
  late FlutterSecureStoragePlatform originalStorage;
  final calls = <MethodCall>[];
  String? launchPayload;

  setUp(() {
    originalPlatform = debugDefaultTargetPlatformOverride;
    originalStorage = FlutterSecureStoragePlatform.instance;
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    AndroidFlutterLocalNotificationsPlugin.registerWith();
    FlutterSecureStoragePlatform.instance = TestFlutterSecureStoragePlatform(
      {},
    );
    calls.clear();
    launchPayload = null;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(_notificationChannel, (call) async {
          calls.add(call);
          if (call.method == 'initialize') return true;
          if (call.method == 'getNotificationAppLaunchDetails') {
            final payload = launchPayload;
            return {
              'notificationLaunchedApp': payload != null,
              if (payload != null)
                'notificationResponse': {
                  'notificationId': 1,
                  'notificationResponseType': 0,
                  'payload': payload,
                },
            };
          }
          return null;
        });
  });

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(_notificationChannel, null);
    debugDefaultTargetPlatformOverride = originalPlatform;
    FlutterSecureStoragePlatform.instance = originalStorage;
  });

  test('either WSS path delivers; categories filter and repeated events share an id', () async {
    final plugin = FlutterLocalNotificationsPlugin();
    await NotificationCenter.initializeLocalNotifications(plugin);
    expect(notificationIdFor(_event), notificationIdFor(_event));

    await dispatchRemoteNotification(
      _event,
      enabled: true,
      categories: const {'complete': true},
      deliver: (event) =>
          NotificationCenter.showLocalNotification(plugin, event),
    );
    var shows = calls.where((call) => call.method == 'show').toList();
    expect(shows, hasLength(1));
    final args = Map<Object?, Object?>.from(shows.single.arguments as Map);
    final opened = RemoteNotification.tryParse(args['payload']);
    expect(opened?.instanceId, _event.instanceId);
    expect(opened?.sessionId, _event.sessionId);
    expect(args['body'], '打开实例查看最新结果');
    final sameTimeEvent = RemoteNotification(
      kind: _event.kind,
      instanceId: _event.instanceId,
      sessionId: 'another-session',
      at: _event.at,
    );
    await dispatchRemoteNotification(
      sameTimeEvent,
      enabled: true,
      categories: const {'complete': true},
      deliver: (event) =>
          NotificationCenter.showLocalNotification(plugin, event),
    );
    shows = calls.where((call) => call.method == 'show').toList();
    expect(shows, hasLength(2));
    expect(
      (shows[0].arguments as Map)['id'],
      isNot((shows[1].arguments as Map)['id']),
    );
    final primary = NotificationCenter(
      storage: const FlutterSecureStorage(),
      onOpen: (_) {},
    );
    addTearDown(primary.dispose);
    await primary.show(_event);
    shows = calls.where((call) => call.method == 'show').toList();
    expect(shows, hasLength(3));
    expect(
      (shows[0].arguments as Map)['id'],
      (shows[2].arguments as Map)['id'],
    );

    await dispatchRemoteNotification(
      _event,
      enabled: true,
      categories: const {'complete': false},
      deliver: (event) =>
          NotificationCenter.showLocalNotification(plugin, event),
    );
    await dispatchRemoteNotification(
      _event,
      enabled: false,
      categories: const {'complete': true},
      deliver: (event) =>
          NotificationCenter.showLocalNotification(plugin, event),
    );
    shows = calls.where((call) => call.method == 'show').toList();
    expect(shows, hasLength(3));
  });

  test('cold launch and warm tap resolve the same session payload', () async {
    final payload = _payload(_event);
    launchPayload = payload;
    final opened = <RemoteNotification>[];
    final center = NotificationCenter(
      storage: const FlutterSecureStorage(),
      onOpen: opened.add,
    );
    addTearDown(center.dispose);

    await center.initialize();
    handleNotificationPayload(payload, opened.add);

    expect(opened.map((event) => event.sessionId), [
      'session-specific',
      'session-specific',
    ]);
    expect(opened.every((event) => event.instanceId == 'omp-a'), isTrue);
  });
}
