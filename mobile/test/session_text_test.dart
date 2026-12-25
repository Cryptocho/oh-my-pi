import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:omp_remote/remote/app_state.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/remote/remote_client.dart';
import 'package:omp_remote/remote/session_controller.dart';

class _TextApp extends RemoteAppState {
  _TextApp(this._client);

  final _TextClient _client;

  @override
  RemoteClient get client => _client;
}

class _TextClient extends Fake implements RemoteClient {
  final StreamController<JsonMap> _frames = StreamController<JsonMap>.broadcast(
    sync: true,
  );
  final Map<String, String> fullText = {};
  final List<JsonMap> textRequests = [];
  Completer<void>? holdNextChunk;
  String? historyRequestId;
  var _request = 0;

  @override
  bool get isOpen => true;

  @override
  Stream<JsonMap> get frames => _frames.stream;

  @override
  Future<String> subscribe(
    String instanceId,
    String sessionId, {
    int? afterSeq,
    List<String> recoverActionIds = const [],
    String? id,
  }) async => 'subscribe';

  @override
  Future<void> unsubscribe(String instanceId) async {}

  @override
  Future<String> sendRequest(
    String instanceId,
    String type,
    String sessionId, {
    String? id,
    JsonMap fields = const {},
  }) async {
    if (type == 'history') historyRequestId = id;
    return id ?? type;
  }

  @override
  Future<JsonMap> requestRoute(
    String instanceId,
    String type,
    String sessionId, {
    JsonMap fields = const {},
  }) async {
    if (type != 'block_text') throw StateError('Unexpected route: $type');
    textRequests.add(fields);
    final blockId = fields['blockId']! as String;
    final field = fields['field']! as String;
    final source = fullText['$blockId\u0000$field']!;
    final offset = fields['offset']! as int;
    final bytes = utf8.encode(source);
    var end = offset + (fields['limit']! as int);
    if (end > bytes.length) end = bytes.length;
    while (end < bytes.length && (bytes[end] & 0xc0) == 0x80) {
      end--;
    }
    final pending = holdNextChunk;
    holdNextChunk = null;
    if (pending != null) await pending.future;
    return {
      'id': 'text-${_request++}',
      'type': 'block_text',
      'sessionId': sessionId,
      'blockId': blockId,
      'field': field,
      'offset': offset,
      'totalBytes': bytes.length,
      'text': utf8.decode(bytes.sublist(offset, end)),
    };
  }

  void deliver(JsonMap payload) => _frames.add({
    'type': 'delivery',
    'instanceId': 'instance',
    'payload': {'sessionId': 'session', ...payload},
  });

  @override
  Future<void> close() => _frames.close();
}

const _instance = RemoteInstance(
  instanceId: 'instance',
  computerId: 'computer',
  computerLabel: '工作站',
  ownerId: 'owner',
  ownerName: '所有者',
  online: true,
  status: InstanceStatus(
    sessionId: 'session',
    project: '/project',
    title: 'text transfer',
    state: InstanceState.idle,
  ),
);

Future<void> _flush() => Future<void>.delayed(Duration.zero);

