import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:uuid/uuid.dart';

import 'app_state.dart';
import 'image_transfers.dart';
import 'models.dart';
import 'remote_client.dart';

class SessionController extends ChangeNotifier {
  SessionController({
    required this.app,
    required this.instance,
    required this.sessionId,
  });

  final RemoteAppState app;
  final RemoteInstance instance;
  String sessionId;
  RemoteSnapshot? snapshot;
  Rights? rights;
  InstanceStatus? status;
  RemoteAsk? ask;
  RemoteGoal? goal;
  List<RemoteAgent> agents = const [];
  List<RemoteTodo> todos = const [];
  List<String> models = const [];
  List<String> efforts = const [];
  List<ControlRequest> controlRequests = const [];
  final List<RemoteBlock> _blocks = [];
  List<RemoteBlock> get blocks => List.unmodifiable(_blocks);
  final Map<String, String> actionStates = {};
  final Map<String, List<String>> _actionTransfers = {};
  final Map<String, String> _actionKinds = {};
  final Map<String, String> _actionTargets = {};
  StreamSubscription<JsonMap>? _subscription;
  StreamSubscription<RemoteClient?>? _connectionSubscription;
  String? _historyRequestId;
  int seq = 0;
  String? before;
  String? error;
  String? pendingControlRequestId;
  bool hasOlder = false;
  bool loadingOlder = false;
  bool stale = false;
  bool resyncing = false;
  bool optionsRefreshing = false;
  bool _disposed = false;

  bool get loaded => snapshot != null;
  bool get canControl => rights?.canControl ?? false;
  bool get isOwner => rights?.mode == RightsMode.owner;
  bool get controlRequestPending =>
      pendingControlRequestId != null ||
      app.pendingControlRequest(instance.instanceId, sessionId) != null;

  Future<void> start() async {
    pendingControlRequestId = app.pendingControlRequest(
      instance.instanceId,
      sessionId,
    );
    app.addListener(_onAppStateChanged);
    _connectionSubscription = app.connectionEvents.listen(_onConnectionChanged);
    await _bindClient(app.client);
  }

  void _onAppStateChanged() {
    final pendingRequest = app.pendingControlRequest(
      instance.instanceId,
      sessionId,
    );
    if (pendingRequest != pendingControlRequestId) {
      pendingControlRequestId = pendingRequest;
      notifyListeners();
    }
    final current = app.instances
        .where((item) => item.instanceId == instance.instanceId)
        .firstOrNull;
    final nextSessionId = current?.status.sessionId;
    if (nextSessionId != null &&
        nextSessionId.isNotEmpty &&
        nextSessionId != sessionId) {
      _switchSession(nextSessionId, current!.status);
    }
    final currentModel = current?.status.model;
    if (currentModel != null && currentModel != status?.model) {
      status = current!.status;
      unawaited(refreshOptions());
    }
  }

  void _switchSession(
    String nextSessionId,
    InstanceStatus? nextStatus, {
    bool subscribe = true,
  }) {
    if (_disposed || nextSessionId.isEmpty || nextSessionId == sessionId) {
      return;
    }
    app.setPendingControlRequest(instance.instanceId, sessionId, null);
    unawaited(_cancelPendingTransfers());
    sessionId = nextSessionId;
    snapshot = null;
    rights = null;
    status = nextStatus;
    ask = null;
    goal = null;
    agents = const [];
    todos = const [];
    models = const [];
    efforts = const [];
    controlRequests = const [];
    _blocks.clear();
    _actionTargets.clear();
    actionStates.clear();
    _actionKinds.clear();
    _historyRequestId = null;
    loadingOlder = false;
    pendingControlRequestId = null;
    seq = 0;
    before = null;
    hasOlder = false;
    stale = true;
    resyncing = false;
    notifyListeners();
    if (subscribe) {
      final currentClient = app.client;
      if (currentClient != null && currentClient.isOpen) {
        unawaited(currentClient.subscribe(instance.instanceId, nextSessionId));
      }
    }
  }

  void _onConnectionChanged(RemoteClient? client) {
    unawaited(_bindClient(client));
  }

  Future<void> _bindClient(RemoteClient? client) async {
    await _subscription?.cancel();
    _subscription = null;
    if (client == null || !client.isOpen) {
      for (final id in actionStates.keys.toList()) {
        if (actionStates[id] == '正在等待电脑确认…') {
          actionStates[id] = '操作结果未知；没有重试，请到桌面确认';
        }
      }
      _actionTargets.clear();
      _actionKinds.clear();
      _actionTransfers.clear();
      if (loadingOlder) {
        loadingOlder = false;
        _historyRequestId = null;
        error = '连接中断，更早的消息未载入；可以重试。';
      }
      stale = true;
      notifyListeners();
      return;
    }
    _subscription = client.frames.listen(
      _onFrame,
      onDone: () {
        stale = true;
        notifyListeners();
      },
      onError: (_) {
        stale = true;
        notifyListeners();
      },
    );
    try {
      await client.subscribe(
        instance.instanceId,
        sessionId,
        afterSeq: loaded ? seq : null,
      );
    } catch (_) {
      stale = true;
      notifyListeners();
    }
  }

