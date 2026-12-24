import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_foreground_task/flutter_foreground_task.dart';

import 'models.dart';
import 'notification_center.dart';
import 'remote_client.dart';

const _residentIcon = NotificationIcon(
  metaDataName: 'dev.ohmypi.omp_remote.NOTIFICATION_ICON',
  backgroundColor: NotificationCenter.iconColor,
);

@pragma('vm:entry-point')
void startRemoteForegroundTask() {
  FlutterForegroundTask.setTaskHandler(_RemoteNotificationTask());
}

class ForegroundNotificationService extends ChangeNotifier {
  final StreamController<RemoteNotification> _stateEvents =
      StreamController.broadcast();
  final FlutterLocalNotificationsPlugin _local =
      FlutterLocalNotificationsPlugin();
  bool enabled = false;
  bool connected = false;
  String status = '后台常驻接收已关闭';
  Stream<RemoteNotification> get stateEvents => _stateEvents.stream;

  void initialize() {
    FlutterForegroundTask.addTaskDataCallback(_onTaskData);
    FlutterForegroundTask.init(
      androidNotificationOptions: AndroidNotificationOptions(
        channelId: 'omp_remote_foreground',
        channelName: 'OMP Remote 后台接收',
        channelDescription: '保持已登录设备的实时通知连接',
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
    required bool notificationsEnabled,
    required bool ownSessionsOnly,
    required Map<String, bool> categories,
    bool requestPermission = false,
  }) async {
    if (credential.isEmpty) {
      status = '请先登录 OMP Remote';
      notifyListeners();
      return false;
    }
    var permission = await _notificationPermissionGranted();
    if (!permission && requestPermission) {
      final requested =
          await FlutterForegroundTask.requestNotificationPermission();
      permission =
          requested == NotificationPermission.granted &&
          await _notificationPermissionGranted();
    }
    if (!permission) {
      if (await FlutterForegroundTask.isRunningService) {
        await FlutterForegroundTask.stopService();
      }
      enabled = false;
      connected = false;
      status = '通知权限已关闭，请在设置中允许通知后重试';
      notifyListeners();
      return false;
    }

    enabled = true;
    connected = false;
    status = '正在连接服务器…';
    notifyListeners();
    if (!await FlutterForegroundTask.isRunningService) {
      final result = await FlutterForegroundTask.startService(
        serviceId: 5831,
        serviceTypes: const [ForegroundServiceTypes.remoteMessaging],
        notificationTitle: 'OMP Remote · 后台接收',
        notificationText: status,
        notificationIcon: _residentIcon,
        notificationInitialRoute: '/',
        callback: startRemoteForegroundTask,
      );
      if (result is ServiceRequestFailure) {
        enabled = false;
        status = '无法启动后台接收：${result.error}';
        notifyListeners();
        return false;
      }
    }
    FlutterForegroundTask.sendDataToTask({
      'type': 'connect',
      'endpoint': endpoint,
      'credential': credential,
      'notificationsEnabled': notificationsEnabled,
      'ownSessionsOnly': ownSessionsOnly,
      'categories': categories,
    });
    return true;
  }

  Future<void> stop() async {
    if (await FlutterForegroundTask.isRunningService) {
      await FlutterForegroundTask.stopService();
    }
    enabled = false;
    connected = false;
    status = '后台常驻接收已关闭';
    notifyListeners();
  }

  Future<void> restoreRunningState() async {
    enabled = await FlutterForegroundTask.isRunningService;
    if (enabled && !await _notificationPermissionGranted()) {
      await FlutterForegroundTask.stopService();
      enabled = false;
      connected = false;
      status = '通知权限已关闭，后台接收已停止';
    } else if (!enabled) {
      connected = false;
      status = '后台常驻接收已关闭';
    } else if (!connected) {
      status = '后台接收服务正在恢复连接…';
    }
    notifyListeners();
  }

  Future<bool> _notificationPermissionGranted() async {
    final permission =
        await FlutterForegroundTask.checkNotificationPermission();
    if (permission != NotificationPermission.granted) return false;
    final notificationsAllowed = await _local
        .resolvePlatformSpecificImplementation<
          AndroidFlutterLocalNotificationsPlugin
        >()
        ?.areNotificationsEnabled();
    return notificationsAllowed != false;
  }

  void updateNotificationPreferences({
    required bool notificationsEnabled,
    required bool ownSessionsOnly,
    required Map<String, bool> categories,
  }) {
    if (!enabled) return;
    FlutterForegroundTask.sendDataToTask({
      'type': 'preferences',
      'notificationsEnabled': notificationsEnabled,
      'ownSessionsOnly': ownSessionsOnly,
      'categories': categories,
    });
  }

  void _onTaskData(Object data) {
    if (data is! Map) return;
    if (data['type'] == 'notification') {
      final event = RemoteNotification.tryParse(jsonEncode(data));
      if (event != null) _stateEvents.add(event);
      return;
    }
    if (data['type'] != 'status') return;
    enabled = data['running'] is bool ? data['running']! as bool : enabled;
    connected = data['connected'] is bool
        ? data['connected']! as bool
        : connected;
    if (data['status'] is String) status = data['status']! as String;
    notifyListeners();
  }

  @override
  void dispose() {
    FlutterForegroundTask.removeTaskDataCallback(_onTaskData);
    unawaited(_stateEvents.close());
    super.dispose();
  }
}

class _RemoteNotificationTask extends TaskHandler {
  _RemoteNotificationTask({
    FlutterSecureStorage? storage,
    Future<RemoteClient> Function(Uri endpoint)? connect,
    this._deliver,
  }) : _storage = storage ?? const FlutterSecureStorage(),
       _connectClient = connect ?? RemoteClient.connect;

