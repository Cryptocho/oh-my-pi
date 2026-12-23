import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:app_links/app_links.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import 'models.dart';
import 'foreground_notifications.dart';
import 'notification_center.dart';
import 'remote_client.dart';

const bool _connectionDiagnostics = bool.fromEnvironment(
  'OMP_REMOTE_CONNECTION_DIAGNOSTICS',
);

class PairedDevice {
  const PairedDevice({
    required this.deviceId,
    required this.kind,
    required this.label,
    required this.createdAt,
    required this.computerPaired,
    this.computerId,
    this.computerLabel,
    this.computerEnabled = false,
  });

  final String deviceId;
  final String kind;
  final String label;
  final int createdAt;
  final bool computerPaired;
  final String? computerId;
  final String? computerLabel;
  final bool computerEnabled;

  factory PairedDevice.fromJson(JsonMap json) {
    final computer = asJsonMap(json['computer']);
    return PairedDevice(
      deviceId: json['deviceId'] as String? ?? '',
      kind: json['kind'] as String? ?? '',
      label: json['label'] as String? ?? '',
      createdAt: json['createdAt'] as int? ?? 0,
      computerPaired: json['computer'] is Map,
      computerId: computer['computerId'] as String?,
      computerLabel: computer['label'] as String?,
      computerEnabled: computer['enabled'] is bool
          ? computer['enabled']! as bool
          : false,
    );
  }
}

class PairedComputer {
  const PairedComputer({
    required this.computerId,
    required this.label,
    required this.ownerId,
    required this.ownerName,
    required this.enabled,
  });

  final String computerId;
  final String label;
  final String ownerId;
  final String ownerName;
  final bool enabled;

  factory PairedComputer.fromJson(JsonMap json) {
    final computer = asJsonMap(json['computer']);
    return PairedComputer(
      computerId: computer['computerId'] as String? ?? '',
      label: computer['label'] as String? ?? 'OMP 电脑',
      ownerId: json['ownerId'] as String? ?? '',
      ownerName: json['ownerName'] as String? ?? '',
      enabled: computer['enabled'] is bool
          ? computer['enabled']! as bool
          : false,
    );
  }
}

class RemoteAppState extends ChangeNotifier {
  RemoteAppState() : this._(null);

  @visibleForTesting
  RemoteAppState.testing({required HttpClient httpClient}) : this._(httpClient);

  RemoteAppState._(this._httpClient) : _storage = const FlutterSecureStorage() {
    notifications = NotificationCenter(
      storage: _storage,
      onOpen: openNotification,
      onReceived: _recordNotification,
      onEndpoint: _savePushEndpoint,
    );
    foreground = ForegroundNotificationService();
    notifications.addListener(notifyListeners);
    foreground.addListener(notifyListeners);
    foreground.events.listen((event) {
      _recordNotification(event);
      if (notifications.shouldShow(event)) {
        unawaited(notifications.show(event));
      }
    });
  }

  static const String _serverKey = 'remote.server';
  static const String _credentialKey = 'remote.credential';
  static const String _nameKey = 'remote.name';
  static const String _identityKey = 'remote.identity';
  static const String _deviceKey = 'remote.device';
  static const String _deviceLabelKey = 'remote.device_label';

  final FlutterSecureStorage _storage;
  final HttpClient? _httpClient;
  late final NotificationCenter notifications;
  late final ForegroundNotificationService foreground;
  final StreamController<RemoteNotification> _openEvents =
      StreamController.broadcast(sync: true);
  final StreamController<RemoteClient?> _connectionEvents =
      StreamController.broadcast();
  final AppLinks _appLinks = AppLinks();
  StreamSubscription<Uri>? _linkSubscription;
  StreamSubscription<JsonMap>? _frameSubscription;
  RemoteClient? _client;
  RemoteNotification? _pendingOpen;
  Timer? _reconnectTimer;
  int _reconnectAttempt = 0;
  bool _reconnecting = false;

