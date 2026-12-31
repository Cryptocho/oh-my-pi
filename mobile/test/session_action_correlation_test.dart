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

      final now = DateTime.now().millisecondsSinceEpoch;
      client.emit({
        'type': 'delivery',
        'instanceId': instance.instanceId,
        'payload': {
          'type': 'delta',
          'sessionId': 'session-a',
          'seq': 3,
          'transients': [
            {
              'id': 'irc-c',
              'kind': 'irc',
              'direction': 'incoming',
              'text': '较早的一条',
              'originLabel': 'Desktop/IRC',
              'recipientLabel': '主会话',
              'createdAt': now,
              'expiresAt': now + 10000,
            },
            {
              'id': 'irc-d',
              'kind': 'irc',
              'direction': 'relay',
              'text': '最新的一条',
              'originLabel': 'Agent',
              'recipientLabel': 'Main',
              'createdAt': now + 1,
              'expiresAt': now + 50,
            },
          ],
        },
      });
      expect(controller.transients.map((event) => event.id), ['irc-d']);
      expect(controller.latestIrcTransient?.id, 'irc-d');
      await Future<void>.delayed(const Duration(milliseconds: 100));
      expect(controller.transients, isEmpty);
      expect(controller.latestIrcTransient, isNull);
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
        Future<String>? pendingRewind;
        if (rights == 'owner') {
          pendingRewind = controller.selectRewindTreeNode('tree-target');
          await Future<void>.delayed(Duration.zero);
          final rewindId = client.sentActions.single['id']! as String;
          client.emit(
            _delivery(instance.instanceId, {
              'type': 'ack',
              'id': rewindId,
              'accepted': true,
              'message': '已接受',
            }),
          );
          final rewindAction = asJsonMap(client.sentActions.single['action']);
          client.emit(
            _delivery(instance.instanceId, {
              'type': 'delta',
              'sessionId': 'session-a',
              'seq': 2,
              'operations': [
                {
                  'operationId': rewindAction['operationId'],
                  'kind': 'rewind',
                  'state': 'complete',
                },
              ],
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
            if (pendingRewind != null)
              'operations': [
                {
                  'operationId': asJsonMap(
                    client.sentActions.single['action'],
                  )['operationId'],
                  'kind': 'rewind',
                  'state': 'complete',
                },
              ],
          },
        });
        await pendingRewind;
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

  test('desktop resume status changes clear the old phone transcript and retarget new actions', () async {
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
    app.setInstances([instance]);
    final controller = SessionController(
      app: app,
      instance: instance,
      sessionId: 'session-a',
    );
    try {
      await controller.start();
      final oldSnapshot = _snapshot(instance.instanceId, 'session-a');
      asJsonMap(oldSnapshot['payload'])['blocks'] = [
        {
          'blockId': 'old-session-block',
          'kind': 'assistant',
          'text': '旧桌面会话内容',
        },
      ];
      client.emit(oldSnapshot);
      expect(controller.blocks.single.blockId, 'old-session-block');

      app.setInstances([
        RemoteInstance(
          instanceId: instance.instanceId,
          computerId: instance.computerId,
          computerLabel: instance.computerLabel,
          ownerId: instance.ownerId,
          ownerName: instance.ownerName,
          online: instance.online,
          status: const InstanceStatus(
            sessionId: 'session-b',
            project: '/project',
            title: 'Restored desktop session',
            state: InstanceState.idle,
          ),
        ),
      ]);
      await _flush();
      expect(controller.sessionId, 'session-b');
      expect(controller.blocks, isEmpty);
      expect(client.subscriptions.last['sessionId'], 'session-b');

      final newSnapshot = _snapshot(instance.instanceId, 'session-b');
      asJsonMap(newSnapshot['payload'])['blocks'] = [
        {'blockId': 'new-session-block', 'kind': 'assistant', 'text': '恢复会话内容'},
      ];
      client.emit(newSnapshot);
      final actionId = await controller.sendAction({
        'kind': 'send',
        'text': '继续这个恢复后的会话',
      });
      expect(controller.blocks.single.blockId, 'new-session-block');
      expect(client.sentActions.last, containsPair('sessionId', 'session-b'));
      expect(client.sentActions.last['id'], actionId);
    } finally {
      controller.dispose();
      await client.close();
      app.dispose();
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
        expect(controller.isActionConfirmed(rejectedId), isFalse);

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
        expect(controller.isActionConfirmed(pendingId), isFalse);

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
        expect(controller.isActionConfirmed(currentId), isTrue);
      } finally {
        controller.dispose();
        await client.close();
        app.dispose();
      }
    },
  );

  test(
    'legacy relay or desktop rejection of a Goal action is localized',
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

        final oldDesktop = controller.sendAction({
          'kind': 'goal',
          'op': 'pause',
        }, awaitAck: true);
        final desktopActionId = client.sentActions.last['id']! as String;
        client.emit(
          _delivery(instance.instanceId, {
            'type': 'ack',
            'id': desktopActionId,
            'accepted': false,
            'code': 'invalid_request',
          }),
        );
        await expectLater(
          oldDesktop,
          throwsA(
            isA<StateError>().having(
              (error) => error.toString(),
              'localized message',
              contains('OMP 版本不支持目标操作'),
            ),
          ),
        );

        final oldRelay = controller.sendAction({
          'kind': 'goal',
          'op': 'resume',
        }, awaitAck: true);
        final relayActionId = client.sentActions.last['id']! as String;
        client.emit({
          'v': 1,
          'type': 'error',
          'id': relayActionId,
          'code': 'invalid_payload',
          'message': 'invalid payload',
        });
        await expectLater(
          oldRelay,
          throwsA(
            isA<StateError>().having(
              (error) => error.toString(),
              'localized message',
              contains('OMP 版本不支持目标操作'),
            ),
          ),
        );
      } finally {
        controller.dispose();
        await client.close();
        app.dispose();
      }
    },
  );

  test(
    'reconnect queries receipts and applies the recovered action result',
    () async {
      final harness = _newRecoveryHarness();
      final oldClient = harness.client;
      final app = harness.app;
      final controller = harness.controller;
      final instance = harness.instance;
      final resumedClient = _FakeRemoteClient();
      try {
        await controller.start();
        oldClient.emit(_snapshot(instance.instanceId, 'session-a'));
        final actionId = await controller.sendAction({
          'kind': 'send',
          'text': '只发送一次',
        });
        final missedId = await controller.sendAction({
          'kind': 'send',
          'text': '桌面已无结果记录',
        });

        oldClient.disconnect();
        app.setClient(null);
        await _flush();
        expect(controller.instanceUnavailable, isFalse);
        expect(controller.actionStates[actionId], '正在恢复电脑确认…');
        expect(controller.actionStates[missedId], '正在恢复电脑确认…');

        app.setClient(resumedClient);
        await _flush();
        final query = resumedClient.subscriptions.single;
        expect(query['recoverActionIds'], [actionId, missedId]);
        expect(query['id'], isA<String>());
        expect(oldClient.sentActions, hasLength(2));
        expect(resumedClient.sentActions, isEmpty);

        resumedClient.emit(
          _delivery(instance.instanceId, {
            'type': 'subscribed',
            'id': query['id'],
            'sessionId': 'session-a',
            'seq': 0,
            'rights': {'mode': 'control'},
            'recoveringActionIds': [actionId],
          }),
        );
        resumedClient.emit(
          _delivery(instance.instanceId, {
            'type': 'ack',
            'id': actionId,
            'accepted': true,
            'message': '已接受',
          }),
        );
        expect(controller.actionStates[actionId], '断线前操作已确认');
        expect(controller.actionStates[missedId], '操作结果未知；没有重试，请到桌面确认');
        resumedClient.emit(
          _delivery(instance.instanceId, {
            'type': 'ack',
            'id': missedId,
            'accepted': false,
            'message': '迟到的 miss 结果',
          }),
        );
        expect(controller.actionStates[missedId], '操作结果未知；没有重试，请到桌面确认');
        expect(oldClient.sentActions, hasLength(2));
        expect(resumedClient.sentActions, isEmpty);
      } finally {
        controller.dispose();
        await oldClient.close();
        await resumedClient.close();
        app.dispose();
      }
    },
  );

  test(
    'unsupported recovery leaves unknown status and rejects a late old ack',
    () async {
      final harness = _newRecoveryHarness();
      final oldClient = harness.client;
      final app = harness.app;
      final controller = harness.controller;
      final instance = harness.instance;
      final resumedClient = _FakeRemoteClient();
      try {
        await controller.start();
        oldClient.emit(_snapshot(instance.instanceId, 'session-a'));
        final actionId = await controller.sendAction({
          'kind': 'send',
          'text': '只发送一次',
        });

        oldClient.disconnect();
        app.setClient(null);
        await _flush();
        app.setClient(resumedClient);
        await _flush();
        final query = resumedClient.subscriptions.single;
        resumedClient.emit(
          _delivery(instance.instanceId, {
            'type': 'subscribed',
            'id': 'stale-subscribe-id',
            'sessionId': 'session-a',
            'seq': 0,
            'rights': {'mode': 'control'},
            'recoveringActionIds': [actionId],
          }),
        );
        expect(controller.actionStates[actionId], '正在恢复电脑确认…');
        resumedClient.emit(
          _delivery(instance.instanceId, {
            'type': 'subscribed',
            'id': query['id'],
            'sessionId': 'session-a',
            'seq': 0,
            'rights': {'mode': 'control'},
          }),
        );
        expect(controller.actionStates[actionId], '操作结果未知；没有重试，请到桌面确认');

        resumedClient.emit(
          _delivery(instance.instanceId, {
            'type': 'ack',
            'id': actionId,
            'accepted': false,
            'message': '迟到的旧结果',
          }),
        );
        expect(controller.actionStates[actionId], '操作结果未知；没有重试，请到桌面确认');

        final nextId = await controller.sendAction({
          'kind': 'send',
          'text': '重连后的新消息',
        });
        expect(resumedClient.sentActions.map((action) => action['id']), [
          nextId,
        ]);
        resumedClient.emit(
          _delivery(instance.instanceId, {
            'type': 'ack',
            'id': nextId,
            'accepted': true,
            'message': '已接受',
          }),
        );
        expect(controller.actionStates[nextId], '已接受');
        expect(oldClient.sentActions, hasLength(1));
        expect(resumedClient.sentActions, hasLength(1));
      } finally {
        controller.dispose();
        await oldClient.close();
        await resumedClient.close();
        app.dispose();
      }
    },
  );

  test(
    'reconnect ack waits for its matching subscribed recovery result',
    () async {
      final harness = _newRecoveryHarness();
      final oldClient = harness.client;
      final app = harness.app;
      final controller = harness.controller;
      final instance = harness.instance;
      final resumedClient = _FakeRemoteClient();
      try {
        await controller.start();
        oldClient.emit(_snapshot(instance.instanceId, 'session-a'));
        final actionId = await controller.sendAction({
          'kind': 'send',
          'text': '只发送一次',
        });

        oldClient.disconnect();
        app.setClient(null);
        await _flush();
        app.setClient(resumedClient);
        await _flush();
        final query = resumedClient.subscriptions.single;
        resumedClient.emit(
          _delivery(instance.instanceId, {
            'type': 'ack',
            'id': actionId,
            'accepted': true,
            'message': '已接受',
          }),
        );
        expect(controller.actionStates[actionId], '正在恢复电脑确认…');

        resumedClient.emit(
          _delivery(instance.instanceId, {
            'type': 'subscribed',
            'id': query['id'],
            'sessionId': 'session-a',
            'seq': 0,
            'rights': {'mode': 'control'},
            'recoveringActionIds': [actionId],
          }),
        );
        expect(controller.actionStates[actionId], '正在恢复电脑确认…');
        resumedClient.emit(
          _delivery(instance.instanceId, {
            'type': 'ack',
            'id': actionId,
            'accepted': true,
            'message': '已接受',
          }),
        );
        expect(controller.actionStates[actionId], '断线前操作已确认');
        oldClient.emit(
          _delivery(instance.instanceId, {
            'type': 'ack',
            'id': actionId,
            'accepted': false,
            'message': '旧连接的迟到结果',
          }),
        );
        expect(controller.actionStates[actionId], '断线前操作已确认');
        expect(oldClient.sentActions, hasLength(1));
        expect(resumedClient.sentActions, isEmpty);
      } finally {
        controller.dispose();
        await oldClient.close();
        await resumedClient.close();
        app.dispose();
      }
    },
  );

  test('late positive recovery receipt confirms the exact unconfirmed action without retry', () async {
    final harness = _newRecoveryHarness();
    final oldClient = harness.client;
    final app = harness.app;
    final controller = harness.controller;
    final instance = harness.instance;
    final resumedClient = _FakeRemoteClient();
    try {
      await controller.start();
      oldClient.emit(_snapshot(instance.instanceId, 'session-a'));
      final pending = controller.sendAction(
        {'kind': 'send', 'text': 'already delivered'},
        awaitAck: true,
        acknowledgementLabel: '消息发送',
      );
      final actionId = oldClient.sentActions.single['id']! as String;
      final unconfirmed = expectLater(
        pending,
        throwsA(
          isA<RemoteActionUnconfirmed>().having(
            (error) => error.actionId,
            'correlated action ID',
            actionId,
          ),
          ),
      );

      oldClient.disconnect();
      app.setClient(null);
      await _flush();
      await unconfirmed;
      expect(controller.actionStates[actionId], '正在恢复电脑确认…');

      app.setClient(resumedClient);
      await _flush();
      final query = resumedClient.subscriptions.single;
      expect(query['recoverActionIds'], [actionId]);
      resumedClient.emit(
        _delivery(instance.instanceId, {
          'type': 'subscribed',
          'id': query['id'],
          'sessionId': 'session-a',
          'seq': 0,
          'rights': {'mode': 'control'},
          'recoveringActionIds': [actionId],
        }),
      );
      resumedClient.emit(
        _delivery(instance.instanceId, {
          'type': 'ack',
          'id': actionId,
          'accepted': true,
          'message': '已接受',
        }),
      );

      expect(controller.isActionConfirmed(actionId), isTrue);
      expect(controller.actionStates[actionId], '断线前操作已确认');
      expect(oldClient.sentActions, hasLength(1));
      expect(resumedClient.sentActions, isEmpty);
    } finally {
      controller.dispose();
      await oldClient.close();
      await resumedClient.close();
      app.dispose();
    }
  });

  test('recovery queries the most recent 32 action IDs only', () async {
    final harness = _newRecoveryHarness();
    final oldClient = harness.client;
    final app = harness.app;
    final controller = harness.controller;
    final instance = harness.instance;
    final resumedClient = _FakeRemoteClient();
    try {
      await controller.start();
      oldClient.emit(_snapshot(instance.instanceId, 'session-a'));
      final actionIds = <String>[];
      for (var index = 0; index < 33; index++) {
        actionIds.add(
          await controller.sendAction({
            'kind': 'send',
            'text': 'message $index',
          }),
        );
      }

      oldClient.disconnect();
      app.setClient(null);
      await _flush();
      app.setClient(resumedClient);
      await _flush();
      final query = resumedClient.subscriptions.single;
      final requestedIds = query['recoverActionIds'] as List<String>;
      expect(requestedIds, hasLength(32));
      expect(requestedIds, actionIds.skip(1).toList());
      expect(controller.actionStates[actionIds.first], '操作结果未知；没有重试，请到桌面确认');

      resumedClient.emit(
        _delivery(instance.instanceId, {
          'type': 'subscribed',
          'id': query['id'],
          'sessionId': 'session-a',
          'seq': 0,
          'rights': {'mode': 'control'},
          'recoveringActionIds': requestedIds,
        }),
      );
      resumedClient.emit(
        _delivery(instance.instanceId, {
          'type': 'ack',
          'id': actionIds.first,
          'accepted': true,
          'message': '迟到的溢出结果',
        }),
      );
      expect(controller.actionStates[actionIds.first], '操作结果未知；没有重试，请到桌面确认');
      expect(oldClient.sentActions, hasLength(33));
      expect(resumedClient.sentActions, isEmpty);
    } finally {
      controller.dispose();
      await oldClient.close();
      await resumedClient.close();
      app.dispose();
    }
  });

  test('rewind waits for the matching ACK, completed operation, and branch snapshot', () async {
    final harness = _newRecoveryHarness();
    final client = harness.client;
    final app = harness.app;
    final controller = harness.controller;
    final instance = harness.instance;
    const point = RemoteRewindPoint(
      blockId: 'user-block',
      pointId: 'user-point',
      preview: 'restore this',
      targetKind: 'user',
      navigable: true,
    );
    try {
      await controller.start();
      client.emit(
        _delivery(instance.instanceId, {
          'type': 'snapshot',
          'sessionId': 'session-a',
          'seq': 0,
          'branchRevision': 4,
          'blocks': [
            {'blockId': 'user-block', 'kind': 'user', 'text': 'restore this'},
          ],
          'rights': {'mode': 'owner'},
          'status': instance.status.toJson(),
          'rewindPoints': [
            {
              'blockId': point.blockId,
              'pointId': point.pointId,
              'preview': point.preview,
              'targetKind': point.targetKind,
              'navigable': true,
            },
          ],
        }),
      );

      var completed = false;
      final rewind = controller.rewind(point).then((_) => completed = true);
      await Future<void>.delayed(Duration.zero);
      final action = client.sentActions.single;
      final actionPayload = action['action']! as JsonMap;
      expect(actionPayload, containsPair('kind', 'rewind'));
      expect(actionPayload, containsPair('pointId', 'user-point'));
      expect(completed, isFalse);

      client.emit(
        _delivery(instance.instanceId, {
          'type': 'ack',
          'id': action['id'],
          'accepted': true,
          'message': '已接受',
        }),
      );
      await Future<void>.delayed(Duration.zero);
      expect(completed, isFalse);

      client.emit(
        _delivery(instance.instanceId, {
          'type': 'delta',
          'sessionId': 'session-a',
          'seq': 1,
          'operations': [
            {
              'operationId': actionPayload['operationId'],
              'kind': 'rewind',
              'state': 'complete',
            },
          ],
        }),
      );
      await Future<void>.delayed(Duration.zero);
      expect(
        completed,
        isFalse,
        reason: 'operation completion alone is not a refreshed branch',
      );

      client.emit(
        _delivery(instance.instanceId, {
          'type': 'snapshot',
          'sessionId': 'session-a',
          'seq': 2,
          'branchRevision': 5,
          'blocks': const [],
          'rewindPoints': const [],
          'operations': [
            {
              'operationId': actionPayload['operationId'],
              'kind': 'rewind',
              'state': 'complete',
            },
          ],
          'rights': {'mode': 'owner'},
          'status': instance.status.toJson(),
        }),
      );
      await rewind.timeout(const Duration(seconds: 1));
      expect(completed, isTrue);
      expect(controller.branchRevision, 5);
    } finally {
      controller.dispose();
      await client.close();
      app.dispose();
    }
  });

  test(
    'rejected rewind ACK leaves completion pending path unstarted',
    () async {
      final harness = _newRecoveryHarness();
      final client = harness.client;
      final app = harness.app;
      final controller = harness.controller;
      final instance = harness.instance;
      const point = RemoteRewindPoint(
        blockId: 'user-block',
        pointId: 'user-point',
        preview: 'restore this',
        targetKind: 'user',
        navigable: true,
      );
      try {
        await controller.start();
        client.emit(
          _delivery(instance.instanceId, {
            'type': 'snapshot',
            'sessionId': 'session-a',
            'seq': 0,
            'branchRevision': 4,
            'blocks': [
              {'blockId': 'user-block', 'kind': 'user', 'text': 'restore this'},
            ],
            'rights': {'mode': 'owner'},
            'status': instance.status.toJson(),
            'rewindPoints': [
              {
                'blockId': point.blockId,
                'pointId': point.pointId,
                'preview': point.preview,
                'targetKind': point.targetKind,
                'navigable': true,
              },
            ],
          }),
        );
        final rewind = controller.rewind(point);
        await Future<void>.delayed(Duration.zero);
        final action = client.sentActions.single;
        client.emit(
          _delivery(instance.instanceId, {
            'type': 'ack',
            'id': action['id'],
            'accepted': false,
            'message': 'desk rejected',
          }),
        );
        await expectLater(rewind, throwsStateError);
        expect(controller.branchRevision, 4);
      } finally {
        controller.dispose();
        await client.close();
        app.dispose();
      }
    },
  );
}

