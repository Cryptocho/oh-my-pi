import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:omp_remote/remote/models.dart';

void main() {
  test('snapshot parses optional Imagine state and goal usage', () {
    final snapshot = RemoteSnapshot.fromJson({
      'sessionId': 'session-1',
      'seq': 4,
      'blocks': const [],
      'rights': {'mode': 'control'},
      'status': {
        'sessionId': 'session-1',
        'sessionTokens': 47800000,
        'subagentTokens': 12500000,
      },
      'imagineModeEnabled': true,
      'goal': {
        'text': '实现远程目标命令',
        'status': 'active',
        'tokensUsed': 1200,
        'tokenBudget': 3000,
        'timeUsedSeconds': 91,
      },
    });

    expect(snapshot.imagineModeEnabled, isTrue);
    expect(snapshot.goal?.text, '实现远程目标命令');
    expect(snapshot.goal?.tokensUsed, 1200);
    expect(snapshot.goal?.tokenBudget, 3000);
    expect(snapshot.goal?.timeUsedSeconds, 91);
    expect(snapshot.status.sessionTokens, 47800000);
    expect(snapshot.status.subagentTokens, 12500000);

    final oldHost = RemoteSnapshot.fromJson({
      'sessionId': 'session-1',
      'seq': 4,
      'blocks': const [],
      'rights': {'mode': 'control'},
      'status': {'sessionId': 'session-1', 'steeringTarget': 'aside'},
    });
    expect(oldHost.imagineModeEnabled, isNull);
    expect(oldHost.goal, isNull);
    expect(oldHost.status.sessionTokens, isNull);
    expect(oldHost.status.subagentTokens, isNull);
    expect(oldHost.status.toJson().containsKey('steeringTarget'), isFalse);
  });

  test(
    'parses user rewind source identity, exact text, and bounded images',
    () {
      final block = RemoteBlock.fromJson({
        'blockId': 'user-1',
        'kind': 'user',
        'text': 'preview',
        'editableText': '  exact user text\n',
        'sender': '同名用户',
        'senderIdentityId': 'identity-1',
        'attachmentsTruncated': true,
        'attachments': [
          {'attachmentId': 'image-1', 'mime': 'image/png', 'size': 10},
        ],
      });

      expect(block.editableText, '  exact user text\n');
      expect(block.senderIdentityId, 'identity-1');
      expect(block.attachmentsTruncated, isTrue);
      expect(block.attachments!.single.attachmentId, 'image-1');
    },
  );

  group('RemoteNotification.tryParse', () {
    test('accepts the minimal v1 notification fields', () {
      final value = RemoteNotification.tryParse(
        jsonEncode({
          'v': 1,
          'type': 'notification',
          'kind': 'ask',
          'instanceId': 'instance-1',
          'sessionId': 'session-1',
          'requestId': 'request-1',
          'at': 1734987200000,
        }),
      );

      expect(value, isNotNull);
      expect(value!.kind, 'ask');
      expect(value.instanceId, 'instance-1');
      expect(value.sessionId, 'session-1');
      expect(value.requestId, 'request-1');
    });

    test('rejects malformed or non-v1 payloads', () {
      expect(RemoteNotification.tryParse('{'), isNull);
      expect(RemoteNotification.tryParse('[]'), isNull);
      expect(
        RemoteNotification.tryParse(
          '{"v":2,"type":"notification","kind":"complete",'
          '"instanceId":"i","sessionId":"s","at":1}',
        ),
        isNull,
      );
      expect(
        RemoteNotification.tryParse(
          '{"v":1,"type":"notification","kind":"debug",'
          '"instanceId":"i","sessionId":"s","at":1}',
        ),
        isNull,
      );
    });

    test('rejects bodies and unexpected fields in a push hint', () {
      expect(
        RemoteNotification.tryParse(
          '{"v":1,"type":"notification","kind":"complete",'
          '"instanceId":"i","sessionId":"s","at":1,'
          '"text":"private conversation"}',
        ),
        isNull,
      );
      expect(
        RemoteNotification.tryParse(
          '{"v":1,"type":"notification","kind":"complete",'
          '"instanceId":"i","sessionId":"s","requestId":7,"at":1}',
        ),
        isNull,
      );
    });
  });

  test('parses a snapshot without inventing optional status values', () {
    final snapshot = RemoteSnapshot.fromJson({
      'sessionId': 's',
      'seq': 3,
      'blocks': [
        {
          'blockId': 'b',
          'kind': 'tool',
          'text': 'running',
          'intent': 'Inspect the current changes',
          'state': 'running',
        },
      ],
      'rights': {'mode': 'read'},
      'status': {
        'sessionId': 's',
        'project': '/workspace/project',
        'title': '会话',
        'state': 'waiting',
      },
      'agents': [],
      'todos': [],
      'models': ['model-a'],
      'efforts': ['high'],
      'controlRequests': [],
      'controlOpen': true,
    });

    expect(snapshot.seq, 3);
    expect(snapshot.controlOpen, isTrue);
    expect(snapshot.rights.mode, RightsMode.read);
    expect(snapshot.status.state, InstanceState.waiting);
    expect(snapshot.status.model, isNull);
    expect(snapshot.blocks.single.state, 'running');
    expect(snapshot.blocks.single.intent, 'Inspect the current changes');
    expect(snapshot.models, ['model-a']);
    expect(snapshot.efforts, ['high']);
  });

  test('legacy snapshots default to a closed control state', () {
    final snapshot = RemoteSnapshot.fromJson({
      'sessionId': 's',
      'seq': 1,
      'blocks': [],
      'rights': {'mode': 'read'},
      'status': {
        'sessionId': 's',
        'project': '/workspace/project',
        'title': '会话',
        'state': 'idle',
      },
      'agents': [],
      'todos': [],
      'models': [],
      'efforts': [],
      'controlRequests': [],
    });

    expect(snapshot.controlOpen, isFalse);
  });

  test(
    'parses optional Nerd status facts and remote operation projections',
    () {
      final snapshot = RemoteSnapshot.fromJson({
        'sessionId': 's',
        'seq': 4,
        'blocks': [],
        'rights': {'mode': 'control'},
        'agents': [
          {
            'id': 'agent-1',
            'title': 'MobileUI',
            'status': 'running',
            'activity': '正在检查 Flutter 布局',
          },
        ],
        'status': {
          'sessionId': 's',
          'project': '/workspace/project',
          'title': '会话',
          'state': 'working',
          'gitBranch': 'feature/mobile',
          'inputTokens': 1234,
          'outputTokens': 567,
          'cacheRead': 345,
          'cacheWrite': 67,
          'timeSpentMs': 89000,
          'cost': 0.0123,
        },
        'compactModes': ['remote', 'soft'],
        'branchSummaryEnabled': true,
        'branchRevision': 7,
        'rewindPoints': [
          {
            'blockId': 'tool-1',
            'pointId': 'point-1',
            'preview': '执行读取',
            'targetKind': 'tool',
            'navigable': true,
          },
        ],
        'btwTopics': [
          {
            'topicId': 'topic-1',
            'title': '解释这段代码',
            'status': 'complete',
            'turns': [
              {
                'question': '这段代码做什么？',
                'answer': '它读取配置并返回结果。',
                'status': 'complete',
              },
            ],
          },
        ],
        'operations': [
          {
            'operationId': 'operation-1',
            'kind': 'compact',
            'state': 'complete',
            'message': '上下文压缩已完成',
            'actor': {'name': '小林手机'},
          },
          {
            'operationId': 'operation-btw',
            'kind': 'btw',
            'state': 'complete',
            'message': '顺便问已完成',
            'actor': {'name': '小林手机'},
            'result': {'topicId': 'topic-1'},
          },
          {
            'operationId': 'tree-1',
            'kind': 'rewind',
            'state': 'complete',
            'result': {
              'tree': {
                'before': 'older-cursor',
                'nodes': [
                  {
                    'pointId': 'tree-point-1',
                    'parentPointId': 'tree-parent-1',
                    'label': '用户输入',
                    'preview': '帮我检查配置',
                    'targetKind': 'user',
                    'contentKinds': ['text', 'image'],
                    'navigable': true,
                  },
                ],
              },
            },
          },
        ],
        'transients': [
          {
            'id': 'irc-1',
            'kind': 'irc',
            'direction': 'relay',
            'text': '请检查当前输出',
            'originLabel': 'worker-1',
            'recipientLabel': 'worker-2',
            'createdAt': 1000,
            'expiresAt': 11000,
          },
        ],
      });

      expect(snapshot.status.gitBranch, 'feature/mobile');
      expect(snapshot.status.inputTokens, 1234);
      expect(snapshot.status.outputTokens, 567);
      expect(snapshot.status.cacheRead, 345);
      expect(snapshot.status.cacheWrite, 67);
      expect(snapshot.status.timeSpentMs, 89000);
      expect(snapshot.status.cost, 0.0123);
      expect(snapshot.compactModes, ['remote', 'soft']);
      expect(snapshot.branchSummaryEnabled, isTrue);
      expect(snapshot.branchRevision, 7);
      expect(snapshot.rewindPoints.single.pointId, 'point-1');
      expect(snapshot.rewindPoints.single.navigable, isTrue);
      expect(snapshot.btwTopics.single.turns.single.answer, '它读取配置并返回结果。');
      expect(
        snapshot.operations
            .firstWhere((operation) => operation.operationId == 'operation-1')
            .kind,
        'compact',
      );
      expect(
        snapshot.operations
            .firstWhere((operation) => operation.operationId == 'operation-btw')
            .result?['topicId'],
        'topic-1',
      );
      expect(
        snapshot.operations
            .firstWhere((operation) => operation.operationId == 'operation-1')
            .actorName,
        '小林手机',
      );
      expect(snapshot.transients.single.direction, 'relay');
      expect(snapshot.transients.single.originLabel, 'worker-1');
      expect(snapshot.transients.single.recipientLabel, 'worker-2');
      expect(snapshot.agents.single.title, 'MobileUI');
      expect(snapshot.agents.single.status, 'running');
      expect(snapshot.agents.single.activity, '正在检查 Flutter 布局');
      final tree = snapshot.operations.last.rewindTree!;
      expect(tree.before, 'older-cursor');
      expect(tree.nodes.single.parentPointId, 'tree-parent-1');
      expect(tree.nodes.single.contentKinds, ['text', 'image']);
    },
  );

  test('read-only rights discard a stale revoked grant', () {
    final rights = Rights.fromJson({
      'mode': 'read',
      'grant': {
        'grantId': 'revoked-grant',
        'deviceId': 'old-phone',
        'name': '旧设备',
      },
    });

    expect(rights.mode, RightsMode.read);
    expect(rights.canControl, isFalse);
    expect(rights.grant, isNull);
  });

  test('preserves open-mode grant source for the control status bar', () {
    final rights = Rights.fromJson({
      'mode': 'control',
      'grant': {
        'grantId': 'open-grant',
        'deviceId': 'phone',
        'name': 'Alice',
        'source': 'open',
      },
    });

    expect(rights.grant?.source, 'open');
  });

  test('preserves unsupported Ask flag for the desktop-only warning', () {
    final ask = RemoteAsk.fromJson({
      'askId': 'ask-a',
      'title': '复杂表单',
      'questions': [],
      'unsupported': true,
    });

    expect(ask.unsupported, isTrue);
    expect(ask.questions, isEmpty);
  });

  test('normal Ask choices and default values remain safe and selectable', () {
    final ask = RemoteAsk.fromJson({
      'askId': 'ask-options',
      'questions': [
        {
          'id': 'message',
          'kind': 'text',
          'inputType': 'email',
          'placeholder': 'name@example.com',
          'minLength': 3,
          'maxLength': 80,
          'pattern': '[^@]+@[^@]+',
          'default': 'user@example.com',
          'required': true,
        },
        {
          'id': 'single',
          'kind': 'single',
          'choices': [
            {'value': 'fast', 'label': '快速'},
            {'value': 'careful', 'label': '谨慎'},
          ],
          'default': 'careful',
        },
        {
          'id': 'multiple',
          'kind': 'multiple',
          'choices': [
            {'value': 'a', 'label': '甲'},
            {'value': 'b', 'label': '乙'},
          ],
          'allowOther': true,
          'default': ['b'],
        },
      ],
    });

    expect(ask.unsupported, isFalse);
    expect(ask.questions[0].defaultValue, 'user@example.com');
    expect(ask.questions[0].inputType, 'email');
    expect(ask.questions[0].placeholder, 'name@example.com');
    expect(ask.questions[0].minLength, 3);
    expect(ask.questions[0].maxLength, 80);
    expect(ask.questions[0].pattern, '[^@]+@[^@]+');
    expect(ask.questions[1].choices.map((choice) => choice.value), [
      'fast',
      'careful',
    ]);
    expect(ask.questions[1].defaultValue, 'careful');
    expect(ask.questions[2].defaultValue, ['b']);
    expect(ask.questions[2].allowOther, isTrue);
  });

  test('unmapped or duplicate Ask fields disable mobile submission', () {
    final ask = RemoteAsk.fromJson({
      'askId': 'ask-unmapped',
      'questions': [
        {'id': 'one', 'kind': 'file', 'label': '上传'},
        {'id': 'one', 'kind': 'text', 'label': '重复字段'},
      ],
    });

    expect(ask.unsupported, isTrue);
  });

  test('invalid choice defaults fail closed instead of changing the form', () {
    final ask = RemoteAsk.fromJson({
      'askId': 'ask-invalid-default',
      'questions': [
        {
          'id': 'choice',
          'kind': 'single',
          'choices': [
            {'value': 'a', 'label': '甲'},
          ],
          'default': 'not-a-choice',
        },
      ],
    });

    expect(ask.unsupported, isTrue);
  });
}