  String server = '';
  String displayName = '';
  String identityId = '';
  String deviceId = '';
  String deviceLabel = '';
  String? computerLabel;
  String? credential;
  String? error;
  String? info;
  bool connecting = false;
  bool authenticated = false;
  bool initialized = false;
  final Map<String, RemoteInstance> _instances = {};
  final Map<String, PairedComputer> _computers = {};
  final Map<String, Map<String, String>> _pendingControlRequests = {};
  final List<RemoteNotification> _notifications = [];
  List<RemoteInstance> get instances => List.unmodifiable(
    _instances.values.toList()..sort((a, b) {
      final owner = a.ownerName.compareTo(b.ownerName);
      if (owner != 0) return owner;
      final computer = a.computerLabel.compareTo(b.computerLabel);
      return computer != 0
          ? computer
          : a.status.title.compareTo(b.status.title);
    }),
  );
  List<PairedComputer> get pairedComputers =>
      List.unmodifiable(_computers.values);
  List<RemoteNotification> get recentNotifications =>
      List.unmodifiable(_notifications);
  Stream<RemoteNotification> get openEvents => _openEvents.stream;
  Stream<RemoteClient?> get connectionEvents => _connectionEvents.stream;
  RemoteClient? get client => _client;

  void _diagnoseConnection(String event) {
    if (_connectionDiagnostics) {
      debugPrint('OMP Remote connection: $event');
    }
  }

  String? pendingControlRequest(String instanceId, String sessionId) =>
      _pendingControlRequests[instanceId]?[sessionId];

  void setPendingControlRequest(
    String instanceId,
    String sessionId,
    String? requestId,
  ) {
    if (requestId == null) {
      final sessions = _pendingControlRequests[instanceId];
      sessions?.remove(sessionId);
      if (sessions?.isEmpty == true) _pendingControlRequests.remove(instanceId);
    } else {
      _pendingControlRequests.putIfAbsent(instanceId, () => {})[sessionId] =
          requestId;
    }
  }

  Future<void> initialize() async {
    server = await _storage.read(key: _serverKey) ?? '';
    credential = await _storage.read(key: _credentialKey);
    displayName = await _storage.read(key: _nameKey) ?? '';
    identityId = await _storage.read(key: _identityKey) ?? '';
    deviceId = await _storage.read(key: _deviceKey) ?? '';
    deviceLabel = await _storage.read(key: _deviceLabelKey) ?? '';
    await notifications.initialize();
    foreground.initialize();
    await foreground.restoreRunningState();
    _linkSubscription = _appLinks.uriLinkStream.listen(_handleUri);
    try {
      final initial = await _appLinks.getInitialLink();
      if (initial != null) _handleUri(initial);
    } catch (_) {
      // Initial link is optional; later links remain active.
    }
    initialized = true;
    authenticated =
        credential != null &&
        server.isNotEmpty &&
        identityId.isNotEmpty &&
        deviceId.isNotEmpty;
    notifyListeners();
    if (credential != null && server.isNotEmpty) {
      unawaited(connectSaved());
    }
  }

  Future<void> connectSaved() async {
    final saved = credential;
    if (saved == null || server.isEmpty) return;
    await connect(server, saved, activate: false);
  }

  Future<void> activate({
    required String address,
    required String code,
    required String name,
    required String deviceLabel,
  }) async {
    await _connect(
      address: address,
      activate: true,
      code: code,
      name: name,
      deviceLabel: deviceLabel,
    );
  }

  Future<void> connect(
    String address,
    String savedCredential, {
    bool activate = false,
  }) => _connect(
    address: address,
    activate: activate,
    savedCredential: savedCredential,
  );

  Future<void> _connect({
    required String address,
    required bool activate,
    String? code,
    String? name,
    String? deviceLabel,
    String? savedCredential,
  }) async {
    if (connecting) return;
    _diagnoseConnection('app connect start');
    final preserveSession = authenticated && !activate;
    _reconnectTimer?.cancel();
    connecting = true;
    error = null;
    info = null;
    notifyListeners();
    await _disconnect(clearCredential: false);
    try {
      final endpoint = RemoteClient.endpointFromInput(address);
      final nextClient = await RemoteClient.connect(
        endpoint,
        httpClient: _httpClient,
      );
      _client = nextClient;
      _listenToClient(nextClient);
      final device = activate
          ? await nextClient.activateAndAuthenticate(
              code: code!.trim(),
              name: name!.trim(),
              label: deviceLabel!.trim(),
            )
          : await nextClient.authenticate(savedCredential!);
      final response = device.response;
      server = endpoint.toString();
      credential = device.credential;
      identityId = response['identityId'] as String? ?? '';
      displayName = response['name'] as String? ?? name ?? displayName;
      deviceId = response['deviceId'] as String? ?? '';
      deviceLabel = response['label'] as String? ?? deviceLabel;
      computerLabel = asJsonMap(response['computer'])['label'] as String?;
      authenticated = true;
      _diagnoseConnection(
        'app authenticate result=success client_open=${nextClient.isOpen}',
      );
      _reconnectAttempt = 0;
      _connectionEvents.add(nextClient);
      await _storage.write(key: _serverKey, value: server);
      await _storage.write(key: _nameKey, value: displayName);
      await _storage.write(key: _credentialKey, value: credential);
      await _storage.write(key: _identityKey, value: identityId);
      await _storage.write(key: _deviceKey, value: deviceId);
      await _storage.write(key: _deviceLabelKey, value: deviceLabel);
      info = '已安全连接';
      final pendingPush = await _storage.read(key: 'push.endpoint');
      unawaited(
        _syncSavedPushEndpoint(notifications.pushEnabled ? pendingPush : null),
      );
      unawaited(refreshInstances());
      if (_pendingOpen case final event?) {
        openNotification(event);
      }
    } catch (exception) {
      _diagnoseConnection('app connect result=${exception.runtimeType}');
      error = _friendlyError(exception);
      final keepSession =
          preserveSession && exception is! RemoteProtocolException;
      await _disconnect(clearCredential: activate || !keepSession);
      if (keepSession) {
        authenticated = true;
        if (_isTransientConnectionError(exception)) _scheduleReconnect();
      }
    } finally {
      connecting = false;
      notifyListeners();
    }
  }

