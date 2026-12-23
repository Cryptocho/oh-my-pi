import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:omp_remote/remote/app_state.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/remote/remote_client.dart';
import 'package:omp_remote/remote/session_controller.dart';

void main() {
  test('remote projections track exact rewind targets and replace owner-private state', () async {
    final client = _FakeRemoteClient();
    final app = _FakeRemoteAppState(client);
    const instance = RemoteInstance(
      instanceId: 'instance-a',
      computerId: 'computer-a',
      computerLabel: 'Loopback desktop',
      ownerId: 'owner-a',
      ownerName: 'Test owner',
      online: true,
      status: InstanceStatus(
        sessionId: 'session-a',
        project: '/project',
        title: 'Loopback session',
        state: InstanceState.idle,
      ),
    );
    final controller = SessionController(
      app: app,
      instance: instance,
      sessionId: 'session-a',
    );
    try {
      await controller.start();
      client.emit({
        'type': 'delivery',
        'instanceId': instance.instanceId,
        'payload': {
          'type': 'snapshot',
          'sessionId': 'session-a',
          'seq': 0,
          'blocks': [
            {'blockId': 'b1', 'kind': 'assistant', 'text': '第一条'},
          ],
          'rights': {'mode': 'owner'},
          'agents': [
            {
              'id': 'agent-1',
              'title': 'MobileUI',
              'status': 'running',
              'activity': '整理移动端 UI',
            },
            {'id': 'agent-2', 'title': '旧任务', 'status': 'idle'},
          ],
          'status': instance.status.toJson(),
          'models': ['model-a'],
          'efforts': ['low'],
          'rewindPoints': [
            {
              'blockId': 'b1',
              'pointId': 'point-a',
              'preview': '第一条',
              'targetKind': 'assistant',
              'navigable': true,
            },
          ],
          'btwTopics': [
            {'topicId': 'topic-a', 'status': 'complete', 'turns': []},
          ],
          'operations': [
            {
              'operationId': 'operation-a',
              'kind': 'compact',
              'state': 'running',
            },
          ],
          'compactModes': ['remote'],
          'branchSummaryEnabled': true,
          'transients': [
            {
              'id': 'irc-a',
              'kind': 'irc',
              'direction': 'incoming',
              'text': '请留意 CI 结果',
              'originLabel': '小林',
              'recipientLabel': '主会话',
              'createdAt': DateTime.now().millisecondsSinceEpoch,
              'expiresAt': DateTime.now().millisecondsSinceEpoch + 10000,
            },
          ],
        },
      });
      expect(controller.rewindPointsFor('b1').single.pointId, 'point-a');
      expect(controller.btwTopics.single.topicId, 'topic-a');
      expect(controller.operations.single.state, 'running');
      expect(controller.compactModes, ['remote']);
      expect(controller.branchSummaryEnabled, isTrue);
      expect(controller.activeAgents.map((agent) => agent.title), ['MobileUI']);
      expect(controller.transients.single.originLabel, '小林');

      client.emit({
        'type': 'delivery',
        'instanceId': instance.instanceId,
        'payload': {
          'type': 'delta',
          'sessionId': 'session-a',
          'seq': 1,
          'blocks': [
            {'blockId': 'b1', 'kind': 'assistant', 'text': '第一条修订'},
          ],
          'status': {...instance.status.toJson(), 'model': 'provider/model-b'},
          'models': ['model-b'],
          'efforts': [],
          'agents': [
            {'id': 'agent-1', 'title': 'MobileUI', 'status': 'idle'},
          ],
          'rewindPoints': [
            {
              'blockId': 'b1',
              'pointId': 'point-b',
              'preview': '第一条修订',
              'targetKind': 'assistant',
              'navigable': true,
            },
          ],
          'btwTopics': [],
          'operations': [],
          'compactModes': [],
          'branchSummaryEnabled': false,
          'removeTransients': ['irc-a'],
          'transients': [
            {
              'id': 'irc-b',
              'kind': 'irc',
              'direction': 'relay',
              'text': '继续检查测试',
              'originLabel': 'Agent 1',
              'recipientLabel': 'Agent 2',
              'createdAt': DateTime.now().millisecondsSinceEpoch,
              'expiresAt': DateTime.now().millisecondsSinceEpoch + 10000,
            },
          ],
        },
      });
      expect(controller.rewindPointsFor('b1').single.pointId, 'point-b');
      expect(controller.btwTopics, isEmpty);
      expect(controller.operations, isEmpty);
      expect(controller.compactModes, isEmpty);
      expect(controller.branchSummaryEnabled, isFalse);
      expect(controller.activeAgents, isEmpty);
      expect(controller.transients.single.id, 'irc-b');
      expect(controller.transients.single.direction, 'relay');
      expect(controller.models, ['model-b']);
      expect(controller.efforts, isEmpty);
      expect(client.subscribeCount, 1);

      client.emit({
        'type': 'delivery',
        'instanceId': instance.instanceId,
        'payload': {
          'type': 'delta',
          'sessionId': 'session-a',
          'seq': 2,
          'remove': ['b1'],
        },
      });
      expect(controller.rewindPoints, isEmpty);
    } finally {
      controller.dispose();
      await client.close();
      app.dispose();
    }
  });

  test('typed remote operations remain structured and fail closed', () async {
    final client = _FakeRemoteClient();
    client.autoAcceptActions = true;
    final app = _FakeRemoteAppState(client);
    const instance = RemoteInstance(
      instanceId: 'instance-a',
      computerId: 'computer-a',
      computerLabel: 'Loopback desktop',
      ownerId: 'owner-a',
      ownerName: 'Test owner',
      online: true,
      status: InstanceStatus(
        sessionId: 'session-a',
        project: '/project',
        title: 'Loopback session',
        state: InstanceState.idle,
      ),
    );
    final controller = SessionController(
      app: app,
      instance: instance,
      sessionId: 'session-a',
    );
    try {
      await controller.start();
      client.emit({
        'type': 'delivery',
        'instanceId': instance.instanceId,
        'payload': {
          'type': 'snapshot',
          'sessionId': 'session-a',
          'seq': 0,
          'blocks': [
            {'blockId': 'b1', 'kind': 'assistant', 'text': '结果'},
          ],
          'rights': {'mode': 'control'},
          'status': instance.status.toJson(),
          'rewindPoints': [
            {
              'blockId': 'b1',
              'pointId': 'point-a',
              'preview': '结果',
              'targetKind': 'assistant',
              'navigable': true,
            },
          ],
          'compactModes': ['remote'],
          'branchSummaryEnabled': true,
        },
      });

      final btwOperation = await controller.askBtw(
        '  解释这段代码  ',
        imageTransferIds: ['transfer-0'],
      );
      final compactOperation = await controller.compact(
        mode: 'remote',
        focus: '保留 API 约定',
      );
      final rewindOperation = await controller.rewind(
        controller.rewindPoints.single,
        summarize: false,
      );
      await controller.loadRewindTree(before: 'older-point');
      await controller.selectRewindTreeNode('tree-point', summarize: false);
      final actions = client.sentActions
          .map((item) => asJsonMap(item['action']))
          .toList();
      expect(actions[0], {
        'kind': 'btw',
        'operation': 'ask',
        'operationId': btwOperation,
        'question': '解释这段代码',
        'images': [
          {'transferId': 'transfer-0'},
        ],
      });
      expect(actions[1], {
        'kind': 'compact',
        'operationId': compactOperation,
        'mode': 'remote',
        'focus': '保留 API 约定',
      });
      expect(actions[2], {
        'kind': 'rewind',
        'operation': 'select',
        'operationId': rewindOperation,
        'blockId': 'b1',
        'pointId': 'point-a',
        'confirmed': true,
        'summarize': false,
      });
      expect(actions[3], {
        'kind': 'rewind',
        'operation': 'tree',
        'before': 'older-point',
        'operationId': actions[3]['operationId'],
      });
      expect(actions[3]['operationId'], isA<String>());
      expect(actions[4], {
        'kind': 'rewind',
        'operation': 'select',
        'pointId': 'tree-point',
        'confirmed': true,
        'summarize': false,
        'operationId': actions[4]['operationId'],
      });
      expect(actions[4]['operationId'], isA<String>());

      await expectLater(
        controller.compact(mode: 'not-advertised'),
        throwsA(isA<StateError>()),
      );
      await expectLater(
        controller.rewind(
          const RemoteRewindPoint(
            blockId: 'b1',
            pointId: 'transient',
            preview: '未保存',
            targetKind: 'assistant',
            navigable: false,
          ),
          summarize: false,
        ),
        throwsA(isA<StateError>()),
      );
      expect(client.sentActions, hasLength(5));
    } finally {
      controller.dispose();
      await client.close();
      app.dispose();
    }
  });

  test('same-session branch snapshot clears paged history and ignores late older-page replies', () async {
    for (final rights in ['owner', 'read']) {
      final client = _FakeRemoteClient();
      final app = _FakeRemoteAppState(client);
      const instance = RemoteInstance(
        instanceId: 'instance-a',
        computerId: 'computer-a',
        computerLabel: 'Loopback desktop',
        ownerId: 'owner-a',
        ownerName: 'Test owner',
        online: true,
        status: InstanceStatus(
          sessionId: 'session-a',
          project: '/project',
          title: 'Loopback session',
          state: InstanceState.idle,
        ),
      );
      final controller = SessionController(
        app: app,
        instance: instance,
        sessionId: 'session-a',
      );
      try {
        await controller.start();
        client.emit({
          'type': 'delivery',
          'instanceId': instance.instanceId,
          'payload': {
            'type': 'snapshot',
            'sessionId': 'session-a',
            'seq': 1,
            'branchRevision': 1,
            'blocks': [
              {'blockId': 'current-old', 'kind': 'assistant', 'text': '旧分支'},
            ],
            'rewindPoints': [
              {
                'blockId': 'current-old',
                'pointId': 'current-point',
                'preview': '旧分支',
                'targetKind': 'assistant',
                'navigable': true,
              },
            ],
            'before': 'old-cursor',
            'rights': {'mode': rights},
            'status': instance.status.toJson(),
          },
        });
        await controller.loadOlder();
        final historyId = client.requests['history']!;
        expect(controller.loadingOlder, isTrue);
        if (rights == 'owner') {
          await controller.selectRewindTreeNode('tree-target');
          final rewindId = client.sentActions.single['id']! as String;
          client.emit(
            _delivery(instance.instanceId, {
              'type': 'ack',
              'id': rewindId,
              'accepted': true,
              'message': '已接受',
            }),
          );
        }

        client.emit({
          'type': 'delivery',
          'instanceId': instance.instanceId,
          'payload': {
            'type': 'snapshot',
            'sessionId': 'session-a',
            'seq': 3,
            'branchRevision': 2,
            'blocks': [
              {'blockId': 'branch-new', 'kind': 'assistant', 'text': '新分支'},
            ],
            'rights': {'mode': rights},
            'status': instance.status.toJson(),
            'rewindPoints': [],
          },
        });
        expect(controller.blocks.map((block) => block.blockId), ['branch-new']);
        expect(controller.loadingOlder, isFalse);
        expect(controller.hasOlder, isFalse);

        client.emit(
          _delivery(instance.instanceId, {
            'type': 'history',
            'id': historyId,
            'sessionId': 'session-a',
            'branchRevision': 1,
            'blocks': [
              {'blockId': 'late-old-page', 'kind': 'user', 'text': '旧页迟到'},
            ],
            'before': null,
          }),
        );
        expect(controller.blocks.map((block) => block.blockId), ['branch-new']);
      } finally {
        controller.dispose();
        await client.close();
        app.dispose();
      }
    }
  });

  test(
    'action status only follows a correlated current-session response',
    () async {
      final client = _FakeRemoteClient();
      final app = _FakeRemoteAppState(client);
      const instance = RemoteInstance(
        instanceId: 'instance-a',
        computerId: 'computer-a',
        computerLabel: 'Loopback desktop',
        ownerId: 'owner-a',
        ownerName: 'Test owner',
        online: true,
        status: InstanceStatus(
          sessionId: 'session-a',
          project: '/project',
          title: 'Loopback session',
          state: InstanceState.idle,
        ),
      );
      final controller = SessionController(
        app: app,
        instance: instance,
        sessionId: 'session-a',
      );
      try {
        await controller.start();
        client.emit(_snapshot(instance.instanceId, 'session-a'));
        expect(controller.loaded, isTrue);
        expect(controller.canControl, isTrue);

        final rejectedId = await controller.sendAction({
          'kind': 'send',
          'text': '固定口令',
        });
        client.emit(
          _delivery(instance.instanceId, {
            'type': 'ack',
            'id': rejectedId,
            'accepted': false,
            'message': 'The desktop could not apply this action',
          }),
        );
        expect(
          controller.actionStates[rejectedId],
          'The desktop could not apply this action',
        );

        client.emit({
          'v': 1,
          'type': 'error',
          'id': 'unrelated-id',
          'message': 'The desktop could not apply this action',
        });
        expect(controller.actionStates.containsKey('unrelated-id'), isFalse);
        expect(
          controller.actionStates[rejectedId],
          'The desktop could not apply this action',
        );

        final pendingId = await controller.sendAction({
          'kind': 'send',
          'text': 'session-a pending',
        });
        client.emit(_snapshot(instance.instanceId, 'session-b'));
        expect(controller.sessionId, 'session-b');
        expect(controller.actionStates, isEmpty);

        client.emit(
          _delivery(instance.instanceId, {
            'type': 'error',
            'id': pendingId,
            'message': 'stale session error',
          }),
        );
        client.emit(
          _delivery(instance.instanceId, {
            'type': 'ack',
            'id': pendingId,
            'accepted': false,
            'message': 'stale session ack',
          }),
        );
        expect(controller.actionStates, isEmpty);

        final currentId = await controller.sendAction({
          'kind': 'send',
          'text': 'session-b message',
        });
        client.emit(
          _delivery(instance.instanceId, {
            'type': 'ack',
            'id': currentId,
            'accepted': true,
            'message': '已接受',
          }),
        );
        expect(controller.actionStates[currentId], '已接受');
      } finally {
        controller.dispose();
        await client.close();
        app.dispose();
      }
    },
  );
}

