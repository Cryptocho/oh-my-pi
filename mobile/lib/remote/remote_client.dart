import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:uuid/uuid.dart';

import 'models.dart';
import 'reports.dart';

export 'reports.dart';

class RemoteProtocolException implements Exception {
  const RemoteProtocolException(this.code, this.message);

  final String code;
  final String message;

  @override
  String toString() => 'RemoteProtocolException($code): $message';
}

class AuthenticatedDevice {
  const AuthenticatedDevice({required this.credential, required this.response});

  final String credential;
  final JsonMap response;
}

/// A single authenticated WSS connection. It never retries mutations.
///
/// [httpClient] is intended for controlled integration tests (for example, a
/// client trusting a loopback test CA). Production callers should omit it so
/// Dart's normal certificate and hostname verification remain enabled.
class RemoteClient {
  RemoteClient._(this._socket, {this.httpClient}) {
    // RFC WebSocket keepalive detects half-open paths without app polling.
    _socket.pingInterval = const Duration(seconds: 20);
    _socketSubscription = _socket.listen(
      _onData,
      onError: _onError,
      onDone: _onDone,
      cancelOnError: true,
    );
  }

  static const int maxFrameBytes = 4 * 1024 * 1024;
  static const int imageChunkBytes = 128 * 1024;
  static const Duration _requestTimeout = Duration(seconds: 20);
  static const Uuid _uuid = Uuid();

  final WebSocket _socket;
  final HttpClient? httpClient;
  final StreamController<JsonMap> _frames = StreamController<JsonMap>.broadcast(
    sync: true,
  );
  final Map<String, Completer<JsonMap>> _pending = {};
  final Map<String, Completer<JsonMap>> _pendingRoutes = {};
  final Map<String, Completer<JsonMap>> _pendingLaunchDirectories = {};
  late final StreamSubscription<Object?> _socketSubscription;
  bool _closed = false;

  Stream<JsonMap> get frames => _frames.stream;
  bool get isOpen => !_closed && _socket.readyState == WebSocket.open;

  static Future<RemoteClient> connect(
    Uri endpoint, {
    HttpClient? httpClient,
  }) async {
    _validateEndpoint(endpoint);
    final socket = await WebSocket.connect(
      endpoint.toString(),
      customClient: httpClient,
    );
    return RemoteClient._(socket, httpClient: httpClient);
  }

  static void _validateEndpoint(Uri endpoint) {
    if (endpoint.scheme != 'wss' ||
        endpoint.host.isEmpty ||
        endpoint.userInfo.isNotEmpty ||
        endpoint.query.isNotEmpty ||
        endpoint.fragment.isNotEmpty ||
        (endpoint.path.isNotEmpty && endpoint.path != '/v1')) {
      throw const FormatException('服务器地址必须是 wss://IP/v1。');
    }
    final isLocalHost = endpoint.host == 'localhost';
    final address = InternetAddress.tryParse(endpoint.host);
    if (address == null && !isLocalHost) {
      throw const FormatException('服务器地址必须使用 IP，不能使用域名。');
    }
    final isLoopback = isLocalHost || (address?.isLoopback ?? false);
    final effectivePort = endpoint.hasPort ? endpoint.port : 443;
    if (effectivePort != 443 && !isLoopback) {
      throw const FormatException('公网连接必须使用 TCP 443。');
    }
    if (endpoint.path != '/v1') {
      throw const FormatException('WSS 接口路径必须是 /v1。');
    }
  }

  static Uri endpointFromInput(String input) {
    final trimmed = input.trim();
    final uri = Uri.tryParse(
      trimmed.contains('://') ? trimmed : 'wss://$trimmed',
    );
    if (uri == null) throw const FormatException('服务器地址无效。');
    final endpoint = uri.path.isEmpty ? uri.replace(path: '/v1') : uri;
    _validateEndpoint(endpoint);
    return endpoint;
  }

