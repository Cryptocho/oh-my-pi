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

class _ActivationCancelled implements Exception {
  const _ActivationCancelled();
}

RemoteNotification? notificationFromDeepLink(Uri uri) {
  if (uri.scheme != 'ompremote' ||
      uri.host != 'session' ||
      uri.pathSegments.length != 1) {
    return null;
  }
  final instanceId = uri.pathSegments.single;
  final sessionId = uri.queryParameters['sessionId'];
  if (instanceId.isEmpty || sessionId == null || sessionId.isEmpty) {
    return null;
  }
  return RemoteNotification(
    kind: 'complete',
    instanceId: instanceId,
    sessionId: sessionId,
    at: DateTime.now().millisecondsSinceEpoch,
  );
}

class PairedDevice {
  const PairedDevice({
    required this.deviceId,
    required this.kind,
    required this.label,
    required this.createdAt,
    this.computerId,
    this.computerLabel,
    this.computerEnabled = false,
  });

  final String deviceId;
  final String kind;
  final String label;
  final int createdAt;
  final String? computerId;
  final String? computerLabel;
  final bool computerEnabled;
  bool get computerPaired => computerId?.trim().isNotEmpty == true;
  String get displayLabel => computerPaired
      ? computerLabel?.trim().isNotEmpty == true
            ? computerLabel!.trim()
            : 'OMP 电脑'
      : label.trim().isNotEmpty
      ? label.trim()
      : deviceId;

