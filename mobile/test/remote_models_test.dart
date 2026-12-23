import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:omp_remote/remote/models.dart';

void main() {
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
        {'blockId': 'b', 'kind': 'tool', 'text': 'running', 'state': 'running'},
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
    });

    expect(snapshot.seq, 3);
    expect(snapshot.rights.mode, RightsMode.read);
    expect(snapshot.status.state, InstanceState.waiting);
    expect(snapshot.status.model, isNull);
    expect(snapshot.blocks.single.state, 'running');
    expect(snapshot.models, ['model-a']);
    expect(snapshot.efforts, ['high']);
  });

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