  Future<AuthenticatedDevice> activateAndAuthenticate({
    required String code,
    String? name,
    required String label,
  }) async {
    final activation = await _requestTopLevel('activate', 'activated', {
      'code': code,
      'name': ?name,
      'kind': 'phone',
      'label': label,
    });
    final credential = activation['credential'];
    if (credential is! String || credential.isEmpty) {
      throw const FormatException('服务器没有返回有效设备凭证。');
    }
    final response = await _requestTopLevel('auth', 'authenticated', {
      'credential': credential,
    });
    return AuthenticatedDevice(credential: credential, response: response);
  }

  Future<AuthenticatedDevice> authenticate(String credential) async {
    final response = await _requestTopLevel('auth', 'authenticated', {
      'credential': credential,
    });
    return AuthenticatedDevice(credential: credential, response: response);
  }

  Future<JsonMap> getInstances() =>
      _requestTopLevel('instances_get', 'instances', const {});

  Future<JsonMap> getLaunchers() =>
      _requestTopLevel('launchers_get', 'launchers', const {});

  Future<JsonMap> getDevices() =>
      _requestTopLevel('devices_get', 'devices', const {});

  Future<JsonMap> renameIdentity(String name) =>
      _requestTopLevel('identity_rename', 'identity_renamed', {'name': name});

  Future<JsonMap> confirmPairing(String code) =>
      _requestTopLevel('pair_confirm', 'paired', {'code': code});

  Future<void> revokeDevice(String deviceId) async {
    await _requestTopLevel('device_revoke', 'ok', {'deviceId': deviceId});
  }

  String requestLaunch({
    required String computerId,
    String? projectId,
    String? directoryId,
    String? model,
    String? effort,
  }) {
    _ensureOpen();
    if (computerId.isEmpty ||
        ((projectId == null) == (directoryId == null)) ||
        (projectId?.isEmpty ?? false) ||
        (directoryId?.isEmpty ?? false)) {
      throw const FormatException('新建实例必须指定且只指定一个项目或目录。');
    }
    final id = _uuid.v4();
    _write({
      'v': 1,
      'type': 'launch_request',
      'id': id,
      'computerId': computerId,
      'projectId': ?projectId,
      'directoryId': ?directoryId,
      'model': ?model,
      'effort': ?effort,
    });
    return id;
  }

