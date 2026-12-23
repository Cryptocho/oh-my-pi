import 'dart:async';
import 'dart:convert';

import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:unifiedpush/unifiedpush.dart';

import 'models.dart';

enum PushEndpointSync { savedForReconnect, registered, rejected }

class NotificationCenter extends ChangeNotifier {
  NotificationCenter({
    required this._storage,
    required this.onOpen,
    required this.onReceived,
    required this.onEndpoint,
  });

  static const String _instance = 'omp-remote';
  static const String _enabledKey = 'notifications.enabled';
  static const String _pushEnabledKey = 'notifications.push_enabled';
  static const List<String> kinds = [
    'complete',
    'ask',
    'control_request',
    'control_decision',
  ];

  final FlutterSecureStorage _storage;
  final void Function(RemoteNotification notification) onOpen;
  final void Function(RemoteNotification notification) onReceived;
  final Future<PushEndpointSync> Function(String? endpoint) onEndpoint;
  final FlutterLocalNotificationsPlugin _local =
      FlutterLocalNotificationsPlugin();
  bool enabled = true;
  bool pushEnabled = false;
  bool initialized = false;
  final Map<String, bool> categories = {for (final kind in kinds) kind: true};
  String status = '正在检查通知服务…';
  String? distributor;
  List<String> distributors = const [];
  Future<void> initialize() async {
    enabled = await _storage.read(key: _enabledKey) == 'true';
    pushEnabled = await _storage.read(key: _pushEnabledKey) == 'true';
    for (final kind in kinds) {
      categories[kind] =
          await _storage.read(key: 'notifications.category.$kind') != 'false';
    }
    await _local.initialize(
      settings: const InitializationSettings(
        android: AndroidInitializationSettings('@mipmap/ic_launcher'),
      ),
      onDidReceiveNotificationResponse: (response) {
        final notification = RemoteNotification.tryParse(response.payload);
        if (notification != null) onOpen(notification);
      },
    );
    await _local
        .resolvePlatformSpecificImplementation<
          AndroidFlutterLocalNotificationsPlugin
        >()
        ?.createNotificationChannel(
          const AndroidNotificationChannel(
            'omp_remote_events',
            'OMP Remote 通知',
            description: '任务完成、等待回答及控制权状态',
            importance: Importance.high,
          ),
        );
    await UnifiedPush.initialize(
      onNewEndpoint: (endpoint, instance) {
        if (instance != _instance) return;
        final uri = Uri.tryParse(endpoint.url);
        if (!pushEnabled) {
          unawaited(_unregisterQuietly());
        } else if (uri?.scheme.toLowerCase() == 'https' &&
            uri!.host.isNotEmpty &&
            uri.userInfo.isEmpty) {
          unawaited(_syncEndpoint(endpoint.url));
          status = '已取得通知地址，等待 relay 验证';
        } else {
          pushEnabled = false;
          unawaited(_storage.write(key: _pushEnabledKey, value: 'false'));
          unawaited(_clearInvalidEndpoint());
          unawaited(_unregisterQuietly());
          status = 'distributor 返回了不支持的 HTTPS 地址，已停用';
        }
        notifyListeners();
      },
      onRegistrationFailed: (reason, instance) {
        if (instance == _instance) {
          status = '后台通知注册失败：$reason';
          notifyListeners();
        }
      },
      onUnregistered: (instance) {
        if (instance == _instance) {
          unawaited(_syncEndpoint(null));
          status = '通知服务已注销';
          pushEnabled = false;
          unawaited(_storage.write(key: _pushEnabledKey, value: 'false'));
          notifyListeners();
        }
      },
      onTempUnavailable: (instance) {
        if (instance == _instance) {
          status = '通知服务暂时不可用';
          notifyListeners();
        }
      },
      onMessage: (message, instance) {
        if (instance != _instance) return;
        try {
          final raw = utf8.decode(message.content, allowMalformed: false);
          final event = RemoteNotification.tryParse(raw);
          if (event == null) {
            status = '通知内容不符合安全格式，已忽略';
            notifyListeners();
            return;
          }
          onReceived(event);
          if (shouldShow(event)) unawaited(show(event));
        } on FormatException {
          status = '通知编码无效，已忽略';
          notifyListeners();
        }
      },
    );
    distributor = await UnifiedPush.getDistributor();
    distributors = await UnifiedPush.getDistributors();
    status = distributor == null
        ? '未发现 UnifiedPush distributor；可安装 ntfy 后启用后台通知'
        : '已发现 ${_distributorName(distributor!)}';
    initialized = true;
    if (pushEnabled && distributor == null) {
      pushEnabled = false;
      await _storage.write(key: _pushEnabledKey, value: 'false');
      await onEndpoint(null);
    }
    if (pushEnabled && distributor != null) {
      await UnifiedPush.register(instance: _instance);
      status = '正在向 ${_distributorName(distributor!)} 注册…';
    }
    notifyListeners();
  }