  final FlutterSecureStorage _storage;
  final Future<RemoteClient> Function(Uri endpoint) _connectClient;
  final Future<void> Function(RemoteNotification event)? _deliver;
  final FlutterLocalNotificationsPlugin _local =
      FlutterLocalNotificationsPlugin();
  RemoteClient? _client;
  StreamSubscription<JsonMap>? _frames;
  Timer? _retryTimer;
  String? _endpoint;
  String? _credential;
  int _attempt = 0;
  int _generation = 0;
  bool _connecting = false;
  bool _stopping = false;
  bool _notificationsEnabled = true;
  String _identityId = '';
  bool _ownershipLoaded = false;
  RemoteClient? _ownershipClient;
  final Map<String, String> _instanceOwners = {};
  final Map<String, LauncherPresence> _launchers = {};
  final List<JsonMap> _pendingLaunchFrames = [];
  bool _launchersLoaded = false;
  late final NotificationOwnershipFilter _ownershipFilter =
      NotificationOwnershipFilter(
        ownerIdFor: (instanceId) => _instanceOwners[instanceId],
        identityId: () => _identityId,
        canDeliver: (event) =>
            _notificationsEnabled && (_categories[event.kind] ?? false),
        deliver: _dispatchNotification,
      );
  String _shutdownStatus = '后台常驻接收已停止';
  Map<String, bool> _categories = {
    for (final kind in NotificationCenter.kinds) kind: true,
  };

  @override
  Future<void> onStart(DateTime timestamp, TaskStarter starter) async {
    await NotificationCenter.initializeLocalNotifications(_local);
    if (await _storage.read(key: 'notifications.resident_enabled') == 'false') {
      _shutdownStatus = '后台常驻接收已关闭';
      _setStatus(_shutdownStatus, connected: false, running: false);
      unawaited(FlutterForegroundTask.stopService());
      return;
    }
    _notificationsEnabled =
        await _storage.read(key: 'notifications.enabled') != 'false';
    _ownershipFilter.setOnlyOwnedSessions(
      await _storage.read(key: 'notifications.own_sessions_only') == 'true',
    );
    final categories = <String, bool>{};
    for (final kind in NotificationCenter.kinds) {
      categories[kind] =
          await _storage.read(key: 'notifications.category.$kind') != 'false';
    }
    _categories = categories;
    final endpoint = await _storage.read(key: 'remote.server');
    final credential = await _storage.read(key: 'remote.credential');
    if (endpoint == null || credential == null || credential.isEmpty) {
      _shutdownStatus = '未找到登录凭证，后台接收已停止';
      _setStatus(_shutdownStatus, connected: false, running: false);
      unawaited(FlutterForegroundTask.stopService());
      return;
    }
    _endpoint = endpoint;
    _credential = credential;
    _generation++;
    unawaited(_connect());
  }