  factory PairedDevice.fromJson(JsonMap json) {
    final computer = asJsonMap(json['computer']);
    final computerId = computer['computerId'] as String?;
    final validComputerId = computerId?.trim().isNotEmpty == true;
    final computerLabel = computer['label'] as String?;
    return PairedDevice(
      deviceId: json['deviceId'] as String? ?? '',
      kind: json['kind'] as String? ?? '',
      label: json['label'] as String? ?? '',
      createdAt: json['createdAt'] as int? ?? 0,
      computerId: validComputerId ? computerId : null,
      computerLabel: validComputerId && computerLabel?.trim().isNotEmpty == true
          ? computerLabel
          : null,
      computerEnabled: validComputerId && computer['enabled'] is bool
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

class _SelectedLaunchDirectory {
  const _SelectedLaunchDirectory({
    required this.computerId,
    required this.path,
    required this.models,
    required this.effortsByModel,
  });

  final String computerId;
  final String path;
  final List<String> models;
  final Map<String, List<String>> effortsByModel;
}

class RemoteAppState extends ChangeNotifier {
  RemoteAppState() : this._(null, startResidentService: true);

  @visibleForTesting
  RemoteAppState.testing({
    required HttpClient httpClient,
    bool startResidentService = false,
    ForegroundNotificationService? foregroundService,
  }) : this._(
         httpClient,
         startResidentService: startResidentService,
         foregroundService: foregroundService,
       );

  RemoteAppState._(
    this._httpClient, {
    required this._startResidentService,
    ForegroundNotificationService? foregroundService,
  }) : _storage = const FlutterSecureStorage() {
    notifications = NotificationCenter(
      storage: _storage,
      onOpen: openNotification,
    );
    foreground = foregroundService ?? ForegroundNotificationService();
    notifications.addListener(notifyListeners);
    foreground.addListener(notifyListeners);
    foreground.stateEvents.listen((event) {
      _applyNotificationState(event);
      notifyListeners();
    });
  }

  static const String _serverKey = 'remote.server';
  static const String _credentialKey = 'remote.credential';
  static const String _nameKey = 'remote.name';
  static const String _identityKey = 'remote.identity';
  static const String _deviceKey = 'remote.device';
  static const String _deviceLabelKey = 'remote.device_label';
  static const String _residentNotificationsKey =
      'notifications.resident_enabled';
  static const String _instanceOrderKeyPrefix = 'instances.order.';

  final FlutterSecureStorage _storage;
  final HttpClient? _httpClient;
  final bool _startResidentService;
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
  String? credential;
  String? error;
  String? info;
  bool connecting = false;
  bool authenticated = false;
  bool initialized = false;
  bool _instancesLoaded = false;
  bool launchersLoaded = false;
  bool residentNotificationsEnabled = true;
  int _identityNameRevision = 0;
  Future<void> _displayNameWrite = Future<void>.value();
  final Map<String, RemoteInstance> _instances = {};
  final Map<String, LauncherPresence> _launchers = {};
  final Map<String, int> _launcherRevisions = {};
  final Map<String, RemoteLaunchRequest> _launchRequests = {};
  final Map<String, _SelectedLaunchDirectory> _selectedLaunchDirectories = {};
  final Map<String, Future<List<String>>> _instanceOrderReads = {};
  final Map<String, Future<void>> _instanceOrderWrites = {};
  final Map<String, String> _pendingLaunchChecks = {};
  final Map<String, Completer<RemoteLaunchRequest?>> _launchCheckWaiters = {};
  final Map<String, Timer> _launchExpiryTimers = {};
  final Set<String> _notifiedLaunchRequests = {};
  late final NotificationOwnershipFilter _ownershipFilter =
      NotificationOwnershipFilter(
        ownerIdFor: (instanceId) =>
            _instancesLoaded ? _instances[instanceId]?.ownerId : null,
        identityId: () => identityId,
        canDeliver: notifications.shouldShow,
        deliver: (event) => unawaited(notifications.show(event)),
      );
  final List<PairedDevice> _devices = [];
  int _deviceRequestGeneration = 0;
  bool devicesLoading = false;
  Object? devicesError;
  final Map<String, Map<String, String>> _pendingControlRequests = {};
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
  List<LauncherPresence> get launchers => List.unmodifiable(
    _launchers.values.toList()..sort((a, b) => a.label.compareTo(b.label)),
  );
  int launcherRevisionFor(String computerId) =>
      _launcherRevisions[computerId] ?? 0;
  List<RemoteLaunchRequest> get launchRequests => List.unmodifiable(
    _launchRequests.values.toList().map((request) {
      final launcher = _launchers[request.computerId];
      LauncherProject? project;
      for (final candidate in launcher?.projects ?? const <LauncherProject>[]) {
        if (candidate.projectId == request.projectId) {
          project = candidate;
          break;
        }
      }
      return request.copyWith(
        ownerId: request.ownerId.isEmpty ? launcher?.ownerId : null,
        computerLabel: request.computerLabel ?? launcher?.label,
        projectLabel: request.projectLabel ?? project?.label,
        state: request.state == 'pending' && request.isExpired
            ? 'expired'
            : null,
      );
    }).toList()..sort((a, b) {
      final pending = (b.isPending ? 1 : 0).compareTo(a.isPending ? 1 : 0);
      return pending != 0 ? pending : b.requestId.compareTo(a.requestId);
    }),
  );
  List<PairedDevice> get devices => List.unmodifiable(_devices);
  Stream<RemoteNotification> get openEvents => _openEvents.stream;
  Stream<RemoteClient?> get connectionEvents => _connectionEvents.stream;
  RemoteClient? get client => _client;
  bool get instancesLoaded => _instancesLoaded;

  Future<List<String>> loadInstanceOrder(String computerId) =>
      _instanceOrderReads.putIfAbsent(computerId, () async {
        final encoded = await _storage.read(
          key: '$_instanceOrderKeyPrefix$computerId',
        );
        if (encoded == null || encoded.isEmpty) return const <String>[];
        try {
          final decoded = jsonDecode(encoded);
          if (decoded is! List) return const <String>[];
          return decoded
              .whereType<String>()
              .where((instanceId) => instanceId.isNotEmpty)
              .toSet()
              .toList(growable: false);
        } on FormatException {
          return const <String>[];
        }
      });

  Future<void> saveInstanceOrder(String computerId, List<String> instanceIds) {
    final order = instanceIds.toSet().toList(growable: false);
    _instanceOrderReads[computerId] = Future.value(order);
    final previous = _instanceOrderWrites[computerId] ?? Future<void>.value();
    final write = previous
        .catchError((Object _) {})
        .then(
          (_) => _storage.write(
            key: '$_instanceOrderKeyPrefix$computerId',
            value: jsonEncode(order),
          ),
        );
    _instanceOrderWrites[computerId] = write;
    return write;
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
    residentNotificationsEnabled =
        await _storage.read(key: _residentNotificationsKey) != 'false';
    await _storage.delete(key: 'push.endpoint');
    await _storage.delete(key: 'notifications.push_enabled');
    await notifications.initialize();
    _ownershipFilter.setOnlyOwnedSessions(notifications.ownSessionsOnly);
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
    String? name,
    required String deviceLabel,
    Future<String?> Function()? onNameRequired,
  }) async {
    await _connect(
      address: address,
      activate: true,
      code: code,
      name: name,
      deviceLabel: deviceLabel,
      onNameRequired: onNameRequired,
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
    Future<String?> Function()? onNameRequired,
  }) async {
    if (connecting) return;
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
          ? await _activate(
              nextClient,
              code!,
              name,
              deviceLabel!,
              onNameRequired,
            )
          : await nextClient.authenticate(savedCredential!);
      final response = device.response;
      error = null;
      server = endpoint.toString();
      credential = device.credential;
      final nextIdentityId = response['identityId'] as String? ?? '';
      if (nextIdentityId != identityId) _identityNameRevision++;
      identityId = nextIdentityId;
      final serverName = response['name'] as String?;
      if (serverName?.trim().isNotEmpty == true) {
        _identityNameRevision++;
        displayName = serverName!.trim();
      } else if (name?.trim().isNotEmpty == true) {
        displayName = name!.trim();
      }
      deviceId = response['deviceId'] as String? ?? '';
      deviceLabel = response['label'] as String? ?? deviceLabel;
      authenticated = true;
      _reconnectAttempt = 0;
      _connectionEvents.add(nextClient);
      await _storage.write(key: _serverKey, value: server);
      await _updateDisplayName(displayName);
      await _storage.write(key: _credentialKey, value: credential);
      await _storage.write(key: _identityKey, value: identityId);
      await _storage.write(key: _deviceKey, value: deviceId);
      await _storage.write(key: _deviceLabelKey, value: deviceLabel);
      info = '已安全连接';
      if (residentNotificationsEnabled) {
        await _startResidentNotifications(requestPermission: activate);
      }
      unawaited(refreshInstances());
      unawaited(refreshLaunchers());
      if (_pendingOpen case final event?) {
        openNotification(event);
      }
    } on _ActivationCancelled {
      await _disconnect(clearCredential: false);
      error = null;
      info = null;
    } catch (exception) {
      error = _friendlyError(exception);
      if (_startResidentService &&
          (activate || _isPermanentAuthenticationFailure(exception))) {
        await foreground.stop();
      }
      final keepSession =
          preserveSession && !_isPermanentAuthenticationFailure(exception);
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

  Future<AuthenticatedDevice> _activate(
    RemoteClient client,
    String code,
    String? name,
    String label,
    Future<String?> Function()? onNameRequired,
  ) async {
    try {
      return await client.activateAndAuthenticate(
        code: code.trim(),
        name: name?.trim(),
        label: label.trim(),
      );
    } on RemoteProtocolException catch (exception) {
      if (exception.code != 'name_required' || onNameRequired == null) {
        rethrow;
      }
      final requestedName = await onNameRequired();
      if (requestedName == null || requestedName.trim().isEmpty) {
        throw const _ActivationCancelled();
      }
      return client.activateAndAuthenticate(
        code: code.trim(),
        name: requestedName.trim(),
        label: label.trim(),
      );
    }
  }

  Future<void> refreshInstances() async {
    final current = _client;
    if (!authenticated || current == null || !current.isOpen) return;
    _instancesLoaded = false;
    try {
      await current.getInstances();
    } catch (exception) {
      if (identical(current, _client)) {
        error = _friendlyError(exception);
        notifyListeners();
      }
    }
  }

  Future<void> refreshLaunchers() async {
    final current = _client;
    if (!authenticated || current == null || !current.isOpen) return;
    try {
      final response = await current.getLaunchers();
      if (!identical(current, _client)) return;
      _replaceLaunchers(response['launchers']);
      launchersLoaded = true;
      _notifyPendingLaunchApprovals();
      notifyListeners();
    } catch (exception) {
      if (identical(current, _client)) {
        error ??= _friendlyError(exception);
        notifyListeners();
      }
    }
  }

  String requestLaunch({
    required String computerId,
    required String projectId,
    String? model,
    String? effort,
  }) {
    final current = _requireClient();
    final launcher = _launchers[computerId];
    if (launcher == null) {
      throw StateError('这台电脑的新建入口已离线，请刷新后重试。');
    }
    LauncherProject? project;
    for (final candidate in launcher.projects) {
      if (candidate.projectId == projectId) {
        project = candidate;
        break;
      }
    }
    if (project == null) {
      throw StateError('所选项目已不可用，请重新选择。');
    }
    if (model != null && !project.models.contains(model)) {
      throw StateError('所选模型已不可用，请重新选择。');
    }
    final allowedEfforts = model == null
        ? const <String>[]
        : project.effortsByModel[model] ?? const <String>[];
    if (effort != null && !allowedEfforts.contains(effort)) {
      throw StateError('所选 effort 已不可用，请重新选择。');
    }
    final requestId = current.requestLaunch(
      computerId: computerId,
      projectId: projectId,
      model: model,
      effort: effort,
    );
    _launchRequests[requestId] = RemoteLaunchRequest(
      requestId: requestId,
      computerId: computerId,
      projectId: projectId,
      ownerId: launcher.ownerId,
      computerLabel: launcher.label,
      projectLabel: project.label,
      model: model,
      effort: effort,
      state: 'sending',
      requesterIdentityId: identityId,
      requesterDeviceId: deviceId,
      requesterName: displayName,
    );
    notifyListeners();
    return requestId;
  }

  Future<LaunchDirectoryResult> requestLaunchDirectory({
    required String computerId,
    required String action,
    String? path,
    String? name,
    int? offset,
  }) async {
    final current = _requireClient();
    final launcher = _launchers[computerId];
    if (launcher == null ||
        launcher.ownerId != identityId ||
        launcher.directoryMode != 'owner') {
      throw StateError('只有这台电脑的所有者可以浏览目录。');
    }
    if (action == 'list' || action == 'mkdir') {
      _selectedLaunchDirectories.removeWhere(
        (_, selection) => selection.computerId == computerId,
      );
    }
    final launcherRevision = launcherRevisionFor(computerId);
    final result = await current.requestLaunchDirectory(
      computerId: computerId,
      action: action,
      path: path,
      name: name,
      offset: offset,
    );
    if (!identical(current, _client) ||
        launcherRevision != launcherRevisionFor(computerId)) {
      throw StateError('电脑连接或新建入口已变化，目录结果已失效；请重新浏览。');
    }
    if (action == 'select' && result.state == 'ok') {
      final directoryId = result.directoryId;
      final selectedPath = result.path;
      if (directoryId == null ||
          directoryId.isEmpty ||
          selectedPath == null ||
          !selectedPath.startsWith('/')) {
        throw const FormatException('电脑返回的目录授权无效。');
      }
      _selectedLaunchDirectories.removeWhere(
        (_, selection) => selection.computerId == computerId,
      );
      _selectedLaunchDirectories[directoryId] = _SelectedLaunchDirectory(
        computerId: computerId,
        path: selectedPath,
        models: result.models,
        effortsByModel: result.effortsByModel,
      );
    }
    return result;
  }

  String requestDirectoryLaunch({
    required String computerId,
    required String directoryId,
    required String path,
    String? model,
    String? effort,
  }) {
    final current = _requireClient();
    final launcher = _launchers[computerId];
    final selected = _selectedLaunchDirectories[directoryId];
    if (launcher == null ||
        launcher.ownerId != identityId ||
        launcher.directoryMode != 'owner' ||
        selected == null ||
        selected.computerId != computerId ||
        selected.path != path) {
      throw StateError('所选目录授权已失效，请重新选择。');
    }
    if (model != null && !selected.models.contains(model)) {
      throw StateError('所选模型已不可用，请重新选择。');
    }
    if (effort != null &&
        (model == null ||
            !(selected.effortsByModel[model] ?? const <String>[]).contains(
              effort,
            ))) {
      throw StateError('所选推理强度已不可用，请重新选择。');
    }

    final requestId = current.requestLaunch(
      computerId: computerId,
      directoryId: directoryId,
      model: model,
      effort: effort,
    );
    _launchRequests[requestId] = RemoteLaunchRequest(
      requestId: requestId,
      computerId: computerId,
      projectId: '',
      directoryId: directoryId,
      ownerId: launcher.ownerId,
      computerLabel: launcher.label,
      projectLabel: selected.path,
      model: model,
      effort: effort,
      state: 'sending',
      requesterIdentityId: identityId,
      requesterDeviceId: deviceId,
      requesterName: displayName,
    );
    notifyListeners();
    return requestId;
  }

  Future<RemoteLaunchRequest?> checkLaunchRequest(
    RemoteNotification event,
  ) async {
    final requestId = event.requestId;
    if (event.kind != 'launch_request' || requestId == null) return null;
    if (requestId.isEmpty) return null;
    final client = _requireClient();
    final checkId = client.checkLaunchRequest(requestId);
    final waiter = Completer<RemoteLaunchRequest?>();
    _pendingLaunchChecks[checkId] = requestId;
    _launchCheckWaiters[checkId] = waiter;
    _launchRequests.putIfAbsent(
      requestId,
      () => RemoteLaunchRequest(
        requestId: requestId,
        computerId: event.computerId ?? event.instanceId,
        projectId: event.projectId ?? '',
        ownerId: event.ownerId ?? '',
        state: 'checking',
        projectLabel: event.projectLabel,
        computerLabel: event.computerLabel,
        model: event.model,
        effort: event.effort,
        expiresAt: event.expiresAt,
        requesterIdentityId: event.requesterIdentityId,
        requesterDeviceId: event.requesterDeviceId,
        requesterName: event.requesterName,
      ),
    );
    _launchRequests[requestId] = _launchRequests[requestId]!.copyWith(
      state: 'checking',
    );
    notifyListeners();
    try {
      final result = await waiter.future.timeout(
        const Duration(seconds: 10),
        onTimeout: () => null,
      );
      if (result == null) {
        final current = _launchRequests[requestId];
        if (current?.state == 'checking') {
          _launchRequests[requestId] = current!.copyWith(
            state: current.isExpired ? 'expired' : 'rejected',
            message: current.isExpired ? '请求已过期' : '无法确认请求状态，请重新查看实例列表',
          );
        }
      }
      return result;
    } finally {
      _pendingLaunchChecks.remove(checkId);
      _launchCheckWaiters.remove(checkId);
      notifyListeners();
    }
  }

  void decideLaunch(String requestId, {required bool allow}) {
    final request = launchRequests
        .where((item) => item.requestId == requestId)
        .firstOrNull;
    if (request == null || !request.canDecide(identityId)) {
      throw StateError('该请求已失效或你不是这台电脑的所有者。');
    }
    _launchRequests[requestId] = request.copyWith(
      state: 'deciding',
      decision: allow ? 'allow' : 'deny',
    );
    notifyListeners();
    try {
      _requireClient().decideLaunch(
        requestId: requestId,
        decision: allow ? 'allow' : 'deny',
      );
    } catch (exception) {
      _launchRequests[requestId] = request.copyWith(
        state: 'rejected',
        message: _friendlyError(exception),
      );
      notifyListeners();
      rethrow;
    }
  }

  void _listenToClient(RemoteClient client) {
    _frameSubscription = client.frames.listen(
      (frame) {
        if (identical(_client, client)) _onFrame(frame);
      },
      onError: (_) => _connectionLost(client),
      onDone: () => _connectionLost(client),
    );
  }

  void _connectionLost(RemoteClient lost) {
    if (!identical(_client, lost)) return;
    _client = null;
    _instancesLoaded = false;
    launchersLoaded = false;
    _frameSubscription = null;
    _instances.clear();
    _launchers.clear();
    _selectedLaunchDirectories.clear();
    _failLaunchChecks();
    _cancelLocalLaunchRequests();
    _ownershipFilter.clear();
    _devices.clear();
    devicesLoading = false;
    devicesError = const RemoteProtocolException(
      'disconnected',
      '连接中断，设备列表暂不可用。',
    );
    _deviceRequestGeneration++;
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
      final canonicalName = response['name'];
      if (canonicalName is String && canonicalName.trim().isNotEmpty) {
        _identityNameRevision++;
        await _updateDisplayName(canonicalName.trim());
      }
      _client = nextClient;
      _listenToClient(nextClient);
      authenticated = true;
      connecting = false;
      _reconnecting = false;
      _reconnectAttempt = 0;
      error = null;
      info = '连接已恢复';
      _connectionEvents.add(nextClient);
      if (_pendingOpen case final event?) {
        openNotification(event);
      }
      if (residentNotificationsEnabled && !foreground.enabled) {
        await _startResidentNotifications();
      }
      unawaited(refreshInstances());
      unawaited(refreshLaunchers());
    } catch (exception) {
      if (identical(_client, nextClient)) {
        _client = null;
        _connectionEvents.add(null);
      }
      await nextClient?.close();
      error = _friendlyError(exception);
      if (_isPermanentAuthenticationFailure(exception)) {
        if (_startResidentService) await foreground.stop();
        await _disconnect(clearCredential: true);
      } else if (_isTransientConnectionError(exception)) {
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
    _client = null;
    _instancesLoaded = false;
    launchersLoaded = false;
    _launchers.clear();
    _selectedLaunchDirectories.clear();
    _failLaunchChecks();
    _cancelLocalLaunchRequests();
    _ownershipFilter.clear();
    await _frameSubscription?.cancel();
    _frameSubscription = null;
    if (oldClient != null) await oldClient.close();
    _connectionEvents.add(null);
    notifyListeners();
  }

  Future<void> resumeConnection() async {
    if (authenticated && credential != null && _client == null) {
      await _reconnect();
    }
    if (authenticated &&
        residentNotificationsEnabled &&
        _startResidentService) {
      await foreground.restoreRunningState();
      if (!foreground.enabled) unawaited(_startResidentNotifications());
    }
  }

  Future<List<PairedDevice>> getDevices() async {
    final current = _requireClient();
    final requestGeneration = ++_deviceRequestGeneration;
    devicesLoading = true;
    devicesError = null;
    notifyListeners();
    try {
      final response = await current.getDevices();
      final uniqueDevices = <String, PairedDevice>{};
      for (final item
          in (response['devices'] as List? ?? const []).whereType<Map>()) {
        final device = PairedDevice.fromJson(asJsonMap(item));
        if (device.deviceId.isNotEmpty) uniqueDevices[device.deviceId] = device;
      }
      final devices = uniqueDevices.values.toList();
      if (identical(current, _client) &&
          requestGeneration == _deviceRequestGeneration) {
        _devices
          ..clear()
          ..addAll(devices);
        devicesError = null;
        return List.unmodifiable(devices);
      }
      return this.devices;
    } catch (exception) {
      if (identical(current, _client) &&
          requestGeneration == _deviceRequestGeneration) {
        _devices.clear();
        devicesError = exception;
      }
      rethrow;
    } finally {
      if (requestGeneration == _deviceRequestGeneration) {
        devicesLoading = false;
        notifyListeners();
      }
    }
  }

  Future<void> revokeDevice(String deviceId) async {
    await _requireClient().revokeDevice(deviceId);
    _devices.removeWhere((device) => device.deviceId == deviceId);
    notifyListeners();
  }

  Future<PairedComputer> pairComputer(String code) async {
    final response = await _requireClient().confirmPairing(code.trim());
    final computer = PairedComputer.fromJson(response);
    if (computer.computerId.isEmpty) {
      throw const FormatException('配对结果缺少电脑标识。');
    }
    try {
      await getDevices();
    } catch (_) {
      // Pairing succeeded; a failed refresh should not report it as rejected.
    }
    return computer;
  }

  Future<void> refreshDevices() async {
    try {
      await getDevices();
    } catch (_) {
      // The settings page keeps an explicit retry affordance.
    }
  }

  Future<void> renameIdentity(String name) async {
    final requestedName = name.trim();
    if (requestedName.isEmpty) {
      throw const FormatException('用户名不能为空。');
    }
    final current = _requireClient();
    final revision = _identityNameRevision;
    try {
      final response = await current.renameIdentity(requestedName);
      final responseIdentity = response['identityId'];
      final canonicalName = response['name'];
      if (responseIdentity != identityId ||
          canonicalName is! String ||
          canonicalName.trim().isEmpty) {
        throw const RemoteProtocolException(
          'invalid_identity_name_response',
          '服务器返回的用户名或身份无效。',
        );
      }
      if (_identityNameRevision == revision) {
        _identityNameRevision++;
        await _updateDisplayName(canonicalName.trim());
        notifyListeners();
      }
    } catch (exception) {
      if (_identityNameRevision != revision && displayName == requestedName) {
        await _displayNameWrite;
        return;
      }
      rethrow;
    }
  }

  Future<void> _updateDisplayName(String name) {
    displayName = name;
    final revision = _identityNameRevision;
    final write = _displayNameWrite.then((_) async {
      if (revision != _identityNameRevision || displayName != name) return;
      await _storage.write(key: _nameKey, value: name);
    });
    _displayNameWrite = write.catchError((_) {
      // The server remains authoritative and will restore the name on auth.
    });
    return _displayNameWrite;
  }

  Future<void> setNotificationsEnabled(bool value) async {
    await notifications.setEnabled(value);
    _ownershipFilter.ownershipChanged();
    foreground.updateNotificationPreferences(
      notificationsEnabled: notifications.enabled,
      ownSessionsOnly: notifications.ownSessionsOnly,
      categories: notifications.categories,
    );
    notifyListeners();
  }

  Future<void> setNotificationCategory(String kind, bool value) async {
    await notifications.setCategory(kind, value);
    _ownershipFilter.ownershipChanged();
    foreground.updateNotificationPreferences(
      notificationsEnabled: notifications.enabled,
      ownSessionsOnly: notifications.ownSessionsOnly,
      categories: notifications.categories,
    );
  }

  Future<void> setOwnSessionNotificationsOnly(bool value) async {
    _ownershipFilter.setOnlyOwnedSessions(value);
    await notifications.setOwnSessionsOnly(value);
    foreground.updateNotificationPreferences(
      notificationsEnabled: notifications.enabled,
      ownSessionsOnly: value,
      categories: notifications.categories,
    );
    if (authenticated && value) unawaited(refreshInstances());
    _ownershipFilter.ownershipChanged();
  }

  Future<void> setResidentNotificationsEnabled(bool value) async {
    residentNotificationsEnabled = value;
    await _storage.write(
      key: _residentNotificationsKey,
      value: value.toString(),
    );
    if (value) {
      if (authenticated) {
        await _startResidentNotifications(requestPermission: true);
      }
    } else {
      if (_startResidentService) {
        await foreground.stop();
      }
    }
    notifyListeners();
  }

  Future<bool> _startResidentNotifications({bool requestPermission = false}) {
    if (!_startResidentService) return Future.value(false);
    if (!authenticated || credential == null || server.isEmpty) {
      error = '请先连接服务器';
      notifyListeners();
      return Future.value(false);
    }
    return foreground.start(
      endpoint: server,
      credential: credential!,
      notificationsEnabled: notifications.enabled,
      ownSessionsOnly: notifications.ownSessionsOnly,
      categories: notifications.categories,
      requestPermission: requestPermission,
    );
  }

  void openNotification(RemoteNotification event) {
    _pendingOpen = event;
    if (!authenticated) {
      return;
    }
    _openEvents.add(event);
  }

  void deferNotificationOpen(RemoteNotification event) {
    _pendingOpen = event;
  }

  RemoteNotification? takePendingOpen() {
    final event = _pendingOpen;
    _pendingOpen = null;
    return event;
  }

  void consumePendingOpen(RemoteNotification event) {
    if (identical(_pendingOpen, event)) _pendingOpen = null;
  }

  RemoteLaunchRequest? launchRequestFromNotification(RemoteNotification event) {
    final requestId = event.requestId;
    if (event.kind != 'launch_request' || requestId == null) return null;
    if (event.expiresAt != null &&
        event.expiresAt! <= DateTime.now().millisecondsSinceEpoch) {
      return null;
    }
    return _launchRequests.putIfAbsent(
      requestId,
      () => RemoteLaunchRequest(
        requestId: requestId,
        computerId: event.computerId ?? event.instanceId,
        projectId: event.projectId ?? '',
        ownerId:
            event.ownerId ??
            _launchers[event.computerId ?? event.instanceId]?.ownerId ??
            '',
        state: 'pending',
        computerLabel:
            event.computerLabel ??
            _launchers[event.computerId ?? event.instanceId]?.label,
        projectLabel: event.projectLabel,
        model: event.model,
        effort: event.effort,
        expiresAt: event.expiresAt,
        requesterIdentityId: event.requesterIdentityId,
        requesterDeviceId: event.requesterDeviceId,
        requesterName: event.requesterName,
      ),
    );
  }

  void _applyNotificationState(RemoteNotification event) {
    if (event.kind == 'control_decision' && event.requestId != null) {
      final sessions = _pendingControlRequests[event.instanceId];
      sessions?.removeWhere((_, requestId) => requestId == event.requestId);
      if (sessions?.isEmpty == true) {
        _pendingControlRequests.remove(event.instanceId);
      }
    }
    if (event.kind == 'launch_request') {
      if (event.requestId != null) {
        _notifiedLaunchRequests.add(event.requestId!);
      }
      launchRequestFromNotification(event);
    }
  }

  void _onFrame(JsonMap frame) {
    switch (frame['type']) {
      case 'instances':
        final online = <String, RemoteInstance>{};
        for (final item
            in (frame['instances'] as List? ?? const []).whereType<Map>()) {
          final instance = RemoteInstance.fromJson(asJsonMap(item));
          if (instance.online && instance.instanceId.isNotEmpty) {
            online[instance.instanceId] = instance;
          }
        }
        _instances
          ..clear()
          ..addAll(online);
        _instancesLoaded = true;
        _acknowledgeStartedLaunches();
        _ownershipFilter.ownershipChanged();
      case 'launchers':
        _replaceLaunchers(frame['launchers']);
        launchersLoaded = true;
        _notifyPendingLaunchApprovals();
      case 'launcher_presence':
        final computerId = frame['computerId'];
        if (frame['state'] == 'online' && frame['launcher'] is Map) {
          final launcher = LauncherPresence.fromJson(
            asJsonMap(frame['launcher']),
          );
          if (launcher.computerId.isNotEmpty) {
            _launchers[launcher.computerId] = launcher;
            _markLauncherChanged(launcher.computerId);
          }
        } else if (computerId is String) {
          _launchers.remove(computerId);
          _markLauncherChanged(computerId);
        }
        _notifyPendingLaunchApprovals();
      case 'launch_pending':
      case 'launch_notify':
        _applyLaunchPending(frame);
      case 'launch_result':
        _applyLaunchResult(frame);
      case 'instance':
        final instance = RemoteInstance.fromJson(asJsonMap(frame['instance']));
        if (instance.online && instance.instanceId.isNotEmpty) {
          _instances[instance.instanceId] = instance;
          _acknowledgeStartedLaunches();
        } else {
          _instances.remove(instance.instanceId);
        }
        _ownershipFilter.ownershipChanged();
      case 'instance_remove':
        final instanceId = frame['instanceId'];
        if (instanceId is String) {
          _instances.remove(instanceId);
          _ownershipFilter.ownershipChanged();
        }
      case 'notification':
        // The relay delivers each device event to only one of its WSS sockets.
        final notification = RemoteNotification.tryParse(jsonEncode(frame));
        if (notification != null) {
          _applyNotificationState(notification);
          _showNotification(notification);
        }
      case 'device_revoked':
        if (frame['deviceId'] == deviceId) {
          error = '此设备已被撤销，请重新激活';
          unawaited(signOut());
        }
      case 'identity_updated':
        final updatedIdentity = frame['identityId'];
        final updatedName = frame['name'];
        if (updatedIdentity == identityId &&
            updatedName is String &&
            updatedName.trim().isNotEmpty) {
          _identityNameRevision++;
          unawaited(_updateDisplayName(updatedName.trim()));
        }
      case 'error':
        final requestId = frame['id'] is String ? frame['id']! as String : null;
        if (requestId != null) {
          final checkedRequestId = _pendingLaunchChecks.remove(requestId);
          if (checkedRequestId != null) {
            final pending = _launchRequests[checkedRequestId];
            if (pending != null) {
              _launchRequests[checkedRequestId] = pending.copyWith(
                state: _isExpiredLaunchError(frame['code'])
                    ? 'expired'
                    : 'rejected',
                message: '${frame['message'] ?? '请求已失效'}',
              );
            }
            _clearLaunchExpiry(checkedRequestId);
            _launchCheckWaiters.remove(requestId)?.complete(null);
          } else {
            final pendingLaunch = _launchRequests[requestId];
            if (pendingLaunch != null) {
              _launchRequests[requestId] = pendingLaunch.copyWith(
                state: _isExpiredLaunchError(frame['code'])
                    ? 'expired'
                    : 'rejected',
                message: '${frame['message'] ?? '请求已失效'}',
              );
              _clearLaunchExpiry(requestId);
            }
          }
        } else {
          error = '${frame['message'] ?? '连接错误'}';
        }
    }
    notifyListeners();
  }

  void _handleUri(Uri uri) {
    final notification = notificationFromDeepLink(uri);
    if (notification != null) openNotification(notification);
  }

  void _showNotification(RemoteNotification event) {
    if (event.kind == 'launch_request') {
      unawaited(notifications.show(event));
      return;
    }
    _ownershipFilter.handle(event);
  }

  void _replaceLaunchers(Object? value) {
    final changedComputers = _launchers.keys.toSet();
    _launchers.clear();
    if (value is List) {
      for (final item in value.whereType<Map>()) {
        final launcher = LauncherPresence.fromJson(asJsonMap(item));
        if (launcher.computerId.isNotEmpty) {
          _launchers[launcher.computerId] = launcher;
          changedComputers.add(launcher.computerId);
        }
      }
    }
    _selectedLaunchDirectories.clear();
    for (final computerId in changedComputers) {
      _markLauncherChanged(computerId);
    }
  }

  void _markLauncherChanged(String computerId) {
    if (computerId.isEmpty) return;
    _launcherRevisions[computerId] = launcherRevisionFor(computerId) + 1;
    _selectedLaunchDirectories.removeWhere(
      (_, selection) => selection.computerId == computerId,
    );
  }

  void _notifyPendingLaunchApprovals({String? requestId}) {
    for (final request in launchRequests) {
      if (requestId != null && request.requestId != requestId) continue;
      if (request.directoryId != null) continue;
      if (!request.canDecide(identityId) ||
          !_notifiedLaunchRequests.add(request.requestId)) {
        continue;
      }
      _showNotification(
        RemoteNotification(
          kind: 'launch_request',
          instanceId: request.computerId,
          sessionId: '',
          requestId: request.requestId,
          at: DateTime.now().millisecondsSinceEpoch,
          computerId: request.computerId,
          computerLabel: request.computerLabel,
          projectId: request.projectId,
          projectLabel: request.projectLabel,
          model: request.model,
          effort: request.effort,
          expiresAt: request.expiresAt,
          ownerId: request.ownerId,
          requesterIdentityId: request.requesterIdentityId,
          requesterDeviceId: request.requesterDeviceId,
          requesterName: request.requesterName,
        ),
      );
    }
  }

  void _applyLaunchPending(JsonMap frame) {
    final requestId = frame['requestId'];
    final computerId = frame['computerId'];
    final projectId = frame['projectId'];
    final directoryId = frame['directoryId'];
    final hasProjectId = projectId is String && projectId.isNotEmpty;
    final hasDirectoryId = directoryId is String && directoryId.isNotEmpty;
    if (requestId is! String ||
        requestId.isEmpty ||
        computerId is! String ||
        hasProjectId == hasDirectoryId) {
      return;
    }
    final requester = asJsonMap(frame['requester']);
    final launcher = _launchers[computerId];
    final previous = _launchRequests[requestId];
    final isCheckResponse = _pendingLaunchChecks.values.contains(requestId);
    LauncherProject? project;
    if (hasProjectId) {
      for (final candidate in launcher?.projects ?? const <LauncherProject>[]) {
        if (candidate.projectId == projectId) {
          project = candidate;
          break;
        }
      }
    }
    final request = RemoteLaunchRequest(
      requestId: requestId,
      computerId: computerId,
      projectId: hasProjectId ? projectId : '',
      directoryId: hasDirectoryId ? directoryId : null,
      ownerId:
          launcher?.ownerId ??
          (isCheckResponse ? identityId : previous?.ownerId ?? ''),
      computerLabel: launcher?.label ?? previous?.computerLabel,
      projectLabel: project?.label ?? previous?.projectLabel,
      model: frame['model'] as String?,
      effort: frame['effort'] as String?,
      expiresAt: frame['expiresAt'] is num
          ? (frame['expiresAt']! as num).toInt()
          : null,
      state:
          (frame['expiresAt'] is num &&
              (frame['expiresAt']! as num).toInt() <=
                  DateTime.now().millisecondsSinceEpoch)
          ? 'expired'
          : 'pending',
      requesterIdentityId:
          requester['identityId'] as String? ??
          frame['requesterIdentityId'] as String? ??
          previous?.requesterIdentityId,
      requesterDeviceId:
          requester['deviceId'] as String? ??
          frame['requesterDeviceId'] as String? ??
          previous?.requesterDeviceId,
      requesterName:
          requester['name'] as String? ??
          frame['requesterName'] as String? ??
          previous?.requesterName,
    );
    _launchRequests[requestId] = request;
    if (request.state == 'pending') _scheduleLaunchExpiry(request);
    if (!request.isPending) _clearLaunchExpiry(requestId);
    _completeLaunchCheck(
      requestId,
      request.canDecide(identityId) ? request : null,
    );
    if (isCheckResponse) {
      _notifiedLaunchRequests.add(requestId);
    } else {
      _notifyPendingLaunchApprovals(requestId: requestId);
    }
  }

  void _applyLaunchResult(JsonMap frame) {
    final requestId = frame['requestId'];
    final state = frame['state'];
    if (requestId is! String || state is! String) return;
    final previous = _launchRequests[requestId];
    if (previous != null) {
      if (previous.directoryId != null &&
          frame['directoryId'] != previous.directoryId) {
        return;
      }
      final instanceId = frame['instanceId'] as String?;
      final sessionId = frame['sessionId'] as String?;
      final registered = instanceId == null ? null : _instances[instanceId];
      final matchingInstance =
          registered != null &&
          registered.computerId == previous.computerId &&
          registered.ownerId == previous.ownerId &&
          registered.status.sessionId == sessionId;
      final resolvedState = state == 'started'
          ? matchingInstance
                ? 'started'
                : instanceId == null || sessionId == null
                ? 'rejected'
                : 'starting'
          : state;
      _launchRequests[requestId] = previous.copyWith(
        state: resolvedState,
        sessionId: sessionId,
        instanceId: instanceId,
        message: state == 'started' && !matchingInstance
            ? instanceId == null || sessionId == null
                  ? '电脑没有返回可进入的实例 ID'
                  : '等待已注册的会话实例上线'
            : frame['message'] as String?,
      );
    }
    _clearLaunchExpiry(requestId);
    _completeLaunchCheck(requestId, null);
    if (state == 'started') unawaited(refreshInstances());
  }

  void _completeLaunchCheck(String requestId, RemoteLaunchRequest? result) {
    final checkIds = _pendingLaunchChecks.entries
        .where((entry) => entry.value == requestId)
        .map((entry) => entry.key)
        .toList(growable: false);
    for (final checkId in checkIds) {
      _pendingLaunchChecks.remove(checkId);
      _launchCheckWaiters.remove(checkId)?.complete(result);
    }
  }

  void _acknowledgeStartedLaunches() {
    for (final entry in _launchRequests.entries.toList()) {
      final request = entry.value;
      if (request.state != 'starting' || request.instanceId == null) continue;
      final instance = _instances[request.instanceId];
      if (instance == null ||
          instance.computerId != request.computerId ||
          instance.ownerId != request.ownerId ||
          instance.status.sessionId != request.sessionId) {
        continue;
      }
      _launchRequests[entry.key] = request.copyWith(
        state: 'started',
        clearMessage: true,
      );
    }
  }

  void _failLaunchChecks() {
    for (final waiter in _launchCheckWaiters.values) {
      if (!waiter.isCompleted) waiter.complete(null);
    }
    _launchCheckWaiters.clear();
    _pendingLaunchChecks.clear();
  }

  bool _isExpiredLaunchError(Object? code) {
    final value = '$code'.toLowerCase();
    return value.contains('expired') ||
        value.contains('not_found') ||
        value.contains('not_pending') ||
        value.contains('unknown_request');
  }

  void _scheduleLaunchExpiry(RemoteLaunchRequest request) {
    final expiresAt = request.expiresAt;
    if (expiresAt == null) return;
    _clearLaunchExpiry(request.requestId);
    final delay = expiresAt - DateTime.now().millisecondsSinceEpoch;
    if (delay <= 0) {
      _expireLaunchRequest(request.requestId);
      return;
    }
    _launchExpiryTimers[request.requestId] = Timer(
      Duration(milliseconds: delay),
      () => _expireLaunchRequest(request.requestId),
    );
  }

  void _expireLaunchRequest(String requestId) {
    _launchExpiryTimers.remove(requestId);
    final request = _launchRequests[requestId];
    if (request == null ||
        !{'pending', 'checking', 'deciding'}.contains(request.state)) {
      return;
    }
    _launchRequests[requestId] = request.copyWith(
      state: 'expired',
      message: '请求已过期',
    );
    notifyListeners();
  }

  void _clearLaunchExpiry(String requestId) {
    _launchExpiryTimers.remove(requestId)?.cancel();
  }

  void _cancelLocalLaunchRequests() {
    for (final entry in _launchRequests.entries.toList()) {
      if (!{'pending', 'checking', 'deciding'}.contains(entry.value.state)) {
        continue;
      }
      _launchRequests[entry.key] = entry.value.copyWith(
        state: 'cancelled',
        message: '连接已断开，请重新发起请求',
      );
    }
    for (final timer in _launchExpiryTimers.values) {
      timer.cancel();
    }
    _launchExpiryTimers.clear();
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
    await foreground.stop();
    await _disconnect(clearCredential: true);
    credential = null;
    authenticated = false;
    deviceId = '';
    deviceLabel = '';
    identityId = '';
    displayName = '';
    _identityNameRevision++;
    await _displayNameWrite;
    await _storage.delete(key: _deviceKey);
    await _storage.delete(key: _identityKey);
    await _storage.delete(key: _deviceLabelKey);
    await _storage.delete(key: _nameKey);
    _pendingControlRequests.clear();
    _selectedLaunchDirectories.clear();
    notifyListeners();
  }

  Future<void> _disconnect({required bool clearCredential}) async {
    _reconnectTimer?.cancel();
    authenticated = false;
    _instancesLoaded = false;
    await _frameSubscription?.cancel();
    _frameSubscription = null;
    final oldClient = _client;
    _client = null;
    _selectedLaunchDirectories.clear();
    if (oldClient != null && !_connectionEvents.isClosed) {
      _connectionEvents.add(null);
    }
    if (oldClient != null) await oldClient.close();
    _instances.clear();
    _failLaunchChecks();
    _cancelLocalLaunchRequests();
    _ownershipFilter.clear();
    _devices.clear();
    _deviceRequestGeneration++;
    devicesLoading = false;
    devicesError = null;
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

  static bool _isPermanentAuthenticationFailure(Object exception) =>
      exception is RemoteProtocolException &&
      const {
        'invalid_credential',
        'device_revoked',
        'identity_changed',
      }.contains(exception.code);

  static bool _isTransientConnectionError(Object exception) =>
      exception is SocketException ||
      exception is TimeoutException ||
      (exception is RemoteProtocolException &&
          const {'disconnected', 'server_busy'}.contains(exception.code));

  @override
  void dispose() {
    unawaited(_linkSubscription?.cancel());
    notifications.removeListener(notifyListeners);
    foreground.removeListener(notifyListeners);
    notifications.dispose();
    foreground.dispose();
    _failLaunchChecks();
    _cancelLocalLaunchRequests();
    unawaited(_disconnect(clearCredential: false));
    unawaited(_openEvents.close());
    unawaited(_connectionEvents.close());
    super.dispose();
  }
}