  Future<void> refreshInstances() async {
    final current = _client;
    if (!authenticated || current == null || !current.isOpen) return;
    try {
      await current.getInstances();
    } catch (exception) {
      error = _friendlyError(exception);
      notifyListeners();
    }
  }

  void _listenToClient(RemoteClient client) {
    _frameSubscription = client.frames.listen(
      _onFrame,
      onError: (_) => _connectionLost(client),
      onDone: () => _connectionLost(client),
    );
  }

  void _connectionLost(RemoteClient lost) {
    if (!identical(_client, lost)) return;
    _diagnoseConnection('app socket event=done');
    _client = null;
    _frameSubscription = null;
    error = '连接中断，正在尝试重新连接；离线期间不会发送操作';
    _connectionEvents.add(null);
    notifyListeners();
    _scheduleReconnect();
  }

  void _scheduleReconnect() {
    if (!authenticated ||
        credential == null ||
        server.isEmpty ||
        _reconnectTimer?.isActive == true) {
      return;
    }
    final delaySeconds = (1 << _reconnectAttempt.clamp(0, 6))
        .clamp(1, 60)
        .toInt();
    _reconnectAttempt++;
    _reconnectTimer = Timer(
      Duration(seconds: delaySeconds),
      () => unawaited(_reconnect()),
    );
  }

  Future<void> _reconnect() async {
    if (_reconnecting ||
        !authenticated ||
        credential == null ||
        server.isEmpty) {
      return;
    }
    _reconnecting = true;
    _diagnoseConnection('app reconnect start');
    connecting = true;
    notifyListeners();
    RemoteClient? nextClient;
    try {
      nextClient = await RemoteClient.connect(
        RemoteClient.endpointFromInput(server),
        httpClient: _httpClient,
      );
      final device = await nextClient.authenticate(credential!);
      final response = device.response;
      if (response['identityId'] != identityId ||
          response['deviceId'] != deviceId) {
        throw const RemoteProtocolException(
          'identity_changed',
          '服务器返回的设备身份不匹配，已停止自动连接。',
        );
      }
      _client = nextClient;
      _listenToClient(nextClient);
      authenticated = true;
      connecting = false;
      _reconnecting = false;
      _reconnectAttempt = 0;
      _diagnoseConnection(
        'app reconnect result=success client_open=${nextClient.isOpen}',
      );
      error = null;
      info = '连接已恢复';
      _connectionEvents.add(nextClient);
      final pendingPush = await _storage.read(key: 'push.endpoint');
      unawaited(
        _syncSavedPushEndpoint(notifications.pushEnabled ? pendingPush : null),
      );
      unawaited(refreshInstances());
    } catch (exception) {
      _diagnoseConnection('app reconnect result=${exception.runtimeType}');
      if (identical(_client, nextClient)) {
        _client = null;
        _connectionEvents.add(null);
      }
      await nextClient?.close();
      error = _friendlyError(exception);
      if (exception is RemoteProtocolException) {
        await _disconnect(clearCredential: true);
      } else {
        _scheduleReconnect();
      }
    } finally {
      connecting = false;
      _reconnecting = false;
      notifyListeners();
    }
  }