JsonMap _snapshot(String instanceId, String sessionId) => {
  'v': 1,
  'type': 'delivery',
  'instanceId': instanceId,
  'payload': {
    'type': 'snapshot',
    'sessionId': sessionId,
    'seq': 0,
    'blocks': [],
    'rights': {'mode': 'control'},
    'status': {
      'sessionId': sessionId,
      'project': '/project',
      'title': 'Loopback session',
      'state': 'idle',
    },
    'agents': [],
    'todos': [],
    'models': [],
    'efforts': [],
    'controlRequests': [],
  },
};

JsonMap _delivery(String instanceId, JsonMap payload) => {
  'v': 1,
  'type': 'delivery',
  'instanceId': instanceId,
  'payload': payload,
};

class _FakeRemoteClient implements RemoteClient {
  final StreamController<JsonMap> _frames = StreamController<JsonMap>.broadcast(
    sync: true,
  );
  final List<JsonMap> sentActions = [];
  final Map<String, String> requests = {};
  int subscribeCount = 0;
  bool autoAcceptActions = false;
  bool _open = true;

  @override
  Stream<JsonMap> get frames => _frames.stream;

  @override
  bool get isOpen => _open;

  void emit(JsonMap frame) => _frames.add(frame);

  @override
  Future<String> subscribe(
    String instanceId,
    String sessionId, {
    int? afterSeq,
  }) async {
    subscribeCount++;
    return 'subscribe-id';
  }