  Future<LaunchDirectoryResult> requestLaunchDirectory({
    required String computerId,
    required String action,
    String? path,
    String? name,
    int? offset,
  }) async {
    _ensureOpen();
    if (computerId.isEmpty ||
        !const {'list', 'mkdir', 'select'}.contains(action)) {
      throw const FormatException('目录操作无效。');
    }
    if (action == 'list' && path == null) {
      if (name != null) throw const FormatException('目录列表请求不接受文件夹名。');
    } else {
      if (path == null || !path.startsWith('/')) {
        throw const FormatException('目录路径必须是绝对路径。');
      }
      if (action == 'mkdir') {
        if (name == null ||
            name.isEmpty ||
            name == '.' ||
            name == '..' ||
            name.contains('/')) {
          throw const FormatException('新文件夹名称无效。');
        }
      } else if (name != null) {
        throw const FormatException('此目录操作不接受文件夹名。');
      }
    }
    if (offset != null &&
        (action != 'list' || offset < 0 || offset > 9007199254740991)) {
      throw const FormatException('目录分页位置无效。');
    }

    final id = _uuid.v4();
    final completer = Completer<JsonMap>();
    _pendingLaunchDirectories[id] = completer;
    try {
      _write({
        'v': 1,
        'type': 'launch_directory_request',
        'id': id,
        'computerId': computerId,
        'action': action,
        'path': ?path,
        'name': ?name,
        'offset': ?offset,
      });
      final response = await completer.future.timeout(
        _requestTimeout,
        onTimeout: () =>
            throw TimeoutException('电脑未响应目录 $action；可重试此操作。', _requestTimeout),
      );
      if (response['type'] == 'error') {
        throw RemoteProtocolException(
          '${response['code'] ?? 'unknown'}',
          '${response['message'] ?? '目录请求失败'}',
        );
      }
      if (response['type'] != 'launch_directory_result' ||
          response['requestId'] != id ||
          response['computerId'] != computerId ||
          response['action'] != action ||
          !const {'ok', 'rejected', 'expired'}.contains(response['state'])) {
        throw const RemoteProtocolException(
          'invalid_launch_directory_result',
          '电脑返回的目录结果与请求不匹配。',
        );
      }

      final result = LaunchDirectoryResult.fromJson(response);
      if (result.state == 'ok') {
        if (action == 'list' || action == 'mkdir' || action == 'select') {
          if (result.path == null || !result.path!.startsWith('/')) {
            throw const RemoteProtocolException(
              'invalid_launch_directory_path',
              '电脑返回的目录路径无效。',
            );
          }
        }
        if (action == 'select' &&
            (result.directoryId == null || result.directoryId!.isEmpty)) {
          throw const RemoteProtocolException(
            'invalid_launch_directory_id',
            '电脑没有返回有效的目录授权。',
          );
        }
        final rawOffset = response['offset'];
        if (action == 'list' &&
            (rawOffset is! num ||
                !rawOffset.isFinite ||
                rawOffset != rawOffset.toInt() ||
                result.offset == null ||
                result.offset! < 0 ||
                result.offset! > 9007199254740991 ||
                rawOffset.toInt() != (offset ?? 0) ||
                result.hasMore == null)) {
          throw const RemoteProtocolException(
            'invalid_launch_directory_page',
            '电脑返回的目录分页信息无效。',
          );
        }
      }
      return result;
    } finally {
      _pendingLaunchDirectories.remove(id);
    }
  }

  String checkLaunchRequest(String requestId) {
    _ensureOpen();
    final id = _uuid.v4();
    _write({'v': 1, 'type': 'launch_check', 'id': id, 'requestId': requestId});
    return id;
  }

  String decideLaunch({required String requestId, required String decision}) {
    _ensureOpen();
    if (decision != 'allow' && decision != 'deny') {
      throw const FormatException('新建会话决定无效。');
    }
    _write({
      'v': 1,
      'type': 'launch_decide',
      'id': requestId,
      'requestId': requestId,
      'decision': decision,
    });
    return requestId;
  }

  Future<RemoteUsageReport> fetchUsage(
    String computerId,
    String instanceId, {
    bool refresh = false,
  }) async {
    final response = await _requestReport(
      computerId: computerId,
      instanceId: instanceId,
      report: 'usage',
      refresh: refresh,
    );
    return RemoteUsageReport.fromJson(asJsonMap(response['data']));
  }

  Future<RemoteDashboardReport> fetchDashboard(
    String computerId,
    String instanceId, {
    RemoteDashboardRange range = RemoteDashboardRange.day,
  }) async {
    final response = await _requestReport(
      computerId: computerId,
      instanceId: instanceId,
      report: 'dashboard',
      range: range,
    );
    return RemoteDashboardReport.fromJson(asJsonMap(response['data']));
  }

  Future<RemoteTokenThroughput> fetchTokenThroughput(
    String computerId,
    String instanceId,
  ) async {
    final response = await _requestReport(
      computerId: computerId,
      instanceId: instanceId,
      report: 'throughput',
    );
    return RemoteTokenThroughput.fromJson(asJsonMap(response['data']));
  }

  Future<List<RemoteQuotaResetOption>> listQuotaResetOptions(
    String computerId,
    String instanceId,
  ) async {
    final response = await _requestQuotaReset(
      computerId: computerId,
      instanceId: instanceId,
      action: 'list',
    );
    final options = response['options'];
    if (options is! List) {
      throw const RemoteProtocolException(
        'invalid_quota_reset_response',
        '电脑返回的重置额度列表无效。',
      );
    }
    return options
        .whereType<Map>()
        .map((option) => RemoteQuotaResetOption.fromJson(asJsonMap(option)))
        .toList(growable: false);
  }