  @override
  void onReceiveData(Object data) {
    if (data is! Map) return;
    if (data['type'] == 'preferences') {
      final wasOwnSessionsOnly = _ownershipFilter.onlyOwnedSessions;
      _notificationsEnabled = data['notificationsEnabled'] is bool
          ? data['notificationsEnabled']! as bool
          : _notificationsEnabled;
      final ownSessionsOnly = data['ownSessionsOnly'] is bool
          ? data['ownSessionsOnly']! as bool
          : wasOwnSessionsOnly;
      _categories = _parseCategories(data['categories'], _categories);
      _ownershipFilter.setOnlyOwnedSessions(ownSessionsOnly);
      _ownershipFilter.ownershipChanged();
      if (ownSessionsOnly) {
        if (!wasOwnSessionsOnly) {
          _ownershipLoaded = false;
          _instanceOwners.clear();
        }
        final current = _client;
        if (!wasOwnSessionsOnly || !_ownershipLoaded) {
          if (current != null) {
            unawaited(_loadOwnershipSafely(current, _generation));
          }
        }
      }
      return;
    }
    if (data['type'] != 'connect') return;
    final endpoint = data['endpoint'];
    final credential = data['credential'];
    if (endpoint is! String || credential is! String) return;
    _endpoint = endpoint;
    _credential = credential;
    _notificationsEnabled = data['notificationsEnabled'] is bool
        ? data['notificationsEnabled']! as bool
        : _notificationsEnabled;
    final ownSessionsOnly = data['ownSessionsOnly'] is bool
        ? data['ownSessionsOnly']! as bool
        : _ownershipFilter.onlyOwnedSessions;
    _categories = _parseCategories(data['categories'], _categories);
    _ownershipFilter.setOnlyOwnedSessions(ownSessionsOnly);
    _generation++;
    _retryTimer?.cancel();
    _attempt = 0;
    if (!_connecting) unawaited(_connect());
  }

  Future<void> _connect() async {
    if (_connecting || _stopping) return;
    final endpoint = _endpoint;
    final credential = _credential;
    if (endpoint == null || credential == null) return;
    final generation = _generation;
    _connecting = true;
    _setStatus('正在连接服务器…', connected: false);
    RemoteClient? next;
    try {
      await _frames?.cancel();
      await _client?.close();
      next = await _connectClient(Uri.parse(endpoint));
      final authenticatedDevice = await next.authenticate(credential);
      final identityId = await _storage.read(key: 'remote.identity');
      final deviceId = await _storage.read(key: 'remote.device');
      if ((identityId != null &&
              identityId.isNotEmpty &&
              authenticatedDevice.response['identityId'] != identityId) ||
          (deviceId != null &&
              deviceId.isNotEmpty &&
              authenticatedDevice.response['deviceId'] != deviceId)) {
        throw const RemoteProtocolException(
          'identity_changed',
          '服务器返回的设备身份不匹配。',
        );
      }
      if (_stopping || generation != _generation) {
        await next.close();
        return;
      }
      _identityId = authenticatedDevice.response['identityId'] as String? ?? '';
      _instanceOwners.clear();
      _launchers.clear();
      _pendingLaunchFrames.clear();
      _launchersLoaded = false;
      _ownershipLoaded = false;
      _ownershipClient = null;
      _ownershipFilter.clear();
      _client = next;
      _frames = next.frames.listen(
        (frame) {
          if (generation != _generation || !identical(_client, next)) return;
          switch (frame['type']) {
            case 'instances':
              _replaceInstanceOwners(frame['instances']);
              _ownershipLoaded = true;
              _ownershipFilter.ownershipChanged();
            case 'instance':
              _applyInstanceOwner(frame['instance']);
              _ownershipFilter.ownershipChanged();
            case 'instance_remove':
              final instanceId = frame['instanceId'];
              if (instanceId is String) _instanceOwners.remove(instanceId);
              _ownershipFilter.ownershipChanged();
            case 'launchers':
              _replaceLaunchers(frame['launchers']);
              _flushPendingLaunchFrames();
            case 'launcher_presence':
              final computerId = frame['computerId'];
              if (frame['state'] == 'online' && frame['launcher'] is Map) {
                final launcher = LauncherPresence.fromJson(
                  asJsonMap(frame['launcher']),
                );
                if (launcher.computerId.isNotEmpty) {
                  _launchers[launcher.computerId] = launcher;
                  _flushPendingLaunchFrames();
                }
              } else if (computerId is String) {
                _launchers.remove(computerId);
              }
            case 'launch_pending':
              _receiveLaunchPending(frame);
            case 'notification':
              final event = RemoteNotification.tryParse(jsonEncode(frame));
              if (event != null) {
                _ownershipFilter.handle(event);
                FlutterForegroundTask.sendDataToMain({
                  'v': 1,
                  'type': 'notification',
                  'kind': event.kind,
                  'instanceId': event.instanceId,
                  'sessionId': event.sessionId,
                  if (event.requestId != null) 'requestId': event.requestId,
                  'at': event.at,
                });
              }
            case 'device_revoked':
              _stopForRevocation();
          }
        },
        onError: (_) => _scheduleRetry(generation),
        onDone: () => _scheduleRetry(generation),
      );
      await _loadLaunchers(next, generation);
      if (_ownershipFilter.onlyOwnedSessions) {
        await _loadOwnership(next, generation);
      }
      if (_stopping || generation != _generation) {
        await next.close();
        return;
      }
      _attempt = 0;
      _setStatus('已连接 · 正在接收通知', connected: true);
    } catch (exception) {
      if (next != null && !identical(next, _client)) {
        try {
          await next.close();
        } catch (_) {
          // Retry behavior is more important than a failed cleanup.
        }
      }
      if (generation != _generation || _stopping) return;
      if (exception is RemoteProtocolException &&
          const {
            'invalid_credential',
            'device_revoked',
            'identity_changed',
          }.contains(exception.code)) {
        _stopping = true;
        _shutdownStatus = '登录凭证已失效，请重新登录';
        _setStatus(_shutdownStatus, connected: false, running: false);
        unawaited(FlutterForegroundTask.stopService());
      } else {
        _scheduleRetry(generation);
      }
    } finally {
      _connecting = false;
      if (generation != _generation && !_stopping) unawaited(_connect());
    }
  }