  void _onFrame(JsonMap frame) {
    if (frame['type'] == 'instance_remove' &&
        frame['instanceId'] == instance.instanceId) {
      stale = true;
      unawaited(_cancelPendingTransfers());
      notifyListeners();
      return;
    }
    if (frame['type'] == 'error') {
      final id = frame['id'];
      if (id is String &&
          _applyRequestError(id, '${frame['message'] ?? '请求失败'}')) {
        notifyListeners();
      }
      return;
    }
    if (frame['type'] != 'delivery' ||
        frame['instanceId'] != instance.instanceId) {
      return;
    }
    final payload = asJsonMap(frame['payload']);
    switch (payload['type']) {
      case 'snapshot':
        _applySnapshot(RemoteSnapshot.fromJson(payload));
      case 'delta':
        _applyDelta(payload);
      case 'subscribed':
        if (payload['sessionId'] == sessionId) {
          seq = payload['seq'] as int? ?? seq;
          rights = Rights.fromJson(asJsonMap(payload['rights']));
          stale = false;
          resyncing = false;
          if (rights?.mode == RightsMode.control) {
            pendingControlRequestId = null;
            app.setPendingControlRequest(instance.instanceId, sessionId, null);
          }
        }
      case 'rights':
        if (payload['sessionId'] == sessionId) {
          final nextRights = Rights.fromJson(asJsonMap(payload['rights']));
          rights = nextRights;
          if (nextRights.mode == RightsMode.control) {
            pendingControlRequestId = null;
            app.setPendingControlRequest(instance.instanceId, sessionId, null);
          } else {
            unawaited(_cancelPendingTransfers());
          }
        }
      case 'ack':
        final id = payload['id'];
        if (id is! String ||
            !_applyActionAck(id, payload['accepted'] == true, payload)) {
          return;
        }
      case 'control_request':
        if (isOwner && payload['sessionId'] == sessionId) {
          final request = ControlRequest.fromJson(
            asJsonMap(payload['request']),
          );
          controlRequests = [...controlRequests, request];
        }
      case 'control_decision':
        final requestId = payload['requestId'];
        if (requestId is String) {
          if (requestId == pendingControlRequestId) {
            pendingControlRequestId = null;
            app.setPendingControlRequest(instance.instanceId, sessionId, null);
          }
          controlRequests = controlRequests
              .where((item) => item.requestId != requestId)
              .toList();
        }
      case 'history':
        _applyHistory(payload);
      case 'error':
        final message = '${payload['message'] ?? '会话请求失败'}';
        final id = payload['id'];
        if (id is! String || !_applyRequestError(id, message)) {
          return;
        }
        if (!loaded) error = message;
      case 'attachment':
        break;
    }
    notifyListeners();
  }

  bool _applyActionAck(String id, bool accepted, JsonMap payload) {
    if (id == pendingControlRequestId) {
      if (!accepted) {
        pendingControlRequestId = null;
        app.setPendingControlRequest(instance.instanceId, sessionId, null);
        actionStates[id] = payload['message'] as String? ?? '控制权申请未被接受';
        return true;
      }
      return false;
    }

    final targetSession = _actionTargets.remove(id);
    if (targetSession == null) return false;
    final actionKind = _actionKinds.remove(id);
    final transfers = _actionTransfers.remove(id);
    if (targetSession != sessionId) {
      return false;
    }
    actionStates[id] = accepted
        ? (payload['message'] as String? ?? '已接受')
        : (payload['message'] as String? ?? '已拒绝');
    if (actionKind == 'model' && accepted) {
      unawaited(refreshOptions());
    }
    if (!accepted && transfers != null) {
      unawaited(_cancelTransfers(transfers));
    }
    return true;
  }

  bool _applyRequestError(String id, String message) {
    if (id == pendingControlRequestId) {
      pendingControlRequestId = null;
      app.setPendingControlRequest(instance.instanceId, sessionId, null);
      actionStates[id] = message;
      return true;
    }
    if (id == _historyRequestId) {
      _historyRequestId = null;
      loadingOlder = false;
      error = message;
      return true;
    }

    final targetSession = _actionTargets.remove(id);
    if (targetSession == null) return false;
    _actionKinds.remove(id);
    final transfers = _actionTransfers.remove(id);
    if (targetSession != sessionId) {
      return false;
    }
    actionStates[id] = message;
    if (transfers != null) unawaited(_cancelTransfers(transfers));
    return true;
  }

