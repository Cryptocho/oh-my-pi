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
    final details = args['platformSpecifics'] as Map;
    expect(details['icon'], 'ic_notification');
    expect(details['colorRed'], 166);
    expect(details['colorGreen'], 96);
    expect(details['colorBlue'], 239);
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

  test('launch notification retains one-shot request details on tap', () async {
    const event = RemoteNotification(
      kind: 'launch_request',
      instanceId: 'computer-a',
      sessionId: '',
      requestId: 'launch-1',
      at: 456,
      computerId: 'computer-a',
      computerLabel: 'Gentoo 工作站',
      projectId: 'opaque-project',
      projectLabel: '/work/omp-demo',
      ownerId: 'owner-a',
      requesterIdentityId: 'guest-b',
      requesterDeviceId: 'phone-b',
      requesterName: '小周',
      model: 'openai-codex/gpt-6-luna',
      effort: 'medium',
      expiresAt: 5000,
    );
    final plugin = FlutterLocalNotificationsPlugin();
    final payload = jsonEncode(event.toJson());
    final opened = RemoteNotification.tryParse(payload);
    expect(opened?.requestId, 'launch-1');
    expect(opened?.projectLabel, '/work/omp-demo');
    expect(opened?.computerLabel, 'Gentoo 工作站');
    expect(opened?.model, 'openai-codex/gpt-6-luna');
    expect(opened?.effort, 'medium');
    expect(opened?.requesterName, '小周');
    expect(opened?.ownerId, 'owner-a');

    await NotificationCenter.showLocalNotification(plugin, event);
    final show = calls.singleWhere((call) => call.method == 'show');
    final arguments = Map<Object?, Object?>.from(show.arguments as Map);
    expect(arguments['title'], '收到新建实例请求');
    expect(
      arguments['body'],
      '小周 请求在 Gentoo 工作站\n/work/omp-demo\nopenai-codex/gpt-6-luna\nmedium',
    );
    expect(
      RemoteNotification.tryParse(arguments['payload'])?.requestId,
      'launch-1',
    );
  });

  test('own-session preference defaults off and persists', () async {
    final center = NotificationCenter(
      storage: const FlutterSecureStorage(),
      onOpen: (_) {},
    );
    addTearDown(center.dispose);

    await center.initialize();
    expect(center.ownSessionsOnly, isFalse);
    var observedImmediately = false;
    center.addListener(() {
      observedImmediately = center.ownSessionsOnly;
    });
    final preferenceWrite = center.setOwnSessionsOnly(true);
    expect(center.ownSessionsOnly, isTrue);
    expect(observedImmediately, isTrue);
    await preferenceWrite;
    expect(
      await const FlutterSecureStorage().read(
        key: 'notifications.own_sessions_only',
      ),
      'true',
    );

    final restored = NotificationCenter(
      storage: const FlutterSecureStorage(),
      onOpen: (_) {},
    );
    addTearDown(restored.dispose);
    await restored.initialize();
    expect(restored.ownSessionsOnly, isTrue);
    expect(restored.enabled, isTrue);
    expect(restored.categories.values, everyElement(isTrue));
  });

  test('ownership filter uses IDs and clears unresolved events on toggle', () {
    String? ownerId;
    final delivered = <RemoteNotification>[];
    final filter = NotificationOwnershipFilter(
      ownerIdFor: (_) => ownerId,
      identityId: () => 'identity-a',
      canDeliver: (_) => true,
      deliver: delivered.add,
    );
    filter.setOnlyOwnedSessions(true);

    filter.handle(_event);
    ownerId = 'identity-a';
    filter.ownershipChanged();
    ownerId = 'identity-b';
    filter.handle(
      RemoteNotification(
        kind: _event.kind,
        instanceId: _event.instanceId,
        sessionId: 'other-owner',
        at: _event.at,
      ),
    );
    expect(delivered.map((event) => event.sessionId), ['session-specific']);

    ownerId = null;
    filter.handle(
      RemoteNotification(
        kind: _event.kind,
        instanceId: _event.instanceId,
        sessionId: 'pending-on-toggle',
        at: _event.at,
      ),
    );
    filter.setOnlyOwnedSessions(false);
    ownerId = 'identity-b';
    filter.ownershipChanged();
    expect(delivered.map((event) => event.sessionId), ['session-specific']);

    filter.handle(
      RemoteNotification(
        kind: _event.kind,
        instanceId: _event.instanceId,
        sessionId: 'all-owners',
        at: _event.at,
      ),
    );
    expect(delivered.map((event) => event.sessionId), [
      'session-specific',
      'all-owners',
    ]);
    filter.clear();
  });
}