void main() {
  test(
    'hydrates 8 KiB Chinese boundaries and text larger than a relay frame',
    () async {
      final client = _TextClient();
      final boundary = '中' * 2731;
      final oversized = '界' * 1400000;
      client.fullText['user-long\u0000text'] = boundary;
      client.fullText['user-long\u0000editableText'] = boundary;
      client.fullText['assistant-long\u0000text'] = oversized;
      final app = _TextApp(client);
      addTearDown(app.dispose);
      addTearDown(client.close);
      final controller = SessionController(
        app: app,
        instance: _instance,
        sessionId: 'session',
      );
      addTearDown(controller.dispose);
      await controller.start();
      client.deliver({
        'type': 'snapshot',
        'seq': 1,
        'branchRevision': 7,
        'status': _instance.status.toJson(),
        'rights': {'mode': 'owner'},
        'blocks': [
          {'blockId': 'short', 'kind': 'assistant', 'text': 'ordinary message'},
          {
            'blockId': 'user-long',
            'kind': 'user',
            'text': '中' * 2730,
            'textBytes': utf8.encode(boundary).length,
            'editableTextBytes': utf8.encode(boundary).length,
          },
          {
            'blockId': 'assistant-long',
            'kind': 'assistant',
            'text': '界' * 2730,
            'textBytes': utf8.encode(oversized).length,
          },
        ],
        'rewindPoints': [
          {
            'blockId': 'user-long',
            'pointId': 'user-point',
            'preview': '用户输入',
            'targetKind': 'user',
            'navigable': true,
          },
        ],
      });
      await _flush();

      await controller.ensureBlockText('user-long');
      await controller.ensureBlockText('user-long', editableText: true);
      await controller.ensureBlockText('assistant-long');

      final user = controller.blocks.singleWhere(
        (block) => block.blockId == 'user-long',
      );
      final assistant = controller.blocks.singleWhere(
        (block) => block.blockId == 'assistant-long',
      );
      expect(controller.blocks.first.text, 'ordinary message');
      expect(
        client.textRequests.every((request) => request['branchRevision'] == 7),
        isTrue,
      );
      expect(
        client.textRequests.every((request) => request['blockId'] != 'short'),
        isTrue,
      );
      expect(user.text, boundary);
      expect(user.editableText, boundary);
      expect(user.textBytes, isNull);
      expect(user.editableTextBytes, isNull);
      expect(assistant.text, oversized);
      expect(assistant.textBytes, isNull);
      expect(assistant.blockId, 'assistant-long');
      expect(
        controller.rewindPointsFor('user-long').single.pointId,
        'user-point',
      );
    },
  );

  test(
    'hydrates longer assistant text from a live delta without changing its ID',
    () async {
      final client = _TextClient();
      final app = _TextApp(client);
      addTearDown(app.dispose);
      addTearDown(client.close);
      final controller = SessionController(
        app: app,
        instance: _instance,
        sessionId: 'session',
      );
      addTearDown(controller.dispose);
      await controller.start();
      client.deliver({
        'type': 'snapshot',
        'seq': 1,
        'branchRevision': 3,
        'status': _instance.status.toJson(),
        'rights': {'mode': 'owner'},
        'blocks': [
          {'blockId': 'growing', 'kind': 'assistant', 'text': 'draft'},
        ],
      });
      await _flush();
      expect(controller.blocks.single.text, 'draft');

      final grown = '增' * 10000;
      client.fullText['growing\u0000text'] = grown;
      final bytes = utf8.encode(grown);
      client.deliver({
        'type': 'delta',
        'seq': 2,
        'blocks': [
          {
            'blockId': 'growing',
            'kind': 'assistant',
            'text': '增' * 4096,
            'textBytes': bytes.length,
            'state': 'running',
          },
        ],
      });
      await _flush();
      await controller.ensureBlockText('growing');

      expect(controller.blocks.single.blockId, 'growing');
      expect(controller.blocks.single.text, grown);
      expect(controller.blocks.single.state, 'running');

      final furtherGrown = '增' * 12000;
      client.fullText['growing\u0000text'] = furtherGrown;
      client.deliver({
        'type': 'delta',
        'seq': 3,
        'blocks': [
          {
            'blockId': 'growing',
            'kind': 'assistant',
            'text': '增' * 2730,
            'textBytes': utf8.encode(furtherGrown).length,
            'state': 'running',
          },
        ],
      });
      await _flush();
      await controller.ensureBlockText('growing');

      expect(controller.blocks.single.text, furtherGrown);
      expect(client.textRequests.last['offset'], utf8.encode(grown).length);
    },
  );

  test(
    'a previous chunk cannot mark a newer streaming delta complete',
    () async {
      final client = _TextClient();
      final app = _TextApp(client);
      addTearDown(app.dispose);
      addTearDown(client.close);
      final controller = SessionController(
        app: app,
        instance: _instance,
        sessionId: 'session',
      );
      addTearDown(controller.dispose);
      await controller.start();
      final initial = '中' * 3000;
      final updated = '$initial\n\n新增的结尾';
      final holdChunk = Completer<void>();
      client.holdNextChunk = holdChunk;
      client.fullText['growing\u0000text'] = initial;
      JsonMap projected(String text) => {
        'blockId': 'growing',
        'kind': 'assistant',
        'text': '中' * 2730,
        'textBytes': utf8.encode(text).length,
      };
      client.deliver({
        'type': 'snapshot',
        'seq': 1,
        'branchRevision': 3,
        'status': _instance.status.toJson(),
        'rights': {'mode': 'owner'},
        'blocks': [projected(initial)],
      });
      await _flush();
      expect(client.textRequests, hasLength(1));

      client.fullText['growing\u0000text'] = updated;
      client.deliver({
        'type': 'delta',
        'seq': 2,
        'blocks': [projected(updated)],
      });
      holdChunk.complete();
      await controller.ensureBlockText('growing');
      expect(controller.blocks.single.text, updated);
      expect(controller.blocks.single.textBytes, isNull);
      expect(client.textRequests.last['offset'], utf8.encode(initial).length);
    },
  );

  test('hydrates oversized blocks added by a history page and keeps their rewind IDs', () async {
    final client = _TextClient();
    final older = '早' * 3000;
    client.fullText['older-user\u0000text'] = older;
    client.fullText['older-user\u0000editableText'] = older;
    final app = _TextApp(client);
    addTearDown(app.dispose);
    addTearDown(client.close);
    final controller = SessionController(
      app: app,
      instance: _instance,
      sessionId: 'session',
    );
    addTearDown(controller.dispose);
    await controller.start();
    client.deliver({
      'type': 'snapshot',
      'seq': 1,
      'branchRevision': 2,
      'before': 'older-cursor',
      'status': _instance.status.toJson(),
      'rights': {'mode': 'owner'},
      'blocks': [
        {'blockId': 'current', 'kind': 'assistant', 'text': 'current'},
      ],
    });
    await _flush();
    await controller.loadOlder();
    client.deliver({
      'type': 'history',
      'id': client.historyRequestId,
      'branchRevision': 2,
      'before': null,
      'blocks': [
        {
          'blockId': 'older-user',
          'kind': 'user',
          'text': '早' * 2730,
          'textBytes': utf8.encode(older).length,
          'editableTextBytes': utf8.encode(older).length,
        },
      ],
      'rewindPoints': [
        {
          'blockId': 'older-user',
          'pointId': 'older-point',
          'preview': '较早输入',
          'targetKind': 'user',
          'navigable': true,
        },
      ],
    });
    await _flush();
    await controller.ensureBlockText('older-user');
    await controller.ensureBlockText('older-user', editableText: true);

    expect(controller.blocks.map((block) => block.blockId), [
      'older-user',
      'current',
    ]);
    expect(controller.blocks.first.text, older);
    expect(controller.blocks.first.editableText, older);
    expect(
      controller.rewindPointsFor('older-user').single.pointId,
      'older-point',
    );
    expect(controller.hasOlder, isFalse);
  });
}
