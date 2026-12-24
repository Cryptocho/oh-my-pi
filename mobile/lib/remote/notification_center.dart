import 'dart:convert';

import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import 'models.dart';

class NotificationCenter extends ChangeNotifier {
  NotificationCenter({required this._storage, required this.onOpen});

  static const String channelId = 'omp_remote_events';
  static const String channelName = 'OMP Remote 通知';
  static const String channelDescription = '任务完成、等待回答及控制权状态';
  static const String _enabledKey = 'notifications.enabled';
  static const List<String> kinds = [
    'complete',
    'ask',
    'control_request',
    'control_decision',
  ];

  final FlutterSecureStorage _storage;
  final void Function(RemoteNotification notification) onOpen;
  final FlutterLocalNotificationsPlugin _local =
      FlutterLocalNotificationsPlugin();
  bool enabled = true;
  bool initialized = false;
  final Map<String, bool> categories = {for (final kind in kinds) kind: true};

  Future<void> initialize() async {
    enabled = await _storage.read(key: _enabledKey) != 'false';
    for (final kind in kinds) {
      categories[kind] =
          await _storage.read(key: 'notifications.category.$kind') != 'false';
    }
    await initializeLocalNotifications(
      _local,
      onOpen: (payload) => handleNotificationPayload(payload, onOpen),
    );
    final launch = await _local.getNotificationAppLaunchDetails();
    if (launch?.didNotificationLaunchApp == true) {
      handleNotificationPayload(launch?.notificationResponse?.payload, onOpen);
    }
    initialized = true;
    notifyListeners();
  }

  static Future<void> initializeLocalNotifications(
    FlutterLocalNotificationsPlugin plugin, {
    void Function(String? payload)? onOpen,
  }) async {
    await plugin.initialize(
      settings: const InitializationSettings(
        android: AndroidInitializationSettings('@mipmap/ic_launcher'),
      ),
      onDidReceiveNotificationResponse: (response) =>
          onOpen?.call(response.payload),
    );
    await plugin
        .resolvePlatformSpecificImplementation<
          AndroidFlutterLocalNotificationsPlugin
        >()
        ?.createNotificationChannel(
          const AndroidNotificationChannel(
            channelId,
            channelName,
            description: channelDescription,
            importance: Importance.high,
          ),
        );
  }

  Future<bool> requestPermission() async {
    final result = await _local
        .resolvePlatformSpecificImplementation<
          AndroidFlutterLocalNotificationsPlugin
        >()
        ?.requestNotificationsPermission();
    return result ?? false;
  }

  Future<void> setEnabled(bool value) async {
    enabled = value;
    await _storage.write(key: _enabledKey, value: value.toString());
    notifyListeners();
  }

  bool shouldShow(RemoteNotification event) => shouldShowRemoteNotification(
    event,
    enabled: enabled,
    categories: categories,
  );

  Future<void> setCategory(String kind, bool value) async {
    if (!kinds.contains(kind)) return;
    categories[kind] = value;
    await _storage.write(
      key: 'notifications.category.$kind',
      value: value.toString(),
    );
    notifyListeners();
  }

  Future<void> show(RemoteNotification event) async {
    await dispatchRemoteNotification(
      event,
      enabled: enabled,
      categories: categories,
      deliver: (notification) => showLocalNotification(_local, notification),
    );
  }

  static Future<void> showLocalNotification(
    FlutterLocalNotificationsPlugin plugin,
    RemoteNotification event,
  ) async {
    final title = switch (event.kind) {
      'complete' => '任务已完成',
      'ask' => '正在等待你的回答',
      'control_request' => '收到控制权申请',
      'control_decision' => '控制权状态已更新',
      _ => 'OMP Remote',
    };
    final detail = switch (event.kind) {
      'complete' => '打开实例查看最新结果',
      'ask' => '打开会话查看需要回答的问题',
      'control_request' => '打开会话查看请求详情',
      'control_decision' => '打开会话查看当前权限',
      _ => '打开 OMP Remote',
    };
    await plugin.show(
      id: notificationIdFor(event),
      title: title,
      body: detail,
      notificationDetails: const NotificationDetails(
        android: AndroidNotificationDetails(
          channelId,
          channelName,
          channelDescription: channelDescription,
          importance: Importance.high,
          priority: Priority.high,
          category: AndroidNotificationCategory.status,
        ),
      ),
      payload: jsonEncode({
        'v': 1,
        'type': 'notification',
        'kind': event.kind,
        'instanceId': event.instanceId,
        'sessionId': event.sessionId,
        if (event.requestId != null) 'requestId': event.requestId,
        'at': event.at,
      }),
    );
  }
}

void handleNotificationPayload(
  String? payload,
  void Function(RemoteNotification event) onOpen,
) {
  final event = RemoteNotification.tryParse(payload);
  if (event != null) onOpen(event);
}

bool shouldShowRemoteNotification(
  RemoteNotification event, {
  required bool enabled,
  required Map<String, bool> categories,
}) => enabled && (categories[event.kind] ?? false);

int notificationIdFor(RemoteNotification event) {
  final bytes = utf8.encode(
    jsonEncode([
      event.kind,
      event.instanceId,
      event.sessionId,
      event.requestId,
      event.at,
    ]),
  );
  var hash = 0x811c9dc5;
  for (final byte in bytes) {
    hash = ((hash ^ byte) * 0x01000193) & 0xffffffff;
  }
  final id = hash & 0x7fffffff;
  return id == 0 ? 1 : id;
}

Future<void> dispatchRemoteNotification(
  RemoteNotification event, {
  required bool enabled,
  required Map<String, bool> categories,
  required Future<void> Function(RemoteNotification event) deliver,
}) async {
  if (shouldShowRemoteNotification(
    event,
    enabled: enabled,
    categories: categories,
  )) {
    await deliver(event);
  }
}
