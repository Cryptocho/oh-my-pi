import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:omp_remote/remote/app_state.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/remote/remote_client.dart';
import 'package:omp_remote/remote/session_controller.dart';

void main() {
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
  }) async => 'subscribe-id';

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
    return requestId;
  }

  @override
  Future<String> sendRequest(
    String instanceId,
    String type,
    String sessionId, {
    JsonMap fields = const {},
    String? id,
  }) async => id ?? 'request-id';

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