  void _scheduleRetry(int generation) {
    if (_stopping ||
        generation != _generation ||
        _retryTimer?.isActive == true) {
      return;
    }
    final seconds = math.min(60, 1 << math.min(_attempt, 6)).toInt();
    _attempt++;
    _setStatus('连接中断，$seconds 秒后重试', connected: false);
    _retryTimer = Timer(Duration(seconds: seconds), _connect);
  }

  void _setStatus(
    String value, {
    required bool connected,
    bool running = true,
  }) {
    FlutterForegroundTask.sendDataToMain({
      'type': 'status',
      'running': running,
      'connected': connected,
      'status': value,
    });
    unawaited(
      FlutterForegroundTask.updateService(
        notificationTitle: 'OMP Remote · 后台接收',
        notificationText: value,
        // Restored tasks otherwise keep the icon saved by the previous app.
        notificationIcon: _residentIcon,
      ),
    );
  }

  void _stopForRevocation() {
    if (_stopping) return;
    _stopping = true;
    _credential = null;
    _endpoint = null;
    _retryTimer?.cancel();
    _shutdownStatus = '设备已撤销，后台接收已停止';
    _setStatus(_shutdownStatus, connected: false, running: false);
    unawaited(FlutterForegroundTask.stopService());
  }

  static Map<String, bool> _parseCategories(
    Object? value,
    Map<String, bool> fallback,
  ) {
    if (value is! Map) return fallback;
    return {
      for (final kind in NotificationCenter.kinds)
        kind: value[kind] is bool ? value[kind]! as bool : false,
    };
  }

  Future<void> _loadOwnership(RemoteClient client, int generation) async {
    if (_ownershipLoaded ||
        !identical(_client, client) ||
        _ownershipClient != null) {
      return;
    }
    _ownershipClient = client;
    try {
      final response = await client.getInstances();
      if (generation != _generation || !identical(_client, client)) return;
      _replaceInstanceOwners(response['instances']);
      _ownershipLoaded = true;
      _ownershipFilter.ownershipChanged();
    } catch (_) {
      if (!client.isOpen) rethrow;
    } finally {
      if (identical(_ownershipClient, client)) _ownershipClient = null;
    }
  }

