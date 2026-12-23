import 'package:flutter_test/flutter_test.dart';
import 'package:omp_remote/remote/app_state.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/remote/session_controller.dart';

void main() {
  test(
    'pending control request survives a session page controller rebuild',
    () async {
      final app = RemoteAppState();
      const instance = RemoteInstance(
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
      SessionController? first;
      SessionController? rebuilt;
      try {
        app.setPendingControlRequest('instance-a', 'session-a', 'request-a');

        first = SessionController(
          app: app,
          instance: instance,
          sessionId: 'session-a',
        );
        await first.start();
        expect(first.controlRequestPending, isTrue);

        first.dispose();
        first = null;
        rebuilt = SessionController(
          app: app,
          instance: instance,
          sessionId: 'session-a',
        );
        await rebuilt.start();
        expect(rebuilt.controlRequestPending, isTrue);
        expect(
          app.pendingControlRequest('instance-a', 'session-a'),
          'request-a',
        );
      } finally {
        first?.dispose();
        rebuilt?.dispose();
        app.dispose();
      }
    },
  );
}
