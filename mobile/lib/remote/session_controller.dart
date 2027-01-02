import 'dart:async';
import 'dart:collection';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:uuid/uuid.dart';

import 'app_state.dart';
import 'file_downloads.dart';
import 'file_transfers.dart';
import 'image_transfers.dart';
import 'models.dart';
import 'remote_client.dart';

class _ActionTransfers {
  const _ActionTransfers({this.images = const [], this.files = const []});

  final List<String> images;
  final List<String> files;
}

class RemoteActionUnconfirmed extends StateError {
  RemoteActionUnconfirmed(this.actionId, super.message);

  final String actionId;
}

class SessionController extends ChangeNotifier {
  static const _maxConcurrentBlockTextLoads = 4;

  SessionController({
    required this.app,
    required this.instance,
    required this.sessionId,
    this.canSubscribe,
  });

  final RemoteAppState app;
  final RemoteInstance instance;
  final bool Function()? canSubscribe;
  String sessionId;
  RemoteSnapshot? snapshot;
  final ValueNotifier<bool> fastModeActive = ValueNotifier(false);
  bool globalFastModeEnabled = false;
  bool? imagineModeEnabled;
  bool canCloseInstance = false;
  RemoteQueuedMessages queuedMessages = const RemoteQueuedMessages();
  String promptPreset = 'default';
  List<String> promptPresets = const ['default'];
  Rights? rights;
  InstanceStatus? status;
  RemoteAsk? ask;
  RemoteGoal? goal;
  List<RemoteAgent> agents = const [];
  List<RemoteTodo> todos = const [];
  List<RemoteRewindPoint> rewindPoints = const [];
  List<RemoteBtwTopic> btwTopics = const [];
  List<RemoteOperation> operations = const [];
  List<RemoteTransientEvent> transients = const [];
  RemoteTransientEvent? _latestIrcTransient;
  List<String> compactModes = const [];
  bool? branchSummaryEnabled;
  List<String> models = const [];
  List<String> efforts = const [];
  List<ControlRequest> controlRequests = const [];
  bool controlOpen = false;
  bool controlOpenKnown = false;
  bool controlOpenPending = false;
  final List<RemoteBlock> _blocks = [];
  late final List<RemoteBlock> _blocksView = UnmodifiableListView(_blocks);
  final List<String> _projectionBlockIds = [];
  List<RemoteBlock> get blocks => _blocksView;
  final Map<String, String> actionStates = {};
  final Set<String> _confirmedActionIds = {};
  final Map<String, _ActionTransfers> _actionTransfers = {};
  final Map<String, String> _actionTargets = {};
  final Map<String, Completer<JsonMap>> _actionAcks = {};
  final Map<(String, int?, String, String), Future<void>> _blockTextLoads = {};
  final List<Completer<void>> _blockTextWaiters = [];
  int _activeBlockTextLoads = 0;
  final Set<String> _recoveryNeeded = {};
  final Set<String> _recoveryQueryIds = {};
  final Set<String> _recoveringActionIds = {};
  RemoteClient? _boundClient;
  RemoteClient? _recoveryQueryClient;
  String? _recoveryRequestId;
  int _bindGeneration = 0;
  StreamSubscription<JsonMap>? _subscription;
  StreamSubscription<RemoteClient?>? _connectionSubscription;
  Timer? _transientExpiryTimer;
  String? _historyRequestId;
  String? _historyRequestCursor;
  int seq = 0;
  int? branchRevision;
  String? before;
  String? error;
  String? historyError;
  String? pendingControlRequestId;
  bool hasOlder = false;
  bool loadingOlder = false;
  bool stale = false;
  bool instanceUnavailable = false;
  bool resyncing = false;
  bool optionsRefreshing = false;
  bool _disposed = false;
  bool _instanceWasOnline = false;

  bool get loaded => snapshot != null;
  bool get _subscriptionAllowed => canSubscribe?.call() ?? true;
  bool get canControl => rights?.canControl ?? false;
  bool get isOwner => rights?.mode == RightsMode.owner;
  bool isActionConfirmed(String id) => _confirmedActionIds.contains(id);
  bool isActionPending(String id) => _actionTargets.containsKey(id);
  RemoteTransientEvent? get latestIrcTransient => _latestIrcTransient;
  List<RemoteAgent> get activeAgents => agents
      .where((agent) => agent.status == 'running')
      .toList(growable: false);
  List<RemoteRewindPoint> rewindPointsFor(String blockId) => rewindPoints
      .where((point) => point.blockId == blockId)
      .toList(growable: false);
  bool get controlRequestPending =>
      pendingControlRequestId != null ||
      app.pendingControlRequest(instance.instanceId, sessionId) != null;

  Future<void> start() async {
    _instanceWasOnline = instance.online;
    pendingControlRequestId = app.pendingControlRequest(
      instance.instanceId,
      sessionId,
    );
    app.addListener(_onAppStateChanged);
    _connectionSubscription = app.connectionEvents.listen(_onConnectionChanged);
    await _bindClient(app.client);
  }