  Future<void> _loadLaunchers(RemoteClient client, int generation) async {
    try {
      final response = await client.getLaunchers();
      if (generation != _generation || !identical(_client, client)) return;
      _replaceLaunchers(response['launchers']);
      _flushPendingLaunchFrames();
    } catch (_) {
      if (!client.isOpen) rethrow;
    }
  }

  Future<void> _loadOwnershipSafely(RemoteClient client, int generation) async {
    try {
      await _loadOwnership(client, generation);
    } catch (_) {
      if (generation == _generation &&
          identical(_client, client) &&
          !_stopping) {
        _scheduleRetry(generation);
      }
    }
  }

  void _replaceInstanceOwners(Object? value) {
    _instanceOwners.clear();
    if (value is List) {
      for (final item in value.whereType<Map>()) {
        _applyInstanceOwner(item);
      }
    }
  }

  void _replaceLaunchers(Object? value) {
    _launchers.clear();
    _launchersLoaded = true;
    if (value is List) {
      for (final item in value.whereType<Map>()) {
        final launcher = LauncherPresence.fromJson(asJsonMap(item));
        if (launcher.computerId.isNotEmpty) {
          _launchers[launcher.computerId] = launcher;
        }
      }
    }
  }

  void _receiveLaunchPending(JsonMap frame) {
    final computerId = frame['computerId'];
    if (computerId is String && _launchers.containsKey(computerId)) {
      _deliverLaunchPending(frame);
    } else if (!_launchersLoaded && _pendingLaunchFrames.length < 32) {
      _pendingLaunchFrames.add(frame);
    }
  }

  void _flushPendingLaunchFrames() {
    if (_pendingLaunchFrames.isEmpty) return;
    final pending = List<JsonMap>.of(_pendingLaunchFrames);
    _pendingLaunchFrames.clear();
    for (final frame in pending) {
      _receiveLaunchPending(frame);
    }
  }

  void _deliverLaunchPending(JsonMap frame) {
    final event = _launchNotification(frame);
    if (event == null ||
        event.ownerId != _identityId ||
        event.requesterIdentityId == event.ownerId) {
      return;
    }
    if (_notificationsEnabled && (_categories[event.kind] ?? false)) {
      _dispatchNotification(event);
    }
    FlutterForegroundTask.sendDataToMain(event.toJson());
  }

  RemoteNotification? _launchNotification(JsonMap frame) {
    final computerId = frame['computerId'];
    final projectId = frame['projectId'];
    if (computerId is! String || projectId is! String) return null;
    final launcher = _launchers[computerId];
    String? projectLabel;
    for (final project in launcher?.projects ?? const <LauncherProject>[]) {
      if (project.projectId == projectId) {
        projectLabel = project.label;
        break;
      }
    }
    return RemoteNotification.fromLaunchPending(
      frame,
      computerLabel: launcher?.label,
      projectLabel: projectLabel,
      ownerId: launcher?.ownerId,
    );
  }

  void _applyInstanceOwner(Object? value) {
    if (value is! Map) return;
    final instance = RemoteInstance.fromJson(asJsonMap(value));
    if (instance.instanceId.isEmpty) return;
    if (instance.ownerId.isEmpty) {
      _instanceOwners.remove(instance.instanceId);
    } else {
      _instanceOwners[instance.instanceId] = instance.ownerId;
    }
  }

  void _dispatchNotification(RemoteNotification event) {
    unawaited(
      _deliver?.call(event) ??
          NotificationCenter.showLocalNotification(_local, event),
    );
  }

  @override
  void onRepeatEvent(DateTime timestamp) {}

  @override
  Future<void> onDestroy(DateTime timestamp, bool isTimeout) async {
    _stopping = true;
    _retryTimer?.cancel();
    _ownershipFilter.clear();
    await _frames?.cancel();
    await _client?.close();
    _frames = null;
    _client = null;
    FlutterForegroundTask.sendDataToMain({
      'type': 'status',
      'running': false,
      'connected': false,
      'status': _shutdownStatus,
    });
  }
}

@visibleForTesting
TaskHandler createRemoteNotificationTask({
  FlutterSecureStorage? storage,
  Future<RemoteClient> Function(Uri endpoint)? connect,
  Future<void> Function(RemoteNotification event)? deliver,
}) => _RemoteNotificationTask(
  storage: storage,
  connect: connect,
  deliver: deliver,
);
