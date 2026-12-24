import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:omp_remote/remote/app_state.dart';
import 'package:omp_remote/remote/image_transfers.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/remote/remote_client.dart';
import 'package:omp_remote/remote/session_controller.dart';

class _AttachmentClient extends Fake implements RemoteClient {
  _AttachmentClient(this.handler);

  final Future<JsonMap> Function(
    String instanceId,
    String type,
    String sessionId,
    JsonMap fields,
  )
  handler;
  bool open = true;

  @override
  bool get isOpen => open;

  @override
  Future<JsonMap> requestRoute(
    String instanceId,
    String type,
    String sessionId, {
    JsonMap fields = const {},
  }) => handler(instanceId, type, sessionId, fields);

  @override
  Future<void> unsubscribe(String instanceId) async {}
}

class _AttachmentAppState extends RemoteAppState {
  _AttachmentAppState(this.currentClient);

  RemoteClient? currentClient;

  @override
  RemoteClient? get client => currentClient;
}

const _instance = RemoteInstance(
  instanceId: 'instance-a',
  computerId: 'computer-a',
  computerLabel: '主机',
  ownerId: 'owner-a',
  ownerName: '所有者',
  online: true,
  status: InstanceStatus(
    sessionId: 'session-a',
    project: '/project',
    title: '会话',
    state: InstanceState.idle,
  ),
);

JsonMap _attachmentResponse(String sessionId, String attachmentId, int offset) {
  final bytes = Uint8List.fromList(const [0xff, 0xd8, 0xff, 0xd9]);
  return {
    'type': 'attachment_chunk',
    'sessionId': sessionId,
    'attachmentId': attachmentId,
    'mime': 'image/jpeg',
    'size': bytes.length,
    'offset': offset,
    'data': base64Encode(bytes.sublist(offset)),
  };
}

void main() {
  test(
    'attachment download survives same-session content resynchronization',
    () async {
      final client = _AttachmentClient((
        instanceId,
        type,
        sessionId,
        fields,
      ) async {
        expect(instanceId, _instance.instanceId);
        expect(type, 'attachment');
        return _attachmentResponse(
          sessionId,
          fields['attachmentId']! as String,
          fields['offset']! as int,
        );
      });
      final app = _AttachmentAppState(client);
      final controller =
          SessionController(
              app: app,
              instance: _instance,
              sessionId: 'session-a',
            )
            ..branchRevision = 3
            ..stale = true;

      try {
        final image = await controller.fetchAttachment('image-a');
        expect(image.bytes, const [0xff, 0xd8, 0xff, 0xd9]);
      } finally {
        controller.dispose();
        app.dispose();
      }
    },
  );

  test('attachment download is rejected after a session switch', () async {
    final response = Completer<JsonMap>();
    final client = _AttachmentClient(
      (instanceId, type, sessionId, fields) => response.future,
    );
    final app = _AttachmentAppState(client);
    final controller = SessionController(
      app: app,
      instance: _instance,
      sessionId: 'session-a',
    );

    try {
      final download = controller.fetchAttachment('image-a');
      controller.sessionId = 'session-b';
      response.complete(_attachmentResponse('session-a', 'image-a', 0));
      await expectLater(download, throwsA(isA<ImageTransferException>()));
    } finally {
      controller.dispose();
      app.dispose();
    }
  });

  test('attachment download is rejected after a branch switch', () async {
    final response = Completer<JsonMap>();
    final client = _AttachmentClient(
      (instanceId, type, sessionId, fields) => response.future,
    );
    final app = _AttachmentAppState(client);
    final controller = SessionController(
      app: app,
      instance: _instance,
      sessionId: 'session-a',
    )..branchRevision = 3;

    try {
      final download = controller.fetchAttachment('image-a');
      controller.branchRevision = 4;
      response.complete(_attachmentResponse('session-a', 'image-a', 0));
      await expectLater(download, throwsA(isA<ImageTransferException>()));
    } finally {
      controller.dispose();
      app.dispose();
    }
  });

  test(
    'attachment download is rejected after its client disconnects',
    () async {
      final response = Completer<JsonMap>();
      final client = _AttachmentClient(
        (instanceId, type, sessionId, fields) => response.future,
      );
      final app = _AttachmentAppState(client);
      final controller = SessionController(
        app: app,
        instance: _instance,
        sessionId: 'session-a',
      );

      try {
        final download = controller.fetchAttachment('image-a');
        client.open = false;
        response.complete(_attachmentResponse('session-a', 'image-a', 0));
        await expectLater(download, throwsA(isA<ImageTransferException>()));
      } finally {
        controller.dispose();
        app.dispose();
      }
    },
  );

  test('attachment download is rejected after its authenticated client is replaced', () async {
    final response = Completer<JsonMap>();
    final client = _AttachmentClient(
      (instanceId, type, sessionId, fields) => response.future,
    );
    final replacement = _AttachmentClient(
      (instanceId, type, sessionId, fields) async =>
          _attachmentResponse(sessionId, fields['attachmentId']! as String, 0),
    );
    final app = _AttachmentAppState(client);
    final controller = SessionController(
      app: app,
      instance: _instance,
      sessionId: 'session-a',
    );

    try {
      final download = controller.fetchAttachment('image-a');
      app.currentClient = replacement;
      response.complete(_attachmentResponse('session-a', 'image-a', 0));
      await expectLater(download, throwsA(isA<ImageTransferException>()));
    } finally {
      controller.dispose();
      app.dispose();
    }
  });

  test(
    'attachment download is rejected after the instance becomes unavailable',
    () async {
      final response = Completer<JsonMap>();
      final client = _AttachmentClient(
        (instanceId, type, sessionId, fields) => response.future,
      );
      final app = _AttachmentAppState(client);
      final controller = SessionController(
        app: app,
        instance: _instance,
        sessionId: 'session-a',
      );

      try {
        final download = controller.fetchAttachment('image-a');
        controller.instanceUnavailable = true;
        response.complete(_attachmentResponse('session-a', 'image-a', 0));
        await expectLater(download, throwsA(isA<ImageTransferException>()));
      } finally {
        controller.dispose();
        app.dispose();
      }
    },
  );
}