  Future<RemoteQuotaResetResult> redeemQuotaReset(
    String computerId,
    String instanceId,
    String selectionId,
  ) async {
    final response = await _requestQuotaReset(
      computerId: computerId,
      instanceId: instanceId,
      action: 'redeem',
      selectionId: selectionId,
    );
    if (response['ok'] is! bool || response['code'] is! String) {
      throw const RemoteProtocolException(
        'invalid_quota_reset_response',
        '电脑返回的重置结果无效。',
      );
    }
    return RemoteQuotaResetResult(
      ok: response['ok']! as bool,
      code: response['code']! as String,
    );
  }

  Future<JsonMap> _requestQuotaReset({
    required String computerId,
    required String instanceId,
    required String action,
    String? selectionId,
  }) async {
    _ensureOpen();
    if (computerId.isEmpty || instanceId.isEmpty) {
      throw const FormatException('重置额度请求必须指定电脑和在线实例。');
    }
    if (action != 'list' &&
        (action != 'redeem' || selectionId?.isEmpty != false)) {
      throw const FormatException('重置额度请求无效。');
    }
    final id = _uuid.v4();
    final completer = Completer<JsonMap>();
    _pendingRoutes[id] = completer;
    try {
      await sendRoute(instanceId, {
        'type': 'quota_reset',
        'id': id,
        'computerId': computerId,
        'instanceId': instanceId,
        'action': action,
        if (action == 'redeem') 'selectionId': selectionId,
      });
    } catch (_) {
      _pendingRoutes.remove(id);
      rethrow;
    }
    final response = await _withResponseTimeout(
      completer.future,
      'quota reset $action',
    ).whenComplete(() => _pendingRoutes.remove(id));
    if (response['type'] == 'error') {
      throw RemoteProtocolException(
        '${response['code'] ?? 'unknown'}',
        '${response['message'] ?? '重置额度请求失败'}',
      );
    }
    if (response['type'] != 'quota_reset' ||
        response['id'] != id ||
        response['instanceId'] != instanceId ||
        response['action'] != action) {
      throw const RemoteProtocolException(
        'invalid_quota_reset_response',
        '电脑返回的重置结果来源或格式无效。',
      );
    }
    return response;
  }

  Future<JsonMap> _requestReport({
    required String computerId,
    required String instanceId,
    required String report,
    RemoteDashboardRange? range,
    bool refresh = false,
  }) async {
    _ensureOpen();
    if (computerId.isEmpty || instanceId.isEmpty) {
      throw const FormatException('报表请求必须指定电脑和在线实例。');
    }
    final id = _uuid.v4();
    final completer = Completer<JsonMap>();
    _pendingRoutes[id] = completer;
    try {
      await sendRoute(instanceId, {
        'type': 'report',
        'id': id,
        'computerId': computerId,
        'instanceId': instanceId,
        'report': report,
        if (range != null) 'range': range.value,
        if (report == 'usage' && refresh) 'refresh': true,
      });
    } catch (_) {
      _pendingRoutes.remove(id);
      rethrow;
    }
    final response = await _withResponseTimeout(
      completer.future,
      '$report report',
    ).whenComplete(() => _pendingRoutes.remove(id));
    if (response['type'] == 'error') {
      throw RemoteProtocolException(
        '${response['code'] ?? 'unknown'}',
        '${response['message'] ?? '报表请求失败'}',
      );
    }
    if (response['type'] != 'report' ||
        response['id'] != id ||
        response['report'] != report ||
        response['instanceId'] != instanceId ||
        response['data'] is! Map) {
      throw const RemoteProtocolException(
        'invalid_report_response',
        '电脑返回的报表来源或格式无效。',
      );
    }
    return response;
  }