  Future<void> pauseConnection() async {
    _reconnectTimer?.cancel();
    final oldClient = _client;
    _diagnoseConnection(
      'app lifecycle=paused client_open=${oldClient?.isOpen ?? false}',
    );
    _client = null;
    await _frameSubscription?.cancel();
    _frameSubscription = null;
    if (oldClient != null) await oldClient.close();
    _connectionEvents.add(null);
    notifyListeners();
  }

  Future<void> resumeConnection() async {
    _diagnoseConnection(
      'app lifecycle=resumed authenticated=$authenticated client_open=${_client?.isOpen ?? false}',
    );
    if (authenticated && credential != null && _client == null) {
      await _reconnect();
    }
  }

  Future<List<PairedDevice>> getDevices() async {
    final response = await _requireClient().getDevices();
    final devices = (response['devices'] as List? ?? const [])
        .whereType<Map>()
        .map((item) => PairedDevice.fromJson(asJsonMap(item)))
        .toList();
    _computers.clear();
    for (final device in devices) {
      final computerId = device.computerId;
      final computerLabel = device.computerLabel;
      if (!device.computerPaired ||
          computerId == null ||
          computerId.isEmpty ||
          computerLabel == null ||
          computerLabel.isEmpty) {
        continue;
      }
      _computers[computerId] = PairedComputer(
        computerId: computerId,
        label: computerLabel,
        ownerId: identityId,
        ownerName: displayName,
        enabled: device.computerEnabled,
      );
    }
    notifyListeners();
    return devices;
  }

  Future<void> revokeDevice(String deviceId) async {
    await _requireClient().revokeDevice(deviceId);
  }

  Future<PairedComputer> pairComputer(String code) async {
    final response = await _requireClient().confirmPairing(code.trim());
    final computer = PairedComputer.fromJson(response);
    if (computer.computerId.isEmpty) {
      throw const FormatException('配对结果缺少电脑标识。');
    }
    _computers[computer.computerId] = computer;
    notifyListeners();
    return computer;
  }

  Future<PushEndpointSync> _savePushEndpoint(String? endpoint) async {
    final current = _client;
    if (authenticated && current != null && current.isOpen) {
      try {
        if (endpoint == null) {
          await _storage.delete(key: 'push.endpoint');
        } else {
          await _storage.write(key: 'push.endpoint', value: endpoint);
        }
        await current.setPushEndpoint(endpoint);
        return PushEndpointSync.registered;
      } catch (_) {
        return PushEndpointSync.rejected;
      }
    }
    try {
      if (endpoint == null) {
        await _storage.delete(key: 'push.endpoint');
      } else {
        await _storage.write(key: 'push.endpoint', value: endpoint);
      }
    } catch (_) {
      return PushEndpointSync.rejected;
    }
    notifyListeners();
    return PushEndpointSync.savedForReconnect;
  }

  Future<void> _syncSavedPushEndpoint(String? endpoint) async {
    final result = await _savePushEndpoint(endpoint);
    notifications.reportEndpointSync(endpoint, result);
  }

  Future<void> setNotificationsEnabled(bool value) async {
    await notifications.setEnabled(value);
    notifyListeners();
  }

  Future<bool> startForegroundNotifications() async {
    if (!authenticated || credential == null || server.isEmpty) {
      error = '请先连接服务器';
      notifyListeners();
      return false;
    }
    final started = await foreground.start(
      endpoint: server,
      credential: credential!,
    );
    if (started) await setNotificationsEnabled(true);
    return started;
  }

  Future<void> stopForegroundNotifications() => foreground.stop();

  void openNotification(RemoteNotification event) {
    _pendingOpen = event;
    if (!authenticated) {
      return;
    }
    _openEvents.add(event);
  }

  RemoteNotification? takePendingOpen() {
    final event = _pendingOpen;
    _pendingOpen = null;
    return event;
  }

  void consumePendingOpen(RemoteNotification event) {
    if (identical(_pendingOpen, event)) _pendingOpen = null;
  }

  void _recordNotification(RemoteNotification event) {
    if (event.kind == 'control_decision' && event.requestId != null) {
      final sessions = _pendingControlRequests[event.instanceId];
      sessions?.removeWhere((_, requestId) => requestId == event.requestId);
      if (sessions?.isEmpty == true) {
        _pendingControlRequests.remove(event.instanceId);
      }
    }
    _notifications.removeWhere(
      (item) =>
          item.kind == event.kind &&
          item.instanceId == event.instanceId &&
          item.sessionId == event.sessionId &&
          item.at == event.at,
    );
    _notifications.insert(0, event);
    if (_notifications.length > 50) _notifications.removeLast();
    notifyListeners();
  }