  void _applySnapshot(RemoteSnapshot next) {
    if (next.sessionId.isEmpty) return;
    final switchedSession = next.sessionId != sessionId;
    if (switchedSession) {
      _switchSession(next.sessionId, next.status, subscribe: false);
    }
    snapshot = next;
    error = null;
    seq = next.seq;
    status = next.status;
    rights = next.rights;
    if (rights?.mode == RightsMode.control) {
      pendingControlRequestId = null;
      app.setPendingControlRequest(instance.instanceId, sessionId, null);
    }
    ask = next.ask;
    goal = next.goal;
    agents = next.agents;
    todos = next.todos;
    models = next.models;
    efforts = next.efforts;
    optionsRefreshing = false;
    controlRequests = next.controlRequests;
    _blocks
      ..clear()
      ..addAll(next.blocks);
    before = next.before;
    hasOlder = next.before != null;
    stale = false;
    resyncing = false;
    if (switchedSession) {
      final currentClient = app.client;
      if (currentClient != null && currentClient.isOpen) {
        unawaited(
          currentClient.subscribe(
            instance.instanceId,
            next.sessionId,
            afterSeq: next.seq,
          ),
        );
      }
    }
  }

  void _applyDelta(JsonMap payload) {
    if (payload['sessionId'] != sessionId) return;
    final nextSeq = payload['seq'];
    if (nextSeq is! int) return;
    if (nextSeq != seq + 1) {
      unawaited(_resync());
      return;
    }
    seq = nextSeq;
    final remove = payload['remove'];
    if (remove is List) {
      final removed = remove.whereType<String>().toSet();
      _blocks.removeWhere((block) => removed.contains(block.blockId));
    }
    final incoming = payload['blocks'];
    if (incoming is List) {
      for (final item in incoming.whereType<Map>()) {
        final block = RemoteBlock.fromJson(asJsonMap(item));
        final index = _blocks.indexWhere(
          (value) => value.blockId == block.blockId,
        );
        if (index == -1) {
          _blocks.add(block);
        } else {
          _blocks[index] = block;
        }
      }
    }
    if (payload['status'] is Map) {
      final nextStatus = InstanceStatus.fromJson(asJsonMap(payload['status']));
      final modelChanged =
          nextStatus.model != null && nextStatus.model != status?.model;
      status = nextStatus;
      if (modelChanged) unawaited(refreshOptions());
    }
    if (payload.containsKey('ask')) {
      ask = payload['ask'] is Map
          ? RemoteAsk.fromJson(asJsonMap(payload['ask']))
          : null;
    }
    if (payload['agents'] is List) {
      agents = (payload['agents'] as List)
          .whereType<Map>()
          .map((item) => RemoteAgent.fromJson(asJsonMap(item)))
          .toList();
    }
    if (payload['todos'] is List) {
      todos = (payload['todos'] as List)
          .whereType<Map>()
          .map((item) => RemoteTodo.fromJson(asJsonMap(item)))
          .toList();
    }
    if (payload.containsKey('goal')) {
      goal = payload['goal'] is Map
          ? RemoteGoal.fromJson(asJsonMap(payload['goal']))
          : null;
    }
    stale = false;
  }

  Future<void> _resync() async {
    if (resyncing || _disposed) return;
    resyncing = true;
    stale = true;
    notifyListeners();
    try {
      await app.client?.subscribe(instance.instanceId, sessionId);
    } catch (_) {
      resyncing = false;
      notifyListeners();
    }
  }

  Future<void> loadOlder() async {
    final cursor = before;
    if (loadingOlder || !hasOlder || cursor == null) return;
    final client = app.client;
    if (client == null || !client.isOpen) {
      error = '连接已断开，无法载入更早的消息。';
      notifyListeners();
      return;
    }
    final requestId = const Uuid().v4();
    _historyRequestId = requestId;
    loadingOlder = true;
    notifyListeners();
    try {
      await client.sendRequest(
        instance.instanceId,
        'history',
        sessionId,
        fields: {'before': cursor, 'limit': 50},
        id: requestId,
      );
    } catch (_) {
      if (_historyRequestId == requestId) {
        _historyRequestId = null;
        loadingOlder = false;
        notifyListeners();
      }
    }
  }

  void _applyHistory(JsonMap payload) {
    if (payload['id'] != _historyRequestId) return;
    if (payload['sessionId'] != sessionId) {
      _historyRequestId = null;
      loadingOlder = false;
      return;
    }
    _historyRequestId = null;
    final older = (payload['blocks'] as List? ?? const [])
        .whereType<Map>()
        .map((item) => RemoteBlock.fromJson(asJsonMap(item)))
        .toList();
    final existing = _blocks.map((block) => block.blockId).toSet();
    _blocks.insertAll(
      0,
      older.where((block) => !existing.contains(block.blockId)),
    );
    before = payload['before'] as String?;
    hasOlder = before != null;
    loadingOlder = false;
  }