  Future<void> sendRoute(String instanceId, JsonMap payload) async {
    _ensureOpen();
    _write({
      'v': 1,
      'type': 'send',
      'instanceId': instanceId,
      'payload': payload,
    });
  }

  Future<String> sendRequest(
    String instanceId,
    String type,
    String sessionId, {
    JsonMap fields = const {},
    String? id,
  }) async {
    final requestId = id ?? _uuid.v4();
    await sendRoute(instanceId, {
      'type': type,
      'id': requestId,
      'sessionId': sessionId,
      ...fields,
    });
    return requestId;
  }

  Future<JsonMap> requestRoute(
    String instanceId,
    String type,
    String sessionId, {
    JsonMap fields = const {},
  }) async {
    _ensureOpen();
    final id = _uuid.v4();
    final completer = Completer<JsonMap>();
    _pendingRoutes[id] = completer;
    try {
      await sendRoute(instanceId, {
        'type': type,
        'id': id,
        'sessionId': sessionId,
        ...fields,
      });
    } catch (_) {
      _pendingRoutes.remove(id);
      rethrow;
    }
    return _withResponseTimeout(
      completer.future,
      '$type route request',
    ).whenComplete(() => _pendingRoutes.remove(id));
  }

  Future<String> subscribe(
    String instanceId,
    String sessionId, {
    int? afterSeq,
    List<String> recoverActionIds = const [],
    String? id,
  }) => sendRequest(
    instanceId,
    'subscribe',
    sessionId,
    fields: {
      'afterSeq': ?afterSeq,
      if (recoverActionIds.isNotEmpty) 'recoverActionIds': recoverActionIds,
    },
    id: id,
  );

  Future<void> unsubscribe(String instanceId) =>
      sendRoute(instanceId, const {'type': 'unsubscribe'});

  Future<String> sendAction(
    String instanceId,
    String sessionId,
    JsonMap action, {
    String? id,
  }) => sendRequest(
    instanceId,
    'action',
    sessionId,
    fields: {'action': action},
    id: id,
  );

  Future<JsonMap> _requestTopLevel(
    String type,
    String expectedType,
    JsonMap fields, {
    String? id,
  }) {
    _ensureOpen();
    final requestId = id ?? _uuid.v4();
    if (_pending.containsKey(requestId)) {
      throw StateError('重复的请求 ID。');
    }
    final completer = Completer<JsonMap>();
    _pending[requestId] = completer;
    try {
      _write({'v': 1, 'type': type, 'id': requestId, ...fields});
    } catch (_) {
      _pending.remove(requestId);
      rethrow;
    }
    return _withResponseTimeout(completer.future, type)
        .then((frame) {
          if (frame['type'] == 'error') {
            throw RemoteProtocolException(
              '${frame['code'] ?? 'unknown'}',
              '${frame['message'] ?? '服务器请求失败'}',
            );
          }
          if (frame['type'] != expectedType) {
            throw RemoteProtocolException(
              'unexpected_response',
              '预期 $expectedType，收到 ${frame['type']}。',
            );
          }
          return frame;
        })
        .whenComplete(() => _pending.remove(requestId));
  }

  Future<T> _withResponseTimeout<T>(Future<T> response, String operation) =>
      response.timeout(
        _requestTimeout,
        onTimeout: () {
          final timeout = TimeoutException(
            '服务器未响应 $operation；连接将重新建立。',
            _requestTimeout,
          );
          _fail(timeout);
          throw timeout;
        },
      );

  void _write(JsonMap frame) {
    final encoded = jsonEncode(frame);
    if (utf8.encode(encoded).length > maxFrameBytes) {
      throw const FormatException('消息超过 4 MiB 限制。');
    }
    _socket.add(encoded);
  }

