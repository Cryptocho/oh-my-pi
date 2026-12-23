import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:flutter_foreground_task/flutter_foreground_task.dart';

import 'models.dart';
import 'remote_client.dart';

@pragma('vm:entry-point')
void startRemoteForegroundTask() {
  FlutterForegroundTask.setTaskHandler(_RemoteNotificationTask());
}

class ForegroundNotificationService extends ChangeNotifier {
  final StreamController<RemoteNotification> _events =
      StreamController.broadcast();
  bool enabled = false;
  String status = '前台接收未启用';
  Stream<RemoteNotification> get events => _events.stream;

  void initialize() {
    FlutterForegroundTask.addTaskDataCallback(_onTaskData);
    FlutterForegroundTask.init(
      androidNotificationOptions: AndroidNotificationOptions(
        channelId: 'omp_remote_foreground',
        channelName: 'OMP Remote 前台接收',
        channelDescription: '用户主动开启的实时通知连接',
        onlyAlertOnce: true,
      ),
      iosNotificationOptions: const IOSNotificationOptions(
        showNotification: false,
        playSound: false,
      ),
      foregroundTaskOptions: ForegroundTaskOptions(
        eventAction: ForegroundTaskEventAction.nothing(),
        autoRunOnBoot: false,
        autoRunOnMyPackageReplaced: false,
        allowWakeLock: false,
        allowWifiLock: false,
      ),
    );
  }

  Future<bool> start({
    required String endpoint,
    required String credential,
  }) async {
    if (credential.isEmpty) {
      status = '请先连接服务器';
      notifyListeners();
      return false;
    }
    final permission =
        await FlutterForegroundTask.checkNotificationPermission();
    if (permission != NotificationPermission.granted) {
      final requested =
          await FlutterForegroundTask.requestNotificationPermission();
      if (requested != NotificationPermission.granted) {
        status = '需要通知权限才能显示前台连接状态';
        notifyListeners();
        return false;
      }
    }
    final result = await FlutterForegroundTask.startService(
      serviceId: 5831,
      serviceTypes: const [ForegroundServiceTypes.remoteMessaging],
      notificationTitle: 'OMP Remote · 前台通知',
      notificationText: '正在连接服务器…',
      notificationInitialRoute: '/',
      callback: startRemoteForegroundTask,
    );
    if (result is ServiceRequestFailure) {
      status = '无法启动前台通知：${result.error}';
      notifyListeners();
      return false;
    }
    FlutterForegroundTask.sendDataToTask({
      'endpoint': endpoint,
      'credential': credential,
    });
    enabled = true;
    status = '正在连接；此模式会持续使用网络并显示通知';
    notifyListeners();
    return true;
  }

  Future<void> stop() async {
    await FlutterForegroundTask.stopService();
    enabled = false;
    status = '前台接收已关闭';
    notifyListeners();
  }

  Future<void> restoreRunningState() async {
    enabled = await FlutterForegroundTask.isRunningService;
    if (enabled) {
      status = '前台连接服务正在运行';
    }
    notifyListeners();
  }

  void _onTaskData(Object data) {
    if (data is! Map) return;
    final event = RemoteNotification.tryParse(jsonEncode(data));
    if (event == null) return;
    _events.add(event);
  }

  @override
  void dispose() {
    FlutterForegroundTask.removeTaskDataCallback(_onTaskData);
    unawaited(_events.close());
    super.dispose();
  }
}

class _RemoteNotificationTask extends TaskHandler {
  RemoteClient? _client;
  StreamSubscription<JsonMap>? _frames;
  Timer? _retryTimer;
  String? _endpoint;
  String? _credential;
  int _attempt = 0;
  bool _connecting = false;
  bool _stopping = false;

  @override
  Future<void> onStart(DateTime timestamp, TaskStarter starter) async {}

  @override
  void onReceiveData(Object data) {
    if (data is! Map) return;
    final endpoint = data['endpoint'];
    final credential = data['credential'];
    if (endpoint is! String || credential is! String) return;
    _endpoint = endpoint;
    _credential = credential;
    _retryTimer?.cancel();
    _attempt = 0;
    unawaited(_connect());
  }

  Future<void> _connect() async {
    if (_connecting || _stopping) return;
    final endpoint = _endpoint;
    final credential = _credential;
    if (endpoint == null || credential == null) return;
    _connecting = true;
    try {
      await _frames?.cancel();
      await _client?.close();
      final next = await RemoteClient.connect(Uri.parse(endpoint));
      await next.authenticate(credential);
      if (_stopping) {
        await next.close();
        return;
      }
      _client = next;
      _frames = next.frames.listen(
        (frame) {
          if (frame['type'] != 'notification') return;
          final event = RemoteNotification.tryParse(jsonEncode(frame));
          if (event != null) {
            FlutterForegroundTask.sendDataToMain({
              'v': 1,
              'type': 'notification',
              'kind': event.kind,
              'instanceId': event.instanceId,
              'sessionId': event.sessionId,
              'requestId': event.requestId,
              'at': event.at,
            });
          }
        },
        onError: (_) => _scheduleRetry(),
        onDone: _scheduleRetry,
      );
      _attempt = 0;
      FlutterForegroundTask.updateService(
        notificationTitle: 'OMP Remote · 前台通知',
        notificationText: '已连接；点击打开应用',
      );
    } catch (_) {
      _scheduleRetry();
    } finally {
      _connecting = false;
    }
  }

  void _scheduleRetry() {
    if (_stopping || _retryTimer?.isActive == true) return;
    final seconds = math.min(60, 1 << math.min(_attempt, 6)).toInt();
    _attempt++;
    FlutterForegroundTask.updateService(
      notificationTitle: 'OMP Remote · 前台通知',
      notificationText: '连接中断，$seconds 秒后重试',
    );
    _retryTimer = Timer(Duration(seconds: seconds), _connect);
  }

  @override
  void onRepeatEvent(DateTime timestamp) {}

  @override
  Future<void> onDestroy(DateTime timestamp, bool isTimeout) async {
    _stopping = true;
    _retryTimer?.cancel();
    await _frames?.cancel();
    await _client?.close();
    _frames = null;
    _client = null;
  }
}
