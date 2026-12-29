import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:omp_remote/remote/app_state.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/remote/remote_client.dart';
import 'package:omp_remote/remote/session_controller.dart';

void main() {
  test(
    'session snapshots and deltas replace the token split together',
    () async {
      final harness = _Harness();
      try {
        await harness.controller.start();
        harness.client.emit(
          _snapshot(
            harness.instance.instanceId,
            branchRevision: 7,
            seq: 1,
            blocks: const [],
            status: {
              'sessionId': 'session-history',
              'sessionTokens': 47800000,
              'subagentTokens': 12500000,
            },
          ),
        );
        expect(harness.controller.status?.sessionTokens, 47800000);
        expect(harness.controller.status?.subagentTokens, 12500000);

        harness.client.emit({
          'v': 1,
          'type': 'delivery',
          'instanceId': harness.instance.instanceId,
          'payload': {
            'type': 'delta',
            'sessionId': 'session-history',
            'seq': 2,
            'status': {
              'sessionId': 'session-history',
              'sessionTokens': 50000000,
              'subagentTokens': 13000000,
            },
          },
        });
        expect(harness.controller.status?.sessionTokens, 50000000);
        expect(harness.controller.status?.subagentTokens, 13000000);
      } finally {
        harness.dispose();
      }
    },
  );

  test(
    'rolling snapshot eviction keeps messages and exposes the new older cursor',
    () async {
      final harness = _Harness();
      final blocksView = harness.controller.blocks;
      try {
        await harness.controller.start();
        harness.client.emit(
          _snapshot(
            harness.instance.instanceId,
            branchRevision: 7,
            seq: 1,
            blocks: List.generate(
              100,
              (index) => _block('block-$index', 'Message $index'),
            ),
            rewindPoints: [
              {
                'blockId': 'block-0',
                'pointId': 'point-0',
                'preview': 'Message 0',
                'targetKind': 'user',
                'navigable': true,
              },
            ],
          ),
        );
        harness.client.emit({
          'v': 1,
          'type': 'delivery',
          'instanceId': harness.instance.instanceId,
          'payload': {
            'type': 'delta',
            'sessionId': harness.instance.status.sessionId,
            'seq': 2,
            'remove': ['block-0'],
            'blocks': [_block('block-100', 'Message 100')],
            'before': 'cursor-before-window',
          },
        });

        expect(identical(blocksView, harness.controller.blocks), isTrue);
        expect(blocksView, hasLength(101));
        expect(harness.controller.blocks.first.blockId, 'block-0');
        expect(harness.controller.blocks.last.blockId, 'block-100');
        expect(
          harness.controller.rewindPointsFor('block-0').single.pointId,
          'point-0',
        );
        expect(harness.controller.before, 'cursor-before-window');
        expect(harness.controller.hasOlder, isTrue);

        await harness.controller.loadOlder();
        expect(harness.client.requests['history']?['fields'], {
          'before': 'cursor-before-window',
          'limit': 50,
        });
        final historyRequest = harness.client.requests['history']!;
        harness.client.emit({
          'v': 1,
          'type': 'delivery',
          'instanceId': harness.instance.instanceId,
          'payload': {
            'type': 'history',
            'id': historyRequest['id'],
            'sessionId': harness.instance.status.sessionId,
            'branchRevision': 7,
            'blocks': [_block('older', 'Message before the window')],
          },
        });
        expect(identical(blocksView, harness.controller.blocks), isTrue);
        expect(blocksView.first.blockId, 'older');
        expect(blocksView, hasLength(102));
      } finally {
        harness.dispose();
      }
    },
  );

  test('snapshot reconnect only retains contiguous overlapping history and clear resets it', () async {
    final harness = _Harness();
    try {
      await harness.controller.start();
      harness.client.emit(
        _snapshot(
          harness.instance.instanceId,
          branchRevision: 7,
          seq: 1,
          before: 'cursor-a',
          blocks: [
            _block('a', 'A'),
            _block('b', 'B'),
            _block('c', 'C'),
            _block('d', 'D'),
          ],
        ),
      );
      harness.client.emit(
        _snapshot(
          harness.instance.instanceId,
          branchRevision: 7,
          seq: 2,
          before: 'cursor-b',
          blocks: [
            _block('c', 'C updated'),
            _block('compaction', 'Compaction summary'),
            _block('d', 'D'),
            _block('e', 'E'),
          ],
        ),
      );
      expect(harness.controller.blocks.map((block) => block.blockId), [
        'a',
        'b',
        'c',
        'compaction',
        'd',
        'e',
      ]);
      expect(harness.controller.blocks[2].text, 'C updated');
      expect(harness.controller.before, 'cursor-a');

      harness.client.emit(
        _snapshot(
          harness.instance.instanceId,
          branchRevision: 7,
          seq: 3,
          before: 'cursor-c',
          blocks: [_block('x', 'X'), _block('y', 'Y')],
        ),
      );
      expect(harness.controller.blocks.map((block) => block.blockId), [
        'x',
        'y',
      ]);
      expect(harness.controller.before, 'cursor-c');

      harness.client.emit(
        _snapshot(
          harness.instance.instanceId,
          branchRevision: 8,
          seq: 4,
          blocks: [_block('cleared', 'After clear')],
        ),
      );
      expect(harness.controller.blocks.map((block) => block.blockId), [
        'cleared',
      ]);
      expect(harness.controller.hasOlder, isFalse);
    } finally {
      harness.dispose();
    }
  });
}