  Future<void> refreshDistributors() async {
    distributors = await UnifiedPush.getDistributors();
    distributor = await UnifiedPush.getDistributor();
    status = distributors.isEmpty
        ? '未发现 UnifiedPush distributor；可安装 ntfy 后启用后台通知'
        : '发现 ${distributors.length} 个 UnifiedPush distributor';
    notifyListeners();
  }

  Future<bool> requestPermission() async {
    final result = await _local
        .resolvePlatformSpecificImplementation<
          AndroidFlutterLocalNotificationsPlugin
        >()
        ?.requestNotificationsPermission();
    return result ?? false;
  }

  Future<bool> enable(String selectedDistributor) async {
    final permission = await requestPermission();
    if (!permission) {
      status = '通知权限未开启，请在 Android 设置中允许 OMP Remote 通知';
      notifyListeners();
      return false;
    }
    if (!distributors.contains(selectedDistributor)) {
      status = '所选 distributor 已不可用，请重新扫描';
      notifyListeners();
      return false;
    }
    await UnifiedPush.saveDistributor(selectedDistributor);
    await UnifiedPush.register(instance: _instance);
    await setEnabled(true);
    distributor = selectedDistributor;
    pushEnabled = true;
    await _storage.write(key: _pushEnabledKey, value: 'true');
    status = '正在向 ${_distributorName(selectedDistributor)} 注册…';
    notifyListeners();
    return true;
  }

  Future<void> disable() async {
    try {
      await UnifiedPush.unregister(_instance);
    } finally {
      pushEnabled = false;
      distributor = null;
      await _storage.write(key: _pushEnabledKey, value: 'false');
      await _syncEndpoint(null);
      notifyListeners();
    }
  }

  Future<void> _syncEndpoint(String? endpoint) async {
    final result = await onEndpoint(endpoint);
    reportEndpointSync(endpoint, result);
  }

  Future<void> _clearInvalidEndpoint() async {
    await _syncEndpoint(null);
    status = 'distributor 返回了不支持的 HTTPS 地址，已停用';
    notifyListeners();
  }

  void reportEndpointSync(String? endpoint, PushEndpointSync result) {
    status = switch (result) {
      PushEndpointSync.savedForReconnect =>
        endpoint == null ? '后台通知地址移除将在下次连接时同步' : '通知地址已保存，连接服务器后验证',
      PushEndpointSync.registered => endpoint == null ? '后台通知已关闭' : '后台通知已注册',
      PushEndpointSync.rejected =>
        endpoint == null ? '服务器未确认移除通知地址' : '服务器未配置兼容的 ntfy 通知 relay',
    };
    notifyListeners();
  }

  Future<void> _unregisterQuietly() async {
    try {
      await UnifiedPush.unregister(_instance);
    } catch (_) {
      // Notification delivery remains disabled locally even if the distributor
      // cannot be reached.
    }
  }

  Future<void> setEnabled(bool value) async {
    enabled = value;
    await _storage.write(key: _enabledKey, value: value.toString());
    notifyListeners();
  }

  bool shouldShow(RemoteNotification event) =>
      enabled && (categories[event.kind] ?? false);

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
    if (!shouldShow(event)) return;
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
    await _local.show(
      id: event.at & 0x7fffffff,
      title: title,
      body: detail,
      notificationDetails: const NotificationDetails(
        android: AndroidNotificationDetails(
          'omp_remote_events',
          'OMP Remote 通知',
          channelDescription: '任务完成、等待回答及控制权状态',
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
        'requestId': event.requestId,
        'at': event.at,
      }),
    );
  }

  static String _distributorName(String value) =>
      value.startsWith('org.unifiedpush.android.distributor.')
      ? value.substring('org.unifiedpush.android.distributor.'.length)
      : value;
}