  Future<String> sendAction(
    JsonMap action, {
    List<String> imageTransferIds = const [],
  }) async {
    if (!canControl || stale || !loaded) {
      throw StateError('当前会话为只读或正在同步，请稍后再试。');
    }
    final client = app.client;
    if (client == null || !client.isOpen) {
      throw StateError('连接已断开，请重新连接后再试。');
    }
    final targetSession = sessionId;
    final id = const Uuid().v4();
    _actionTargets[id] = targetSession;
    if (action['kind'] is String) _actionKinds[id] = action['kind']! as String;
    if (imageTransferIds.isNotEmpty) {
      _actionTransfers[id] = List.unmodifiable(imageTransferIds);
    }
    actionStates[id] = '正在等待电脑确认…';
    notifyListeners();
    try {
      await client.sendAction(
        instance.instanceId,
        targetSession,
        action,
        id: id,
      );
    } catch (_) {
      _actionTargets.remove(id);
      _actionKinds.remove(id);
      _actionTransfers.remove(id);
      actionStates[id] = '发送失败；没有重试';
      if (imageTransferIds.isNotEmpty) {
        unawaited(_cancelTransfers(imageTransferIds));
      }
      notifyListeners();
      rethrow;
    }
    return id;
  }

  Future<String> requestControl() async {
    final pending =
        pendingControlRequestId ??
        app.pendingControlRequest(instance.instanceId, sessionId);
    if (pending != null) return pending;
    if (stale || !loaded || canControl) {
      throw StateError('当前会话不能申请控制权。');
    }
    final client = app.client;
    if (client == null || !client.isOpen) {
      throw StateError('连接已断开，请重新连接后再试。');
    }
    final id = const Uuid().v4();
    pendingControlRequestId = id;
    app.setPendingControlRequest(instance.instanceId, sessionId, id);
    notifyListeners();
    try {
      await client.sendRequest(
        instance.instanceId,
        'control_request',
        sessionId,
        fields: {'action': '在手机上操作此会话'},
        id: id,
      );
      return id;
    } catch (_) {
      pendingControlRequestId = null;
      app.setPendingControlRequest(instance.instanceId, sessionId, null);
      notifyListeners();
      rethrow;
    }
  }

  Future<void> refreshOptions() async {
    if (optionsRefreshing || _disposed) return;
    final client = app.client;
    if (client == null || !client.isOpen) return;
    optionsRefreshing = true;
    notifyListeners();
    try {
      await client.subscribe(instance.instanceId, sessionId);
    } catch (_) {
      optionsRefreshing = false;
      notifyListeners();
    }
  }

  Future<String> decideControl(String requestId, String decision) async {
    return app.client!.sendRequest(
      instance.instanceId,
      'control_decide',
      sessionId,
      fields: {'requestId': requestId, 'decision': decision},
    );
  }

  Future<String> revokeControl(String grantId) async {
    return app.client!.sendRequest(
      instance.instanceId,
      'control_revoke',
      sessionId,
      fields: {'grantId': grantId},
    );
  }

  Future<ImageDownload> fetchAttachment(
    String attachmentId, {
    TransferProgress? onProgress,
  }) {
    final client = app.client;
    if (client == null || !client.isOpen) {
      throw StateError('连接已断开，无法载入图片。');
    }
    final targetSession = sessionId;
    return ImageTransferClient(client).download(
      instanceId: instance.instanceId,
      sessionId: targetSession,
      attachmentId: attachmentId,
      isCurrent: () =>
          !_disposed &&
          identical(app.client, client) &&
          sessionId == targetSession &&
          !stale,
      onProgress: onProgress,
    );
  }

  Future<void> _cancelPendingTransfers() async {
    final transfers = _actionTransfers.values.expand((ids) => ids).toList();
    _actionTransfers.clear();
    await _cancelTransfers(transfers);
  }

  Future<void> _cancelTransfers(List<String> transferIds) async {
    final client = app.client;
    if (client == null || !client.isOpen) return;
    final imageTransfers = ImageTransferClient(client);
    for (final transferId in transferIds) {
      await imageTransfers.cancel(
        instanceId: instance.instanceId,
        sessionId: sessionId,
        transferId: transferId,
        quiet: true,
      );
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _actionTransfers.clear();
    app.removeListener(_onAppStateChanged);
    unawaited(_subscription?.cancel());
    unawaited(_connectionSubscription?.cancel());
    final client = app.client;
    if (client?.isOpen == true) {
      unawaited(client!.unsubscribe(instance.instanceId));
    }
    super.dispose();
  }
}