JsonMap _snapshot(
  String instanceId, {
  required int branchRevision,
  required int seq,
  required List<JsonMap> blocks,
  List<JsonMap> rewindPoints = const [],
  String? before,
  JsonMap? status,
}) => {
  'v': 1,
  'type': 'delivery',
  'instanceId': instanceId,
  'payload': {
    'type': 'snapshot',
    'sessionId': 'session-history',
    'seq': seq,
    'branchRevision': branchRevision,
    'status':
        status ??
        {
          'sessionId': 'session-history',
          'project': '/project',
          'title': 'History fixture',
          'state': 'idle',
        },
    'rights': {'mode': 'owner'},
    'blocks': blocks,
    'rewindPoints': rewindPoints,
    ...?(before == null ? null : <String, String>{'before': before}),
  },
};

JsonMap _block(String id, String text) => {
  'blockId': id,
  'kind': 'user',
  'text': text,
};

class _Harness {
  _Harness() : client = _FakeRemoteClient(), app = _FakeAppState(null) {
    app.setClient(client);
    app.setInstances([instance]);
    controller = SessionController(
      app: app,
      instance: instance,
      sessionId: 'session-history',
    );
  }

  final RemoteInstance instance = const RemoteInstance(
    instanceId: 'instance-history',
    computerId: 'computer-history',
    computerLabel: 'Fixture computer',
    ownerId: 'owner-history',
    ownerName: 'Fixture owner',
    online: true,
    status: InstanceStatus(
      sessionId: 'session-history',
      project: '/project',
      title: 'History fixture',
      state: InstanceState.idle,
    ),
  );

  final _FakeRemoteClient client;
  final _FakeAppState app;
  late final SessionController controller;

  void dispose() {
    controller.dispose();
    unawaited(client.close());
    app.dispose();
  }
}

class _FakeRemoteClient implements RemoteClient {
  final StreamController<JsonMap> _frames = StreamController<JsonMap>.broadcast(
    sync: true,
  );
  final Map<String, JsonMap> requests = {};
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
    List<String> recoverActionIds = const [],
    String? id,
  }) async => id ?? 'subscribe-history';

  @override
  Future<String> sendRequest(
    String instanceId,
    String type,
    String sessionId, {
    JsonMap fields = const {},
    String? id,
  }) async {
    requests[type] = {'id': id, 'fields': fields};
    return id ?? 'request-history';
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

class _FakeAppState extends RemoteAppState {
  _FakeAppState(this._client);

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

  void setInstances(List<RemoteInstance> instances) {
    _instances = List.unmodifiable(instances);
    _instancesLoaded = true;
  }

  void setClient(RemoteClient client) {
    _client = client;
    _connectionEvents.add(client);
  }

  @override
  void dispose() {
    unawaited(_connectionEvents.close());
    super.dispose();
  }
}