  void _onData(Object? value) {
    if (value is! String || utf8.encode(value).length > maxFrameBytes) {
      _fail(const FormatException('服务器帧格式无效或超过 4 MiB。'));
      return;
    }
    Object? decoded;
    try {
      decoded = jsonDecode(value);
    } on FormatException {
      _fail(const FormatException('服务器发送了无效 JSON。'));
      return;
    }
    if (decoded is! Map) {
      _fail(const FormatException('服务器帧必须是 JSON 对象。'));
      return;
    }
    final frame = asJsonMap(decoded);
    if (frame['v'] != 1 || frame['type'] is! String) {
      _fail(const FormatException('服务器协议版本无效。'));
      return;
    }
    final id = frame['id'];
    if (id is String) {
      final pending = _pending[id];
      if (pending != null && !pending.isCompleted) pending.complete(frame);
      final routePending = _pendingRoutes[id];
      if (routePending != null && !routePending.isCompleted) {
        routePending.complete(frame);
      }
      if (frame['type'] == 'error') {
        final directoryPending = _pendingLaunchDirectories[id];
        if (directoryPending != null && !directoryPending.isCompleted) {
          directoryPending.complete(frame);
        }
      }
    }
    if (frame['type'] == 'launch_directory_result') {
      final requestId = frame['requestId'];
      if (requestId is String) {
        final pending = _pendingLaunchDirectories[requestId];
        if (pending != null && !pending.isCompleted) pending.complete(frame);
      }
    }
    if (frame['type'] == 'delivery') {
      final routeId = asJsonMap(frame['payload'])['id'];
      if (routeId is String) {
        final routePending = _pendingRoutes[routeId];
        if (routePending != null && !routePending.isCompleted) {
          routePending.complete(asJsonMap(frame['payload']));
        }
      }
    }
    _frames.add(frame);
  }

  void _onError(Object error, StackTrace stack) => _fail(error);

  void _onDone() {
    _closed = true;
    for (final pending in _pending.values) {
      if (!pending.isCompleted) {
        pending.completeError(
          const RemoteProtocolException('disconnected', '连接已断开。'),
        );
      }
    }
    _pending.clear();
    _failPendingRoutes();
    _failPendingLaunchDirectories(
      const RemoteProtocolException('disconnected', '连接已断开。'),
    );
    if (!_frames.isClosed) unawaited(_frames.close());
  }

  void _fail(Object error) {
    if (_closed) return;
    _closed = true;
    for (final pending in _pending.values) {
      if (!pending.isCompleted) pending.completeError(error);
    }
    _pending.clear();
    _failPendingRoutes();
    _failPendingLaunchDirectories(error);
    unawaited(_socket.close(WebSocketStatus.protocolError));
    if (!_frames.isClosed) unawaited(_frames.close());
  }

  void _ensureOpen() {
    if (!isOpen) throw StateError('WSS 连接未建立或已断开。');
  }

  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    for (final pending in _pending.values) {
      if (!pending.isCompleted) {
        pending.completeError(
          const RemoteProtocolException('disconnected', '连接已关闭。'),
        );
      }
    }
    _pending.clear();
    _failPendingRoutes();
    _failPendingLaunchDirectories(
      const RemoteProtocolException('disconnected', '连接已关闭。'),
    );
    await _socketSubscription.cancel();
    await _socket.close(WebSocketStatus.normalClosure);
    await _frames.close();
  }

  void _failPendingRoutes() {
    for (final pending in _pendingRoutes.values) {
      if (!pending.isCompleted) {
        pending.completeError(
          const RemoteProtocolException('disconnected', '连接已断开。'),
        );
      }
    }
    _pendingRoutes.clear();
  }

  void _failPendingLaunchDirectories(Object error) {
    for (final pending in _pendingLaunchDirectories.values) {
      if (!pending.isCompleted) pending.completeError(error);
    }
    _pendingLaunchDirectories.clear();
  }
}