({
  _FakeRemoteClient client,
  _FakeRemoteAppState app,
  SessionController controller,
  RemoteInstance instance,
})
_newRecoveryHarness() {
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
  return (
    client: client,
    app: app,
    controller: SessionController(
      app: app,
      instance: instance,
      sessionId: 'session-a',
    ),
    instance: instance,
  );
}

Future<void> _flush() async {
  await Future<void>.delayed(Duration.zero);
  await Future<void>.delayed(Duration.zero);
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
  final List<JsonMap> subscriptions = [];
  final Map<String, String> requests = {};
  int subscribeCount = 0;
  bool autoAcceptActions = false;
  int _sequence = 0;
  int? _branchRevision;
  bool _open = true;

  @override
  Stream<JsonMap> get frames => _frames.stream;

  @override
  bool get isOpen => _open;

  void emit(JsonMap frame) {
    final payload = frame['payload'];
    if (payload is Map) {
      final seq = asJsonMap(payload)['seq'];
      if (seq is int) _sequence = seq > _sequence ? seq : _sequence;
      final branchRevision = asJsonMap(payload)['branchRevision'];
      if (branchRevision is int) _branchRevision = branchRevision;
    }
    _frames.add(frame);
  }

  void disconnect() => _open = false;

  @override
  Future<String> subscribe(
    String instanceId,
    String sessionId, {
    int? afterSeq,
    List<String> recoverActionIds = const [],
    String? id,
  }) async {
    subscribeCount++;
    subscriptions.add({
      'instanceId': instanceId,
      'sessionId': sessionId,
      'afterSeq': afterSeq,
      'recoverActionIds': recoverActionIds,
      'id': id,
    });
    return id ?? 'subscribe-id';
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
        final seq = ++_sequence;
        emit(
          _delivery(instanceId, {
            'type': 'delta',
            'sessionId': sessionId,
            'seq': seq,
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
      if (action['kind'] == 'rewind' && action['operation'] == 'select') {
        final operationId = action['operationId'];
        final operationSeq = ++_sequence;
        emit(
          _delivery(instanceId, {
            'type': 'delta',
            'sessionId': sessionId,
            'seq': operationSeq,
            'operations': [
              {
                'operationId': operationId,
                'kind': 'rewind',
                'state': 'complete',
              },
            ],
          }),
        );
        final snapshotSeq = ++_sequence;
        final branchRevision = (_branchRevision ?? 0) + 1;
        emit(
          _delivery(instanceId, {
            'type': 'snapshot',
            'sessionId': sessionId,
            'seq': snapshotSeq,
            'branchRevision': branchRevision,
            'blocks': const [],
            'rewindPoints': const [],
            'operations': [
              {
                'operationId': operationId,
                'kind': 'rewind',
                'state': 'complete',
              },
            ],
            'branchSummaryEnabled': true,
            'rights': {'mode': 'control'},
            'status': {
              'sessionId': sessionId,
              'project': '/project',
              'title': 'Loopback session',
              'state': 'idle',
            },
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
  _FakeRemoteAppState(RemoteClient? client) : _client = client;

  final StreamController<RemoteClient?> _connectionEvents =
      StreamController<RemoteClient?>.broadcast(sync: true);
  RemoteClient? _client;
  bool _instancesLoaded = false;
  List<RemoteInstance> _instances = const [];

  @override
  RemoteClient? get client => _client;

  @override
  Stream<RemoteClient?> get connectionEvents => _connectionEvents.stream;

  @override
  bool get instancesLoaded => _instancesLoaded;

  @override
  List<RemoteInstance> get instances => List.unmodifiable(_instances);

  void setInstances(List<RemoteInstance> next) {
    _instances = List.unmodifiable(next);
    _instancesLoaded = true;
    notifyListeners();
  }

  void setClient(RemoteClient? next) {
    _client = next;
    _instancesLoaded = false;
    notifyListeners();
    _connectionEvents.add(next);
  }

  @override
  void dispose() {
    unawaited(_connectionEvents.close());
    super.dispose();
  }
}