  Future<void> resumeSubscription() {
    final client = app.client;
    return _bindClient(
      client,
      keepFrameSubscription:
          identical(_boundClient, client) && _subscription != null,
    );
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
    if (current == null) {
      if (_instanceWasOnline && app.instancesLoaded) {
        _markInstanceUnavailable();
      } else if (_instanceWasOnline) {
        stale = true;
        notifyListeners();
      }
      return;
    }
    _instanceWasOnline = true;
    final becameAvailable = instanceUnavailable;
    if (becameAvailable) {
      instanceUnavailable = false;
      error = null;
      stale = true;
      status = current.status;
      final client = app.client;
      if (client != null && client.isOpen) unawaited(_bindClient(client));
    }
    final nextSessionId = current.status.sessionId;
    if (nextSessionId.isNotEmpty && nextSessionId != sessionId) {
      _switchSession(nextSessionId, current.status);
    }
    final currentModel = current.status.model;
    if (currentModel != null && currentModel != status?.model) {
      status = current.status;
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
    fastModeActive.value = false;
    globalFastModeEnabled = false;
    imagineModeEnabled = null;
    canCloseInstance = false;
    rights = null;
    status = nextStatus;
    ask = null;
    goal = null;
    agents = const [];
    todos = const [];
    rewindPoints = const [];
    btwTopics = const [];
    operations = const [];
    transients = const [];
    _latestIrcTransient = null;
    compactModes = const [];
    branchSummaryEnabled = null;
    models = const [];
    efforts = const [];
    queuedMessages = const RemoteQueuedMessages();
    promptPreset = 'default';
    promptPresets = const ['default'];
    controlRequests = const [];
    controlOpen = false;
    controlOpenKnown = false;
    controlOpenPending = false;
    _blocks.clear();
    _projectionBlockIds.clear();
    _blockTextLoads.clear();
    _transientExpiryTimer?.cancel();
    _transientExpiryTimer = null;
    _actionTargets.clear();
    _clearRecoveryState();
    actionStates.clear();
    _confirmedActionIds.clear();
    _failActionAcks('会话已切换，操作未确认。');
    _historyRequestId = null;
    _historyRequestCursor = null;
    loadingOlder = false;
    pendingControlRequestId = null;
    seq = 0;
    branchRevision = null;
    before = null;
    historyError = null;
    hasOlder = false;
    stale = true;
    resyncing = false;
    notifyListeners();
    if (subscribe && _subscriptionAllowed) {
      final currentClient = app.client;
      if (currentClient != null && currentClient.isOpen) {
        unawaited(currentClient.subscribe(instance.instanceId, nextSessionId));
      }
    }
  }

  void _onConnectionChanged(RemoteClient? client) {
    unawaited(_bindClient(client));
  }

  Future<void> _bindClient(
    RemoteClient? client, {
    bool keepFrameSubscription = false,
  }) async {
    final bindGeneration = ++_bindGeneration;
    if (!identical(_boundClient, client)) {
      if (_boundClient != null) _recoveryNeeded.addAll(_actionTargets.keys);
      _boundClient = client;
      controlOpenKnown = false;
      if (loaded) stale = true;
      notifyListeners();
      _clearRecoveryQuery();
      _recoveringActionIds.clear();
    }
    if (!keepFrameSubscription) await _subscription?.cancel();
    if (_disposed ||
        bindGeneration != _bindGeneration ||
        !identical(_boundClient, client)) {
      return;
    }
    if (!keepFrameSubscription) _subscription = null;
    if (client == null || !client.isOpen) {
      _recoveryNeeded.addAll(_actionTargets.keys);
      controlOpenKnown = false;
      _clearRecoveryQuery();
      _recoveringActionIds.clear();
      for (final id in _actionTargets.keys) {
        if (_actionTargets[id] == sessionId) {
          actionStates[id] = '正在恢复电脑确认…';
        }
      }
      _failActionAcks('连接中断，操作未确认；没有重试。');
      if (loadingOlder) {
        loadingOlder = false;
        _historyRequestId = null;
        _historyRequestCursor = null;
        historyError = '连接中断，更早的消息未载入；可以重试。';
      }
      stale = true;
      notifyListeners();
      return;
    }
    if (!keepFrameSubscription) {
      _subscription = client.frames.listen(
        (frame) => _onFrame(frame, source: client),
        onDone: () {
          if (!identical(client, app.client) ||
              !identical(client, _boundClient)) {
            return;
          }
          controlOpenKnown = false;
          stale = true;
          notifyListeners();
        },
        onError: (_) {
          if (!identical(client, app.client) ||
              !identical(client, _boundClient)) {
            return;
          }
          controlOpenKnown = false;
          stale = true;
          notifyListeners();
        },
      );
    }
    if (!_subscriptionAllowed) return;
    try {
      final pendingRecoveryIds = _actionTargets.keys
          .where(
            (id) =>
                _recoveryNeeded.contains(id) && _actionTargets[id] == sessionId,
          )
          .toList(growable: false);
      final overflowCount = pendingRecoveryIds.length > 32
          ? pendingRecoveryIds.length - 32
          : 0;
      final overflowIds = pendingRecoveryIds.take(overflowCount).toList();
      final recoveryIds = pendingRecoveryIds.skip(overflowCount).toList();
      for (final id in overflowIds) {
        actionStates[id] = '操作结果未知；没有重试，请到桌面确认';
        _recoveryNeeded.remove(id);
        _actionTargets.remove(id);
        _actionTransfers.remove(id);
      }
      _recoveryQueryIds
        ..clear()
        ..addAll(recoveryIds);
      final requestId = recoveryIds.isEmpty ? null : const Uuid().v4();
      _recoveryQueryClient = recoveryIds.isEmpty ? null : client;
      _recoveryRequestId = requestId;
      for (final id in _actionTargets.keys) {
        if (_actionTargets[id] == sessionId) {
          actionStates[id] = recoveryIds.contains(id)
              ? '正在恢复电脑确认…'
              : '操作结果未知；没有重试，请到桌面确认';
        }
      }
      await client.subscribe(
        instance.instanceId,
        sessionId,
        afterSeq: loaded ? seq : null,
        recoverActionIds: recoveryIds,
        id: requestId,
      );
    } catch (_) {
      if (_disposed ||
          bindGeneration != _bindGeneration ||
          !identical(_boundClient, client)) {
        return;
      }
      stale = true;
      for (final id in _recoveryQueryIds) {
        if (_actionTargets[id] == sessionId) {
          actionStates[id] = '操作结果未知；没有重试，请到桌面确认';
        }
      }
      notifyListeners();
    }
  }

  void _onFrame(JsonMap frame, {required RemoteClient source}) {
    if (!identical(source, app.client) || !identical(source, _boundClient)) {
      return;
    }
    if (frame['type'] == 'instance_remove' &&
        frame['instanceId'] == instance.instanceId) {
      _markInstanceUnavailable();
      return;
    }
    if (frame['type'] == 'error') {
      final id = frame['id'];
      if (id is String &&
          _applyRequestError(
            id,
            '${frame['message'] ?? '请求失败'}',
            code: frame['code'] is String ? frame['code']! as String : null,
          )) {
        notifyListeners();
      }
      return;
    }
    if (frame['type'] != 'delivery' ||
        frame['instanceId'] != instance.instanceId) {
      return;
    }
    final payload = asJsonMap(frame['payload']);
    var notifyAfterFrame = true;
    switch (payload['type']) {
      case 'snapshot':
        _applySnapshot(RemoteSnapshot.fromJson(payload));
      case 'delta':
        final fastOnly =
            (payload.containsKey('fastModeActive') ||
                payload.containsKey('globalFastModeEnabled')) &&
            payload.keys.every(
              (key) => const {
                'type',
                'sessionId',
                'seq',
                'fastModeActive',
                'globalFastModeEnabled',
              }.contains(key),
            );
        _applyDelta(payload);
        if (fastOnly) notifyAfterFrame = false;
      case 'subscribed':
        if (payload['sessionId'] == sessionId) {
          final isRecoveryResponse =
              identical(source, _recoveryQueryClient) &&
              _recoveryRequestId != null &&
              payload['id'] == _recoveryRequestId;
          if (isRecoveryResponse) {
            final rawRecovering = payload['recoveringActionIds'];
            final recovering = rawRecovering is List
                ? rawRecovering
                      .whereType<String>()
                      .where(
                        (id) =>
                            _recoveryQueryIds.contains(id) &&
                            _actionTargets[id] == sessionId,
                      )
                      .toSet()
                : <String>{};
            _recoveringActionIds
              ..clear()
              ..addAll(recovering);
            for (final id in _recoveryQueryIds) {
              if (_actionTargets[id] != sessionId) continue;
              if (recovering.contains(id)) {
                actionStates[id] = '正在恢复电脑确认…';
                _recoveryNeeded.remove(id);
              } else {
                actionStates[id] = '操作结果未知；没有重试，请到桌面确认';
                _recoveryNeeded.remove(id);
                _actionTargets.remove(id);
                _actionTransfers.remove(id);
              }
            }
          }
          if (isRecoveryResponse) {
            _clearRecoveryQuery();
          }
          seq = payload['seq'] as int? ?? seq;
          rights = Rights.fromJson(asJsonMap(payload['rights']));
          if (!controlOpenKnown) {
            controlOpen = false;
            controlOpenKnown = true;
          }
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
      case 'control_state':
        final open = payload['open'];
        if (payload['sessionId'] == sessionId && open is bool) {
          controlOpen = open;
          controlOpenKnown = true;
        }
      case 'ack':
        final id = payload['id'];
        if (id is! String ||
            !_applyActionAck(
              id,
              payload['accepted'] == true,
              payload,
              source: source,
            )) {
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
        if (id is! String ||
            !_applyRequestError(
              id,
              message,
              code: payload['code'] is String
                  ? payload['code']! as String
                  : null,
            )) {
          return;
        }
        if (!loaded) error = message;
      case 'attachment':
        break;
      case 'file_download_chunk':
        return;
    }
    if (notifyAfterFrame) notifyListeners();
  }

  void _markInstanceUnavailable() {
    if (instanceUnavailable) return;
    instanceUnavailable = true;
    stale = true;
    snapshot = null;
    fastModeActive.value = false;
    globalFastModeEnabled = false;
    imagineModeEnabled = null;
    canCloseInstance = false;
    rights = null;
    status = null;
    ask = null;
    goal = null;
    agents = const [];
    todos = const [];
    rewindPoints = const [];
    btwTopics = const [];
    operations = const [];
    transients = const [];
    _latestIrcTransient = null;
    compactModes = const [];
    branchSummaryEnabled = null;
    models = const [];
    efforts = const [];
    controlRequests = const [];
    controlOpen = false;
    controlOpenKnown = false;
    controlOpenPending = false;
    _blocks.clear();
    _projectionBlockIds.clear();
    _blockTextLoads.clear();
    _transientExpiryTimer?.cancel();
    _transientExpiryTimer = null;
    _actionTargets.clear();
    _clearRecoveryState();
    actionStates.clear();
    _confirmedActionIds.clear();
    _failActionAcks('实例已离线，操作结果未知；没有重试。');
    _historyRequestId = null;
    _historyRequestCursor = null;
    loadingOlder = false;
    resyncing = false;
    hasOlder = false;
    error = '此实例已离线或退出，会话内容已从手机移除。';
    unawaited(_cancelPendingTransfers());
    notifyListeners();
  }

  bool _applyActionAck(
    String id,
    bool accepted,
    JsonMap payload, {
    required RemoteClient source,
  }) {
    if (id == pendingControlRequestId) {
      if (!accepted) {
        pendingControlRequestId = null;
        app.setPendingControlRequest(instance.instanceId, sessionId, null);
        actionStates[id] = payload['message'] as String? ?? '控制权申请未被接受';
        return true;
      }
      return false;
    }

    final targetSession = _actionTargets[id];
    if (targetSession == null) return false;
    final wasConfirmedByRecovery =
        identical(source, _boundClient) && _recoveringActionIds.contains(id);
    if (_recoveryNeeded.contains(id) && !wasConfirmedByRecovery) {
      return false;
    }
    _actionTargets.remove(id);
    final recovered = wasConfirmedByRecovery;
    _recoveryNeeded.remove(id);
    _recoveryQueryIds.remove(id);
    _recoveringActionIds.remove(id);
    final transfers = _actionTransfers.remove(id);
    if (targetSession != sessionId) {
      return false;
    }
    final message = payload['message'] as String?;
    if (accepted) {
      _confirmedActionIds.add(id);
    } else {
      _confirmedActionIds.remove(id);
    }
    actionStates[id] = accepted
        ? (recovered
              ? (message == null || message == '已接受'
                    ? '断线前操作已确认'
                    : '恢复确认：$message')
              : (message ?? '已接受'))
        : (message ?? (recovered ? '断线前操作已拒绝' : '已拒绝'));
    if (!accepted && transfers != null) {
      unawaited(_cancelTransfers(transfers));
    }
    final ack = _actionAcks.remove(id);
    if (ack != null && !ack.isCompleted) ack.complete(payload);
    return true;
  }

  bool _applyRequestError(String id, String message, {String? code}) {
    if (id == pendingControlRequestId) {
      pendingControlRequestId = null;
      app.setPendingControlRequest(instance.instanceId, sessionId, null);
      actionStates[id] = message;
      return true;
    }
    if (id == _historyRequestId) {
      _historyRequestId = null;
      _historyRequestCursor = null;
      loadingOlder = false;
      historyError = message;
      return true;
    }

    final targetSession = _actionTargets.remove(id);
    if (targetSession == null) return false;
    _recoveryNeeded.remove(id);
    _recoveryQueryIds.remove(id);
    _recoveringActionIds.remove(id);
    final transfers = _actionTransfers.remove(id);
    if (targetSession != sessionId) {
      return false;
    }
    actionStates[id] = message;
    _confirmedActionIds.remove(id);
    final ack = _actionAcks.remove(id);
    if (ack != null && !ack.isCompleted) {
      ack.complete({'accepted': false, 'message': message, 'code': ?code});
    }
    if (transfers != null) unawaited(_cancelTransfers(transfers));
    return true;
  }

  int? _snapshotOverlapStart(
    List<String> previousIds,
    List<RemoteBlock> incoming,
  ) {
    final incomingIndices = <String, int>{
      for (var index = 0; index < incoming.length; index++)
        incoming[index].blockId: index,
    };
    int? firstIndex;
    var previousIncomingIndex = -1;
    for (var index = 0; index < previousIds.length; index++) {
      final incomingIndex = incomingIndices[previousIds[index]];
      if (incomingIndex == null) continue;
      if (incomingIndex <= previousIncomingIndex) return null;
      firstIndex ??= index;
      previousIncomingIndex = incomingIndex;
    }
    return firstIndex;
  }

  bool _isRollingProjectionEviction(
    List<String> projected,
    Set<String> removed,
    List<RemoteBlock> updates,
  ) {
    if (projected.isEmpty ||
        removed.isEmpty ||
        removed.length >= projected.length) {
      return false;
    }
    var prefixLength = 0;
    while (prefixLength < projected.length &&
        removed.contains(projected[prefixLength])) {
      prefixLength++;
    }
    if (prefixLength != removed.length) return false;
    return updates.any((block) => !projected.contains(block.blockId));
  }

  void _applySnapshot(RemoteSnapshot next) {
    if (next.sessionId.isEmpty) return;
    final switchedSession = next.sessionId != sessionId;
    final previousBranchRevision = branchRevision;
    final previousBlocks = _blocks;
    final previousBefore = before;
    final previousRewindPoints = rewindPoints;
    final keepHistory =
        !switchedSession &&
        previousBranchRevision != null &&
        previousBranchRevision == next.branchRevision;
    if (switchedSession) {
      _switchSession(next.sessionId, next.status, subscribe: false);
    }
    snapshot = next;
    error = null;
    seq = next.seq;
    branchRevision = next.branchRevision;
    status = next.status;
    fastModeActive.value = next.fastModeActive;
    globalFastModeEnabled = next.globalFastModeEnabled;
    imagineModeEnabled = next.imagineModeEnabled;
    canCloseInstance = next.canCloseInstance;
    rights = next.rights;
    controlOpen = next.controlOpen;
    controlOpenKnown = true;
    if (rights?.mode == RightsMode.control) {
      pendingControlRequestId = null;
      app.setPendingControlRequest(instance.instanceId, sessionId, null);
    }
    ask = next.ask;
    goal = next.goal;
    agents = next.agents;
    todos = next.todos;
    rewindPoints = next.rewindPoints;
    btwTopics = next.btwTopics;
    operations = next.operations;
    transients = _retainLatestIrcTransient(
      next.transients.where(
        (event) => event.expiresAt > DateTime.now().millisecondsSinceEpoch,
      ),
    );
    compactModes = next.compactModes;
    branchSummaryEnabled = next.branchSummaryEnabled;
    models = next.models;
    efforts = next.efforts;
    queuedMessages = next.queuedMessages;
    promptPreset = next.promptPreset;
    promptPresets = next.promptPresets;
    optionsRefreshing = false;
    controlRequests = next.controlRequests;
    final nextIds = next.blocks.map((block) => block.blockId).toSet();
    final overlapIndex = keepHistory
        ? _snapshotOverlapStart(_projectionBlockIds, next.blocks)
        : null;
    final sharedBlockId = overlapIndex == null
        ? null
        : _projectionBlockIds[overlapIndex];
    final sharedIndex = sharedBlockId == null
        ? -1
        : previousBlocks.indexWhere((block) => block.blockId == sharedBlockId);
    final previousById = <String, RemoteBlock>{};
    if (keepHistory) {
      for (final block in previousBlocks) {
        if (nextIds.contains(block.blockId))
          previousById[block.blockId] = block;
      }
    }
    final nextBlocks = next.blocks
        .map((block) {
          final previous = previousById[block.blockId];
          return previous == null
              ? block
              : _mergeIncomingBlockText(previous, block);
        })
        .toList(growable: false);
    var retainedCount = 0;
    final retainedIds = <String>{};
    if (sharedIndex >= 0) {
      for (var index = 0; index < sharedIndex; index++) {
        final block = previousBlocks[index];
        if (nextIds.contains(block.blockId)) continue;
        _blocks[retainedCount++] = block;
        retainedIds.add(block.blockId);
      }
    }
    final hasRetainedHistory = keepHistory && retainedCount > 0;
    _blocks.length = retainedCount;
    _blocks.addAll(nextBlocks);
    _projectionBlockIds
      ..clear()
      ..addAll(next.blocks.map((block) => block.blockId));
    if (hasRetainedHistory) {
      final retainedPoints = previousRewindPoints.where(
        (point) => retainedIds.contains(point.blockId),
      );
      final pointsById = <String, RemoteRewindPoint>{
        for (final point in retainedPoints) point.pointId: point,
        for (final point in next.rewindPoints) point.pointId: point,
      };
      rewindPoints = pointsById.values.toList(growable: false);
    }
    for (final block in _blocks) {
      _hydrateBlockText(block);
    }
    _scheduleTransientExpiry();
    before = hasRetainedHistory ? previousBefore : next.before;
    hasOlder = before != null;
    _historyRequestId = null;
    _historyRequestCursor = null;
    loadingOlder = false;
    historyError = null;
    stale = false;
    resyncing = false;
    if (switchedSession && _subscriptionAllowed) {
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
    final hadRetainedHistory = _blocks.length > _projectionBlockIds.length;
    if (payload['fastModeActive'] is bool) {
      fastModeActive.value = payload['fastModeActive']! as bool;
    }
    if (payload['globalFastModeEnabled'] is bool) {
      globalFastModeEnabled = payload['globalFastModeEnabled']! as bool;
    }
    if (payload['imagineModeEnabled'] is bool) {
      imagineModeEnabled = payload['imagineModeEnabled']! as bool;
    }
    if (payload['canCloseInstance'] is bool) {
      canCloseInstance = payload['canCloseInstance']! as bool;
    }
    final remove = payload['remove'];
    final removed = remove is List
        ? remove.whereType<String>().toSet()
        : const <String>{};
    final incoming = payload['blocks'];
    final incomingBlocks = incoming is List
        ? incoming
              .whereType<Map>()
              .map((item) => RemoteBlock.fromJson(asJsonMap(item)))
              .toList(growable: false)
        : const <RemoteBlock>[];
    final rollingEviction = _isRollingProjectionEviction(
      _projectionBlockIds,
      removed,
      incomingBlocks,
    );
    if (removed.isNotEmpty && !rollingEviction) {
      _blocks.removeWhere((block) => removed.contains(block.blockId));
    }
    for (final block in incomingBlocks) {
      final index = _blocks.indexWhere(
        (value) => value.blockId == block.blockId,
      );
      if (index < 0) {
        _blocks.add(block);
        _hydrateBlockText(block);
      } else {
        final merged = _mergeIncomingBlockText(_blocks[index], block);
        _blocks[index] = merged;
        _hydrateBlockText(merged);
      }
    }
    final projected = <String>{..._projectionBlockIds};
    projected.removeAll(removed);
    for (final block in incomingBlocks) {
      projected.add(block.blockId);
    }
    _projectionBlockIds
      ..clear()
      ..addAll(projected);
    final nextBefore = payload['before'];
    if (nextBefore is String && before == null && !hadRetainedHistory) {
      before = nextBefore;
      hasOlder = true;
    }
    if (payload['status'] is Map) {
      status = InstanceStatus.fromJson(asJsonMap(payload['status']));
    }
    if (payload['models'] is List) {
      models = (payload['models'] as List).whereType<String>().toList(
        growable: false,
      );
      optionsRefreshing = false;
    }
    if (payload['efforts'] is List) {
      efforts = (payload['efforts'] as List).whereType<String>().toList(
        growable: false,
      );
      optionsRefreshing = false;
    }
    if (payload.containsKey('queuedMessages')) {
      queuedMessages = payload['queuedMessages'] is Map
          ? RemoteQueuedMessages.fromJson(asJsonMap(payload['queuedMessages']))
          : const RemoteQueuedMessages();
    }
    if (payload['promptPreset'] is String) {
      promptPreset = payload['promptPreset']! as String;
    }
    if (payload['promptPresets'] is List) {
      promptPresets = (payload['promptPresets'] as List)
          .whereType<String>()
          .toList(growable: false);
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
    final removedIds = payload['remove'] is List
        ? (payload['remove'] as List).whereType<String>().toSet()
        : const <String>{};
    if (removedIds.isNotEmpty && !rollingEviction) {
      rewindPoints = rewindPoints
          .where((point) => !removedIds.contains(point.blockId))
          .toList(growable: false);
    }
    if (payload['rewindPoints'] is List) {
      final incoming = (payload['rewindPoints'] as List)
          .whereType<Map>()
          .map((item) => RemoteRewindPoint.fromJson(asJsonMap(item)))
          .toList();
      final updatedBlocks = <String>{
        if (payload['blocks'] is List)
          for (final item in payload['blocks'] as List)
            if (item is Map)
              asJsonMap(item)['blockId'] is String
                  ? asJsonMap(item)['blockId']! as String
                  : '',
        ...incoming.map((point) => point.blockId),
      }..remove('');
      rewindPoints = [
        ...rewindPoints.where(
          (point) => !updatedBlocks.contains(point.blockId),
        ),
        ...incoming,
      ];
    }
    if (payload['btwTopics'] is List) {
      btwTopics = (payload['btwTopics'] as List)
          .whereType<Map>()
          .map((item) => RemoteBtwTopic.fromJson(asJsonMap(item)))
          .toList(growable: false);
    }
    if (payload['operations'] is List) {
      operations = (payload['operations'] as List)
          .whereType<Map>()
          .map((item) => RemoteOperation.fromJson(asJsonMap(item)))
          .toList(growable: false);
    }
    if (payload['removeTransients'] is List) {
      final removed = (payload['removeTransients'] as List)
          .whereType<String>()
          .toSet();
      transients = transients
          .where((event) => !removed.contains(event.id))
          .toList(growable: false);
      final currentIrc = _latestIrcTransient;
      if (currentIrc != null && removed.contains(currentIrc.id)) {
        _latestIrcTransient = null;
      }
    }
    if (payload['transients'] is List) {
      final incoming = (payload['transients'] as List)
          .whereType<Map>()
          .map((item) => RemoteTransientEvent.fromJson(asJsonMap(item)))
          .where(
            (event) =>
                event.id.isNotEmpty &&
                event.expiresAt > DateTime.now().millisecondsSinceEpoch,
          );
      final byId = {for (final event in transients) event.id: event};
      for (final event in incoming) {
        byId[event.id] = event;
      }
      final sorted = byId.values.toList(growable: false)
        ..sort((left, right) => left.createdAt.compareTo(right.createdAt));
      transients = _retainLatestIrcTransient(sorted);
      _scheduleTransientExpiry();
    } else if (payload['removeTransients'] is List) {
      _scheduleTransientExpiry();
    }
    if (payload['compactModes'] is List) {
      compactModes = (payload['compactModes'] as List)
          .whereType<String>()
          .toList(growable: false);
    }
    if (payload['branchSummaryEnabled'] is bool) {
      branchSummaryEnabled = payload['branchSummaryEnabled']! as bool;
    }
    if (payload.containsKey('goal')) {
      goal = payload['goal'] is Map
          ? RemoteGoal.fromJson(asJsonMap(payload['goal']))
          : null;
    }
    stale = false;
  }

  RemoteBlock _mergeIncomingBlockText(
    RemoteBlock previous,
    RemoteBlock incoming,
  ) {
    final textTotalBytes = incoming.textBytes;
    if (textTotalBytes != null) {
      final previousBytes =
          previous.textLengthBytes ?? utf8.encode(previous.text).length;
      if (previousBytes <= textTotalBytes &&
          (previous.text.startsWith(incoming.text) ||
              incoming.text.startsWith(previous.text))) {
        final keepPrevious = previous.text.length >= incoming.text.length;
        final text = keepPrevious ? previous.text : incoming.text;
        final textBytes = keepPrevious
            ? previousBytes
            : incoming.textLengthBytes ?? utf8.encode(text).length;
        incoming = incoming.withText(
          text,
          totalBytes: textBytes >= textTotalBytes ? null : textTotalBytes,
          valueBytes: textBytes,
        );
      }
    }

    final editableTextTotalBytes = incoming.editableTextBytes;
    if (editableTextTotalBytes != null) {
      final previousText = previous.editableText ?? previous.editableTextPrefix;
      if (previousText != null) {
        final previousBytes =
            previous.editableTextLengthBytes ??
            utf8.encode(previousText).length;
        final incomingText = incoming.editableTextPrefix ?? '';
        if (previousBytes <= editableTextTotalBytes &&
            (previousText.startsWith(incomingText) ||
                incomingText.startsWith(previousText))) {
          final keepPrevious = previousText.length >= incomingText.length;
          final text = keepPrevious ? previousText : incomingText;
          final textBytes = keepPrevious
              ? previousBytes
              : incoming.editableTextLengthBytes ?? utf8.encode(text).length;
          incoming = incoming.withEditableText(
            text,
            totalBytes: textBytes >= editableTextTotalBytes
                ? null
                : editableTextTotalBytes,
            valueBytes: textBytes,
          );
        }
      }
    }
    return incoming;
  }

  Future<void> _resync() async {
    if (resyncing || _disposed) return;
    resyncing = true;
    stale = true;
    controlOpenKnown = false;
    notifyListeners();
    try {
      if (_subscriptionAllowed) {
        await app.client?.subscribe(instance.instanceId, sessionId);
      }
    } catch (_) {
      resyncing = false;
      notifyListeners();
    }
  }

  Future<void> loadOlder() async {
    final cursor = before;
    if (loadingOlder || !hasOlder || cursor == null || stale) return;
    final client = app.client;
    if (client == null || !client.isOpen) {
      historyError = '连接已断开，无法载入更早的消息。';
      notifyListeners();
      return;
    }
    final requestId = const Uuid().v4();
    _historyRequestId = requestId;
    _historyRequestCursor = cursor;
    loadingOlder = true;
    historyError = null;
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
        _historyRequestCursor = null;
        loadingOlder = false;
        historyError = '无法载入更早的消息，请重试。';
        notifyListeners();
      }
    }
  }

  void _applyHistory(JsonMap payload) {
    if (payload['id'] != _historyRequestId) return;
    if (payload['sessionId'] != sessionId) {
      _historyRequestId = null;
      _historyRequestCursor = null;
      loadingOlder = false;
      historyError = '会话已切换；旧历史页已丢弃。';
      return;
    }
    if (branchRevision != null && payload['branchRevision'] != branchRevision) {
      _historyRequestId = null;
      _historyRequestCursor = null;
      loadingOlder = false;
      historyError = '会话分支已切换；旧历史页已丢弃。';
      return;
    }
    final requestedCursor = _historyRequestCursor;
    _historyRequestId = null;
    _historyRequestCursor = null;
    final older = (payload['blocks'] as List? ?? const [])
        .whereType<Map>()
        .map((item) => RemoteBlock.fromJson(asJsonMap(item)))
        .toList();
    final addedIds = <String>{};
    final added = older
        .where(
          (block) =>
              !_blocks.any((existing) => existing.blockId == block.blockId) &&
              addedIds.add(block.blockId),
        )
        .toList(growable: false);
    if (added.isNotEmpty) {
      _blocks.insertAll(0, added);
    }
    if (payload['rewindPoints'] is List) {
      final olderPoints = (payload['rewindPoints'] as List)
          .whereType<Map>()
          .map((item) => RemoteRewindPoint.fromJson(asJsonMap(item)))
          .toList();
      final olderBlockIds = older.map((block) => block.blockId).toSet();
      rewindPoints = [
        ...rewindPoints.where(
          (point) => !olderBlockIds.contains(point.blockId),
        ),
        ...olderPoints,
      ];
    }
    before = payload['before'] as String?;
    hasOlder = before != null;
    loadingOlder = false;
    historyError = added.isEmpty
        ? (before == requestedCursor
              ? '桌面没有返回新的历史消息；可以重试。'
              : '这一页没有新的消息，可以继续加载。')
        : null;
    for (final block in added) {
      _hydrateBlockText(block);
    }
  }

  void _hydrateBlockText(RemoteBlock block) {
    if (block.textBytes != null) {
      unawaited(ensureBlockText(block.blockId));
    }
    if (block.editableTextBytes != null) {
      unawaited(ensureBlockText(block.blockId, editableText: true));
    }
  }

  bool isBlockTextLoading(String blockId) =>
      _blockTextLoads.containsKey((sessionId, branchRevision, blockId, 'text'));

  void retryBlockText(String blockId) {
    unawaited(ensureBlockText(blockId));
    notifyListeners();
  }

  Future<void> ensureBlockText(String blockId, {bool editableText = false}) {
    final field = editableText ? 'editableText' : 'text';
    final targetSession = sessionId;
    final targetBranchRevision = branchRevision;
    final key = (targetSession, targetBranchRevision, blockId, field);
    final active = _blockTextLoads[key];
    if (active != null) return active;
    late final Future<void> load;
    load =
        _loadBlockTextWithSlot(
          blockId,
          field,
          targetSession,
          targetBranchRevision,
        ).whenComplete(() {
          if (identical(_blockTextLoads[key], load)) {
            _blockTextLoads.remove(key);
            if (!_disposed &&
                sessionId == targetSession &&
                branchRevision == targetBranchRevision) {
              notifyListeners();
            }
          }
        });
    _blockTextLoads[key] = load;
    return load;
  }

  Future<void> _loadBlockTextWithSlot(
    String blockId,
    String field,
    String targetSession,
    int? targetBranchRevision,
  ) async {
    if (!await _acquireBlockTextSlot(targetSession, targetBranchRevision)) {
      return;
    }
    try {
      await _loadBlockText(blockId, field, targetSession, targetBranchRevision);
    } finally {
      _releaseBlockTextSlot();
    }
  }

  Future<bool> _acquireBlockTextSlot(
    String targetSession,
    int? targetBranchRevision,
  ) async {
    if (_disposed ||
        sessionId != targetSession ||
        branchRevision != targetBranchRevision) {
      return false;
    }
    if (_activeBlockTextLoads < _maxConcurrentBlockTextLoads) {
      _activeBlockTextLoads++;
      return true;
    }
    final waiter = Completer<void>();
    _blockTextWaiters.add(waiter);
    await waiter.future;
    if (_disposed ||
        sessionId != targetSession ||
        branchRevision != targetBranchRevision) {
      _releaseBlockTextSlot();
      return false;
    }
    return true;
  }

  void _releaseBlockTextSlot() {
    while (_blockTextWaiters.isNotEmpty) {
      final waiter = _blockTextWaiters.removeAt(0);
      if (waiter.isCompleted) continue;
      waiter.complete();
      return;
    }
    if (_activeBlockTextLoads > 0) _activeBlockTextLoads--;
  }

  Future<void> _loadBlockText(
    String blockId,
    String field,
    String targetSession,
    int? targetBranchRevision,
  ) async {
    while (!_disposed &&
        sessionId == targetSession &&
        branchRevision == targetBranchRevision) {
      final index = _blocks.indexWhere((block) => block.blockId == blockId);
      if (index < 0) return;
      var block = _blocks[index];
      final totalBytes = field == 'text'
          ? block.textBytes
          : block.editableTextBytes;
      if (totalBytes == null) return;
      final currentText = field == 'text'
          ? block.text
          : block.editableTextPrefix ?? '';
      final offset = field == 'text'
          ? block.textLengthBytes ?? utf8.encode(currentText).length
          : block.editableTextLengthBytes ?? utf8.encode(currentText).length;
      if (offset >= totalBytes) {
        _replaceBlockText(
          index,
          block,
          field,
          currentText,
          totalBytes: null,
          textLengthBytes: offset,
        );
        return;
      }
      final client = app.client;
      if (client == null || !client.isOpen) return;
      JsonMap response;
      try {
        response = await client.requestRoute(
          instance.instanceId,
          'block_text',
          targetSession,
          fields: {
            'blockId': blockId,
            'field': field,
            'offset': offset,
            'limit': 64 * 1024,
            'branchRevision': ?targetBranchRevision,
          },
        );
      } catch (_) {
        return;
      }
      if (_disposed ||
          sessionId != targetSession ||
          branchRevision != targetBranchRevision ||
          response['type'] != 'block_text' ||
          response['sessionId'] != targetSession ||
          response['blockId'] != blockId ||
          response['field'] != field ||
          response['text'] is! String ||
          response['offset'] is! int ||
          response['totalBytes'] is! int) {
        return;
      }
      final responseOffset = response['offset']! as int;
      final responseTotalBytes = response['totalBytes']! as int;
      final responseText = response['text']! as String;
      if (responseTotalBytes < 0 ||
          responseOffset < 0 ||
          responseOffset > responseTotalBytes) {
        return;
      }
      final latestIndex = _blocks.indexWhere(
        (candidate) => candidate.blockId == blockId,
      );
      if (latestIndex < 0) return;
      block = _blocks[latestIndex];
      final latestText = field == 'text'
          ? block.text
          : block.editableTextPrefix ?? '';
      final latestOffset = field == 'text'
          ? block.textLengthBytes ?? utf8.encode(latestText).length
          : block.editableTextLengthBytes ?? utf8.encode(latestText).length;
      if (latestOffset != offset || latestText != currentText) continue;
      final latestTotalBytes = field == 'text'
          ? block.textBytes
          : block.editableTextBytes;
      if (latestTotalBytes == null ||
          (responseOffset != offset && responseOffset != 0)) {
        return;
      }
      final combined = responseOffset == 0
          ? responseText
          : '$latestText$responseText';
      final responseTextBytes = utf8.encode(responseText).length;
      final combinedBytes = responseOffset == 0
          ? responseTextBytes
          : responseOffset + responseTextBytes;
      if (combinedBytes > responseTotalBytes) return;
      // A delta may advertise more bytes while the previous chunk is in flight.
      final expectedBytes = responseTotalBytes < latestTotalBytes
          ? latestTotalBytes
          : responseTotalBytes;
      if (responseText.isEmpty && combinedBytes < expectedBytes) return;
      final complete = combinedBytes == expectedBytes;
      _replaceBlockText(
        latestIndex,
        block,
        field,
        combined,
        totalBytes: complete ? null : expectedBytes,
        textLengthBytes: combinedBytes,
      );
      if (complete) return;
    }
  }

  void _replaceBlockText(
    int index,
    RemoteBlock block,
    String field,
    String text, {
    required int? totalBytes,
    required int textLengthBytes,
  }) {
    _blocks[index] = field == 'text'
        ? block.withText(
            text,
            totalBytes: totalBytes,
            valueBytes: textLengthBytes,
          )
        : block.withEditableText(
            text,
            totalBytes: totalBytes,
            valueBytes: textLengthBytes,
          );
    notifyListeners();
  }

  Future<String> sendAction(
    JsonMap action, {
    List<String> imageTransferIds = const [],
    List<String> fileTransferIds = const [],
    bool awaitAck = false,
    String acknowledgementLabel = '操作',
  }) async {
    if (!canControl || stale || !loaded) {
      throw StateError('当前会话为只读或正在同步，请稍后再试。');
    }
    if (action['kind'] == 'new_session' && rights?.grant?.source == 'open') {
      throw StateError('开放会话授予的控制权仅适用于当前会话。');
    }
    final client = app.client;
    if (client == null || !client.isOpen) {
      throw StateError('连接已断开，请重新连接后再试。');
    }
    final targetSession = sessionId;
    final id = const Uuid().v4();
    _actionTargets[id] = targetSession;
    final ack = awaitAck ? Completer<JsonMap>() : null;
    if (ack != null) _actionAcks[id] = ack;
    if (imageTransferIds.isNotEmpty || fileTransferIds.isNotEmpty) {
      _actionTransfers[id] = _ActionTransfers(
        images: List.unmodifiable(imageTransferIds),
        files: List.unmodifiable(fileTransferIds),
      );
    }
    actionStates[id] = '正在等待电脑确认…';
    notifyListeners();
    var submitted = false;
    try {
      await client.sendAction(
        instance.instanceId,
        targetSession,
        action,
        id: id,
      );
      submitted = true;
      if (ack != null) {
        final result = await ack.future.timeout(
          const Duration(seconds: 20),
          onTimeout: () => throw RemoteActionUnconfirmed(
            id,
            '电脑未确认此$acknowledgementLabel；草稿已保留，没有重试。',
          ),
        );
        if (result['accepted'] != true) {
          final unsupportedGoalAction =
              action['kind'] == 'goal' &&
              (result['code'] == 'invalid_request' ||
                  result['code'] == 'invalid_payload');
          throw StateError(
            unsupportedGoalAction
                ? '电脑上的 OMP 版本不支持目标操作，请更新后重试。'
                : '${result['message'] ?? '电脑未接受此$acknowledgementLabel；草稿已保留。'}',
          );
        }
      }
    } catch (_) {
      _actionAcks.remove(id);
      var outcomeUnknown = false;
      if (!submitted && _actionTargets[id] == targetSession) {
        _actionTargets.remove(id);
        final transfers = _actionTransfers.remove(id);
        _recoveryNeeded.remove(id);
        _recoveryQueryIds.remove(id);
        _recoveringActionIds.remove(id);
        actionStates[id] = '发送失败；没有重试';
        if (transfers != null) unawaited(_cancelTransfers(transfers));
      } else if (submitted && _actionTargets[id] == targetSession) {
        final currentClient = app.client;
        final disconnected = currentClient == null || !currentClient.isOpen;
        if (disconnected) {
          _recoveryNeeded.add(id);
          actionStates[id] = '正在恢复电脑确认…';
          outcomeUnknown = true;
        } else {
          actionStates[id] = '操作结果未知；没有重试，请到桌面确认';
          outcomeUnknown = true;
        }
      }
      notifyListeners();
      if (outcomeUnknown) {
        throw RemoteActionUnconfirmed(
          id,
          '电脑未确认此$acknowledgementLabel；草稿已保留，没有重试。',
        );
      }
      rethrow;
    }
    return id;
  }

  Future<void> setGlobalFastMode(bool enabled) async {
    if (!isOwner) {
      throw StateError('只有电脑所有者可以更改 Global Fast。');
    }
    await sendAction(
      {'kind': 'global_fast', 'enabled': enabled},
      awaitAck: true,
      acknowledgementLabel: 'Global Fast',
    );
  }

  Future<void> toggleGlobalFastMode() async {
    if (!isOwner) {
      throw StateError('只有电脑所有者可以更改 Global Fast。');
    }
    await sendAction(
      {'kind': 'global_fast'},
      awaitAck: true,
      acknowledgementLabel: 'Global Fast',
    );
  }

  void _scheduleTransientExpiry() {
    _transientExpiryTimer?.cancel();
    _transientExpiryTimer = null;
    if (transients.isEmpty || _disposed) return;
    final now = DateTime.now().millisecondsSinceEpoch;
    final nextExpiry = transients
        .map((event) => event.expiresAt)
        .reduce((left, right) => left < right ? left : right);
    _transientExpiryTimer = Timer(
      Duration(milliseconds: (nextExpiry - now).clamp(1, 1 << 30)),
      () {
        if (_disposed) return;
        final now = DateTime.now().millisecondsSinceEpoch;
        transients = transients
            .where((event) => event.expiresAt > now)
            .toList(growable: false);
        final latestIrc = _latestIrcTransient;
        if (latestIrc != null && latestIrc.expiresAt <= now) {
          _latestIrcTransient = null;
        }
        _scheduleTransientExpiry();
        notifyListeners();
      },
    );
  }

  List<RemoteTransientEvent> _retainLatestIrcTransient(
    Iterable<RemoteTransientEvent> events,
  ) {
    final retained = <RemoteTransientEvent>[];
    RemoteTransientEvent? latestIrc;
    for (final event in events) {
      if (event.kind == 'irc' &&
          (event.direction == 'incoming' || event.direction == 'relay')) {
        if (latestIrc == null || event.createdAt >= latestIrc.createdAt) {
          latestIrc = event;
        }
      } else {
        retained.add(event);
      }
    }
    _latestIrcTransient = latestIrc;
    if (latestIrc != null) retained.add(latestIrc);
    return retained;
  }

  void _failActionAcks(String message) {
    for (final ack in _actionAcks.values) {
      if (!ack.isCompleted) {
        ack.complete({'accepted': false, 'message': message});
      }
    }
    _actionAcks.clear();
  }

  void _clearRecoveryQuery() {
    _recoveryQueryIds.clear();
    _recoveryQueryClient = null;
    _recoveryRequestId = null;
  }

  void _clearRecoveryState() {
    _recoveryNeeded.clear();
    _recoveringActionIds.clear();
    _clearRecoveryQuery();
  }

  Future<void> _waitForBtwTopic(String operationId) async {
    final targetSession = sessionId;
    final result = Completer<void>();
    void inspect() {
      if (result.isCompleted) return;
      if (_disposed || sessionId != targetSession) {
        result.completeError(StateError('会话已切换，顺便问草稿已保留。'));
        return;
      }
      final operation = operations
          .where((item) => item.operationId == operationId)
          .firstOrNull;
      if (operation == null) return;
      final topicId = operation.result?['topicId'];
      if (topicId is String && topicId.isNotEmpty) {
        result.complete();
      } else if (operation.state == 'failed' ||
          operation.state == 'cancelled' ||
          operation.state == 'complete') {
        result.completeError(
          StateError(operation.message ?? '顺便问未能创建话题；草稿已保留。'),
        );
      }
    }

    addListener(inspect);
    final timer = Timer(const Duration(seconds: 20), () {
      if (!result.isCompleted) {
        result.completeError(StateError('顺便问尚未确认创建话题；草稿已保留，没有重试。'));
      }
    });
    try {
      inspect();
      await result.future;
    } finally {
      timer.cancel();
      removeListener(inspect);
    }
  }

  Future<String> askBtw(
    String question, {
    String? topicId,
    List<String> imageTransferIds = const [],
  }) async {
    final text = question.trim();
    if (text.isEmpty) throw StateError('先输入要顺便问的问题。');
    final operationId = const Uuid().v4();
    await sendAction(
      {
        'kind': 'btw',
        'operation': topicId == null ? 'ask' : 'follow_up',
        'operationId': operationId,
        'topicId': ?topicId,
        'question': text,
        if (imageTransferIds.isNotEmpty)
          'images': imageTransferIds
              .map((transferId) => {'transferId': transferId})
              .toList(growable: false),
      },
      imageTransferIds: imageTransferIds,
      awaitAck: true,
      acknowledgementLabel: '顺便问',
    );
    await _waitForBtwTopic(operationId);
    return operationId;
  }

  Future<String> cancelBtw(String topicId) async {
    final operationId = const Uuid().v4();
    await sendAction({
      'kind': 'btw',
      'operation': 'cancel',
      'operationId': operationId,
      'topicId': topicId,
    });
    return operationId;
  }

  Future<String> compact({String? mode, String? focus}) async {
    final normalizedMode = mode?.trim();
    if (normalizedMode != null &&
        normalizedMode.isNotEmpty &&
        !compactModes.contains(normalizedMode)) {
      throw StateError('当前电脑没有提供这种压缩方式。');
    }
    final normalizedFocus = focus?.trim();
    final operationId = const Uuid().v4();
    await sendAction({
      'kind': 'compact',
      'operationId': operationId,
      if (normalizedMode != null && normalizedMode.isNotEmpty)
        'mode': normalizedMode,
      if (normalizedFocus != null && normalizedFocus.isNotEmpty)
        'focus': normalizedFocus,
    });
    return operationId;
  }

  Future<String> rewind(RemoteRewindPoint point, {bool? summarize}) async {
    if (!point.navigable) {
      throw StateError(point.reason ?? '此消息尚不能作为回退目标。');
    }
    final currentTarget = rewindPoints.where(
      (value) =>
          value.blockId == point.blockId && value.pointId == point.pointId,
    );
    if (stale || currentTarget.length != 1 || !currentTarget.single.navigable) {
      throw StateError('回退目标已变化，请重新长按目标消息后再试。');
    }
    if (branchSummaryEnabled == true && summarize == null) {
      throw StateError('请先选择是否生成分支摘要。');
    }
    if (summarize == true && branchSummaryEnabled != true) {
      throw StateError('此会话未启用分支摘要。');
    }
    final operationId = const Uuid().v4();
    final previousBranchRevision = branchRevision;
    await sendAction(
      {
        'kind': 'rewind',
        'operation': 'select',
        'operationId': operationId,
        'blockId': point.blockId,
        'pointId': point.pointId,
        'confirmed': true,
        if (branchSummaryEnabled == true) 'summarize': summarize,
      },
      awaitAck: true,
      acknowledgementLabel: '回退',
    );
    await _waitForRewindCompletion(operationId, previousBranchRevision);
    return operationId;
  }

  Future<String> loadRewindTree({String? before}) async {
    final operationId = const Uuid().v4();
    await sendAction({
      'kind': 'rewind',
      'operation': 'tree',
      'operationId': operationId,
      if (before != null && before.isNotEmpty) 'before': before,
    });
    return operationId;
  }

  Future<String> selectRewindTreeNode(String pointId, {bool? summarize}) async {
    if (pointId.isEmpty) throw StateError('回退目标无效，请重新选择。');
    if (stale || !loaded) {
      throw StateError('会话正在同步，请重新选择回退目标。');
    }
    if (branchSummaryEnabled == true && summarize == null) {
      throw StateError('请先选择是否生成分支摘要。');
    }
    if (summarize == true && branchSummaryEnabled != true) {
      throw StateError('此会话未启用分支摘要。');
    }
    final operationId = const Uuid().v4();
    final previousBranchRevision = branchRevision;
    await sendAction(
      {
        'kind': 'rewind',
        'operation': 'select',
        'operationId': operationId,
        'pointId': pointId,
        'confirmed': true,
        if (branchSummaryEnabled == true) 'summarize': summarize,
      },
      awaitAck: true,
      acknowledgementLabel: '回退',
    );
    await _waitForRewindCompletion(operationId, previousBranchRevision);
    return operationId;
  }

  Future<void> _waitForRewindCompletion(
    String operationId,
    int? previousBranchRevision,
  ) async {
    final targetSession = sessionId;
    final result = Completer<void>();
    void inspect() {
      if (result.isCompleted) return;
      if (_disposed || sessionId != targetSession) {
        result.completeError(StateError('会话已切换，回退结果未同步。'));
        return;
      }
      final operation = operations
          .where((item) => item.operationId == operationId)
          .firstOrNull;
      if (operation == null) return;
      if (operation.state == 'failed' ||
          operation.state == 'cancelled' ||
          operation.state == 'interrupted') {
        result.completeError(StateError(operation.message ?? '回退未完成，手机草稿已保留。'));
        return;
      }
      if (operation.state == 'complete' &&
          !stale &&
          branchRevision != previousBranchRevision) {
        result.complete();
      }
    }

    addListener(inspect);
    final timer = Timer(const Duration(seconds: 20), () {
      if (!result.isCompleted) {
        result.completeError(StateError('回退尚未完成同步；手机草稿已保留，请确认桌面会话状态。'));
      }
    });
    try {
      inspect();
      await result.future;
    } finally {
      timer.cancel();
      removeListener(inspect);
    }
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

  Future<void> setControlOpen(bool open) async {
    if (stale || !loaded || !isOwner || !controlOpenKnown) {
      throw StateError('会话状态尚未确认，暂时不能更改开放状态。');
    }
    if (controlOpenPending) {
      throw StateError('开放状态正在更新，请稍后再试。');
    }
    if (controlOpen == open) return;
    final client = app.client;
    if (client == null || !client.isOpen) {
      throw StateError('连接已断开，请重新连接后再试。');
    }
    final targetSession = sessionId;
    controlOpenPending = true;
    notifyListeners();
    try {
      final response = await client.requestRoute(
        instance.instanceId,
        'control_open',
        targetSession,
        fields: {'open': open},
      );
      if (response['type'] == 'error') {
        throw RemoteProtocolException(
          '${response['code'] ?? 'control_open_failed'}',
          '${response['message'] ?? '无法更改会话开放状态。'}',
        );
      }
      if (response['type'] != 'ack' || response['accepted'] != true) {
        final message = response['message'];
        throw StateError(message is String ? message : '桌面未接受会话开放状态更改。');
      }
      if (_disposed || sessionId != targetSession) {
        throw StateError('会话已切换，开放状态未更新。');
      }
      controlOpen = open;
      controlOpenKnown = true;
    } finally {
      if (!_disposed && sessionId == targetSession) {
        controlOpenPending = false;
        notifyListeners();
      }
    }
  }

  Future<void> setImagineMode(bool enabled) async {
    if (!isOwner) {
      throw StateError('只有电脑所有者可以切换 Imagine。');
    }
    if (stale || !loaded || !canControl) {
      throw StateError('会话当前不可操作，请同步或申请控制权后再试。');
    }
    if (imagineModeEnabled == null) {
      throw StateError('当前桌面版本未提供想象模式操作。');
    }
    if (imagineModeEnabled == enabled) return;
    await sendAction(
      {'kind': 'set_imagine', 'enabled': enabled},
      awaitAck: true,
      acknowledgementLabel: '想象模式',
    );
  }

  Future<RemoteProjectFilesPage> listProjectFiles(
    String path, {
    String? cursor,
  }) async {
    if (stale || !loaded || !canControl) {
      throw StateError('会话当前不可浏览项目文件，请同步或申请控制权后再试。');
    }
    if (!_isSafeProjectPath(path, allowParent: isOwner)) {
      throw const FormatException('项目文件路径无效。');
    }
    if (cursor != null && (cursor.isEmpty || cursor.length > 256)) {
      throw const FormatException('项目文件分页游标无效。');
    }
    final client = app.client;
    if (client == null || !client.isOpen) {
      throw StateError('连接已断开，项目文件暂不可用。');
    }
    final targetSession = sessionId;
    final response = await client.requestRoute(
      instance.instanceId,
      'project_files',
      targetSession,
      fields: {'path': path, 'cursor': ?cursor},
    );
    if (_disposed || sessionId != targetSession) {
      throw StateError('会话已切换，项目文件列表已丢弃。');
    }
    if (response['type'] == 'error') {
      throw RemoteProtocolException(
        '${response['code'] ?? 'project_files_failed'}',
        '${response['message'] ?? '无法读取项目文件列表。'}',
      );
    }
    if (response['type'] != 'project_files_result' ||
        response['sessionId'] != targetSession ||
        response['path'] != path ||
        response['entries'] is! List) {
      throw const RemoteProtocolException(
        'invalid_project_files_response',
        '电脑返回的项目文件列表无效。',
      );
    }
    if (stale || !canControl) {
      throw StateError('会话权限已变化，项目文件列表已丢弃。');
    }
    final entries = <RemoteProjectFile>[];
    for (final item in response['entries']! as List) {
      if (item is! Map) {
        throw const RemoteProtocolException(
          'invalid_project_files_response',
          '电脑返回的项目文件列表无效。',
        );
      }
      final entry = RemoteProjectFile.fromJson(asJsonMap(item));
      final entryPath = path.isEmpty ? entry.name : '$path/${entry.name}';
      if (!_isSafeProjectSegment(entry.name, allowParent: isOwner) ||
          !_isSafeProjectPath(entryPath, allowParent: isOwner)) {
        continue;
      }
      entries.add(entry);
    }
    final rawCursor = response['nextCursor'];
    if (rawCursor != null &&
        (rawCursor is! String || rawCursor.isEmpty || rawCursor.length > 256)) {
      throw const RemoteProtocolException(
        'invalid_project_files_response',
        '电脑返回的项目文件分页游标无效。',
      );
    }
    return RemoteProjectFilesPage(
      path: path,
      entries: entries,
      nextCursor: rawCursor as String?,
    );
  }

  Future<List<RemoteResumeSession>> listResumableSessions() async {
    if (!isOwner) {
      throw StateError('只有电脑所有者可以查看已保存会话。');
    }
    if (stale || !loaded) {
      throw StateError('会话正在同步，请稍后再查看已保存会话。');
    }
    final client = app.client;
    if (client == null || !client.isOpen) {
      throw StateError('连接已断开，已保存会话暂不可用。');
    }
    final targetSession = sessionId;
    final sessionsById = <String, RemoteResumeSession>{};
    String? cursor;
    final cursors = <String>{};
    while (true) {
      final response = await client.requestRoute(
        instance.instanceId,
        'resume_sessions',
        targetSession,
        fields: {'cursor': ?cursor},
      );
      if (_disposed || sessionId != targetSession) {
        throw StateError('会话已切换，已保存会话列表已丢弃。');
      }
      if (response['type'] == 'error') {
        throw RemoteProtocolException(
          '${response['code'] ?? 'resume_unavailable'}',
          '${response['message'] ?? '无法读取已保存会话。'}',
        );
      }
      if (response['type'] != 'resume_sessions' ||
          response['sessionId'] != targetSession ||
          response['sessions'] is! List) {
        throw const RemoteProtocolException(
          'invalid_resume_sessions_response',
          '电脑返回的已保存会话列表无效。',
        );
      }
      for (final item in response['sessions']! as List) {
        if (item is! Map ||
            item.keys.any(
              (key) =>
                  key is! String ||
                  !const {'id', 'modifiedAt', 'title', 'preview'}.contains(key),
            )) {
          throw const RemoteProtocolException(
            'invalid_resume_sessions_response',
            '电脑返回的会话信息无效。',
          );
        }
        final session = RemoteResumeSession.fromJson(asJsonMap(item));
        if (session.id.isEmpty || session.modifiedAt <= 0) {
          throw const RemoteProtocolException(
            'invalid_resume_sessions_response',
            '电脑返回的会话信息无效。',
          );
        }
        sessionsById.putIfAbsent(session.id, () => session);
      }
      final rawCursor = response['nextCursor'];
      if (rawCursor == null) break;
      if (rawCursor is! String ||
          !RegExp(r'^\d{1,16}$').hasMatch(rawCursor) ||
          rawCursor == cursor ||
          !cursors.add(rawCursor)) {
        throw const RemoteProtocolException(
          'invalid_resume_sessions_response',
          '电脑返回的会话分页游标无效。',
        );
      }
      cursor = rawCursor;
    }
    return List.unmodifiable(sessionsById.values);
  }

  Future<void> resumeSession(String targetSessionId) async {
    if (!isOwner) {
      throw StateError('只有电脑所有者可以恢复已保存会话。');
    }
    if (stale || !loaded) {
      throw StateError('会话正在同步，暂时不能恢复。');
    }
    if (status?.state != InstanceState.idle) {
      throw StateError('电脑当前会话正在工作或等待回复，请空闲后再恢复。');
    }
    if (targetSessionId.isEmpty || targetSessionId.length > 256) {
      throw const FormatException('会话标识无效。');
    }
    final client = app.client;
    if (client == null || !client.isOpen) {
      throw StateError('连接已断开，暂时不能恢复会话。');
    }
    final expectedSessionId = sessionId;
    final response = await client.requestRoute(
      instance.instanceId,
      'resume_session',
      expectedSessionId,
      fields: {'targetSessionId': targetSessionId},
    );
    if (response['type'] == 'error') {
      throw RemoteProtocolException(
        '${response['code'] ?? 'resume_failed'}',
        '${response['message'] ?? '电脑无法恢复此会话。'}',
      );
    }
    if (response['type'] != 'ack') {
      throw const RemoteProtocolException(
        'invalid_resume_response',
        '电脑返回的恢复结果无效。',
      );
    }
    if (response['accepted'] != true) {
      final code = response['code'];
      throw StateError(
        code == 'session_busy' ? '电脑当前会话正在工作或等待回复，请空闲后再恢复。' : '电脑未能恢复此会话。',
      );
    }
  }

  bool _isSafeProjectPath(String path, {bool allowParent = false}) {
    if (path.isEmpty) return true;
    if (path.length > 4096 ||
        path.startsWith('/') ||
        path.contains('\u0000') ||
        (path.contains('"') && path.contains("'"))) {
      return false;
    }
    return path
        .split('/')
        .every(
          (segment) => _isSafeProjectSegment(segment, allowParent: allowParent),
        );
  }

  bool _isSafeProjectSegment(String name, {bool allowParent = false}) =>
      name.isNotEmpty &&
      name != '.' &&
      (allowParent || name != '..') &&
      !name.contains('/') &&
      !(name.contains('"') && name.contains("'")) &&
      !name.contains('\u0000');

  Future<void> refreshOptions() async {
    if (optionsRefreshing || _disposed || !_subscriptionAllowed) return;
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
  }) async {
    final client = app.client;
    if (client == null || !client.isOpen) {
      throw StateError('连接已断开，无法载入图片。');
    }
    if (instanceUnavailable) {
      throw StateError('实例已离线，无法载入图片。');
    }
    final targetSession = sessionId;
    final targetBranchRevision = branchRevision;
    return ImageTransferClient(client).download(
      instanceId: instance.instanceId,
      sessionId: targetSession,
      attachmentId: attachmentId,
      // Content resync does not invalidate attachments; a branch change does.
      isCurrent: () =>
          !_disposed &&
          !instanceUnavailable &&
          identical(app.client, client) &&
          client.isOpen &&
          sessionId == targetSession &&
          branchRevision == targetBranchRevision,
      onProgress: onProgress,
    );
  }

  Future<LocalFileDownload> fetchLocalFile(String path) async {
    final client = app.client;
    if (!isOwner) {
      throw const FileDownloadException('只有电脑所有者可以下载电脑上的本地文件。');
    }
    if (client == null || !client.isOpen) {
      throw const FileDownloadException('连接已断开，无法下载文件。');
    }
    if (instanceUnavailable) {
      throw const FileDownloadException('实例已离线，无法下载文件。');
    }
    final targetSession = sessionId;
    final targetBranchRevision = branchRevision;
    return FileDownloadClient(client).download(
      instanceId: instance.instanceId,
      sessionId: targetSession,
      path: path,
      isCurrent: () =>
          !_disposed &&
          !instanceUnavailable &&
          identical(app.client, client) &&
          client.isOpen &&
          isOwner &&
          sessionId == targetSession &&
          branchRevision == targetBranchRevision,
    );
  }

  Future<void> _cancelPendingTransfers() async {
    final transfers = _actionTransfers.values.toList();
    _actionTransfers.clear();
    for (final transfer in transfers) {
      await _cancelTransfers(transfer);
    }
  }

  Future<void> _cancelTransfers(_ActionTransfers transfers) async {
    final client = app.client;
    if (client == null || !client.isOpen) return;
    final imageTransfers = ImageTransferClient(client);
    final fileTransfers = FileTransferClient(client);
    for (final transferId in transfers.images) {
      await imageTransfers.cancel(
        instanceId: instance.instanceId,
        sessionId: sessionId,
        transferId: transferId,
        quiet: true,
      );
    }
    for (final transferId in transfers.files) {
      await fileTransfers.cancel(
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
    fastModeActive.dispose();
    _failActionAcks('会话页面已关闭；操作结果未知。');
    _transientExpiryTimer?.cancel();
    _actionTransfers.clear();
    _blockTextLoads.clear();
    for (final waiter in _blockTextWaiters) {
      if (!waiter.isCompleted) waiter.complete();
    }
    _blockTextWaiters.clear();
    _blocks.clear();
    _projectionBlockIds.clear();
    rewindPoints = const [];
    transients = const [];
    snapshot = null;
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