  void _onFrame(JsonMap frame) {
    switch (frame['type']) {
      case 'instances':
        _instances
          ..clear()
          ..addEntries(
            ((frame['instances'] as List?) ?? const [])
                .whereType<Map>()
                .map((item) => RemoteInstance.fromJson(asJsonMap(item)))
                .map((instance) => MapEntry(instance.instanceId, instance)),
          );
      case 'instance':
        final instance = RemoteInstance.fromJson(asJsonMap(frame['instance']));
        _instances[instance.instanceId] = instance;
      case 'instance_remove':
        final instanceId = frame['instanceId'];
        if (instanceId is String) _instances.remove(instanceId);
      case 'notification':
        final notification = RemoteNotification.tryParse(jsonEncode(frame));
        if (notification != null) {
          _recordNotification(notification);
          if (notifications.shouldShow(notification)) {
            unawaited(notifications.show(notification));
          }
        }
      case 'device_revoked':
        if (frame['deviceId'] == deviceId) {
          error = '此设备已被撤销，请重新激活';
          unawaited(signOut());
        }
      case 'error':
        error = '${frame['message'] ?? '连接错误'}';
    }
    notifyListeners();
  }

  void _handleUri(Uri uri) {
    if (uri.scheme != 'ompremote' ||
        uri.host != 'session' ||
        uri.pathSegments.length != 1) {
      return;
    }
    final instanceId = uri.pathSegments.single;
    final sessionId = uri.queryParameters['sessionId'];
    if (instanceId.isEmpty || sessionId == null || sessionId.isEmpty) return;
    openNotification(
      RemoteNotification(
        kind: 'complete',
        instanceId: instanceId,
        sessionId: sessionId,
        at: DateTime.now().millisecondsSinceEpoch,
      ),
    );
  }

  RemoteClient _requireClient() {
    final current = _client;
    if (!authenticated || current == null || !current.isOpen) {
      throw StateError('连接已断开，请重新连接后再试。');
    }
    return current;
  }

  Future<void> signOut() async {
    _reconnectTimer?.cancel();
    if (foreground.enabled) await foreground.stop();
    if (notifications.pushEnabled) {
      try {
        await notifications.disable();
      } catch (_) {
        // Always remove local credentials even if the distributor is down.
      }
    }
    await _disconnect(clearCredential: true);
    credential = null;
    authenticated = false;
    deviceId = '';
    deviceLabel = '';
    identityId = '';
    displayName = '';
    computerLabel = null;
    await _storage.delete(key: _deviceKey);
    await _storage.delete(key: _identityKey);
    await _storage.delete(key: _deviceLabelKey);
    await _storage.delete(key: _nameKey);
    _instances.clear();
    _computers.clear();
    _pendingControlRequests.clear();
    notifyListeners();
  }

  Future<void> _disconnect({required bool clearCredential}) async {
    _reconnectTimer?.cancel();
    authenticated = false;
    await _frameSubscription?.cancel();
    _frameSubscription = null;
    final oldClient = _client;
    _client = null;
    if (oldClient != null && !_connectionEvents.isClosed) {
      _connectionEvents.add(null);
    }
    if (oldClient != null) await oldClient.close();
    _instances.clear();
    if (clearCredential) {
      credential = null;
      await _storage.delete(key: _credentialKey);
      await _storage.delete(key: _identityKey);
      await _storage.delete(key: _deviceKey);
      await _storage.delete(key: _deviceLabelKey);
    }
  }

  static String _friendlyError(Object exception) {
    if (exception is RemoteProtocolException) return exception.message;
    if (exception is FormatException) return exception.message;
    if (exception is HandshakeException || exception is TlsException) {
      return 'TLS 证书验证失败，请检查服务器 IP 证书与系统时间';
    }
    if (exception is SocketException) return '无法连接服务器，请检查网络和 IP 地址';
    if (exception is TimeoutException) return '服务器响应超时';
    return '连接失败：$exception';
  }

  static bool _isTransientConnectionError(Object exception) =>
      exception is SocketException || exception is TimeoutException;

  @override
  void dispose() {
    unawaited(_linkSubscription?.cancel());
    notifications.removeListener(notifyListeners);
    foreground.removeListener(notifyListeners);
    notifications.dispose();
    foreground.dispose();
    unawaited(_disconnect(clearCredential: false));
    unawaited(_openEvents.close());
    unawaited(_connectionEvents.close());
    super.dispose();
  }
}