  @override
  Future<String> sendAction(
    String instanceId,
    String sessionId,
    JsonMap action, {
    String? id,
  }) async {
    final requestId = id ?? 'missing-id';
    sentActions.add({
      'instanceId': instanceId,
      'sessionId': sessionId,
      'id': requestId,
      'action': action,
    });
    if (autoAcceptActions) {
      emit(
        _delivery(instanceId, {
          'type': 'ack',
          'id': requestId,
          'accepted': true,
          'message': '已接受',
        }),
      );
      if (action['kind'] == 'btw' && action['operation'] == 'ask') {
        emit(
          _delivery(instanceId, {
            'type': 'delta',
            'sessionId': sessionId,
            'seq': 1,
            'operations': [
              {
                'operationId': action['operationId'],
                'kind': 'btw',
                'state': 'running',
                'result': {'topicId': 'topic-new'},
              },
            ],
            'btwTopics': [
              {
                'topicId': 'topic-new',
                'status': 'running',
                'turns': [
                  {
                    'question': action['question'],
                    'answer': '',
                    'status': 'running',
                  },
                ],
              },
            ],
          }),
        );
      }
    }
    return requestId;
  }

  @override
  Future<String> sendRequest(
    String instanceId,
    String type,
    String sessionId, {
    JsonMap fields = const {},
    String? id,
  }) async {
    final requestId = id ?? 'request-id';
    requests[type] = requestId;
    return requestId;
  }

  @override
  Future<void> unsubscribe(String instanceId) async {}

  @override
  Future<void> close() async {
    _open = false;
    await _frames.close();
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _FakeRemoteAppState extends RemoteAppState {
  _FakeRemoteAppState(this.fakeClient);

  final _FakeRemoteClient fakeClient;

  @override
  RemoteClient? get client => fakeClient;

  @override
  Stream<RemoteClient?> get connectionEvents =>
      const Stream<RemoteClient?>.empty();
}
