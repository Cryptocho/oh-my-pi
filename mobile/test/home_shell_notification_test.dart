import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:omp_remote/remote/app_state.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/remote/remote_client.dart';
import 'package:omp_remote/ui/home_shell.dart';
import 'package:omp_remote/ui/session_page.dart';
import 'package:omp_remote/ui/theme.dart';

class _Client extends Fake implements RemoteClient {
  final StreamController<JsonMap> _frames = StreamController.broadcast();
  final subscriptions = <(String, String)>[];
  bool open = true;

  @override
  bool get isOpen => open;

  @override
  Stream<JsonMap> get frames => _frames.stream;

  @override
  Future<String> subscribe(
    String instanceId,
    String sessionId, {
    int? afterSeq,
    List<String> recoverActionIds = const [],
    String? id,
  }) async {
    subscriptions.add((instanceId, sessionId));
    return 'subscription';
  }

  @override
  Future<void> unsubscribe(String instanceId) async {}
}

class _App extends RemoteAppState {
  _App(this.testClient, this._instances) {
    authenticated = true;
  }

  final _Client testClient;
  final List<RemoteInstance> _instances;

  @override
  RemoteClient get client => testClient;

  @override
  List<RemoteInstance> get instances => List.unmodifiable(_instances);

  @override
  Future<void> refreshInstances() async {}

  void completeReconnect() {
    testClient.open = true;
    final pending = takePendingOpen();
    if (pending != null) openNotification(pending);
  }
}

void main() {
  testWidgets('cold and warm taps open the notification session', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(360, 780);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    for (final coldStart in [true, false]) {
      final client = _Client();
      final app = _App(client, const [
        RemoteInstance(
          instanceId: 'omp-a',
          computerId: 'computer-a',
          computerLabel: '工作站 A',
          ownerId: 'owner-a',
          ownerName: '我',
          online: true,
          status: InstanceStatus(
            sessionId: 'current-session',
            project: '/project',
            title: '活动会话',
            state: InstanceState.idle,
          ),
        ),
      ]);
      final event = RemoteNotification(
        kind: 'complete',
        instanceId: 'omp-a',
        sessionId: 'notification-session',
        at: 100,
      );
      if (coldStart) app.openNotification(event);

      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: HomeShell(app: app),
        ),
      );
      if (!coldStart) app.openNotification(event);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));

      final sessionPage = tester.widget<SessionPage>(find.byType(SessionPage));
      expect(sessionPage.initialSessionId, 'notification-session');
      expect(client.subscriptions, [('omp-a', 'notification-session')]);

      await tester.pumpWidget(const SizedBox.shrink());
      app.dispose();
      await client._frames.close();
    }
  });

  testWidgets(
    'deep-link tap waits safely for reconnect and opens its session',
    (tester) async {
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final client = _Client()..open = false;
      final app = _App(client, const [
        RemoteInstance(
          instanceId: 'omp-a',
          computerId: 'computer-a',
          computerLabel: '工作站 A',
          ownerId: 'owner-a',
          ownerName: '我',
          online: true,
          status: InstanceStatus(
            sessionId: 'current-session',
            project: '/project',
            title: '活动会话',
            state: InstanceState.idle,
          ),
        ),
      ]);
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: HomeShell(app: app),
        ),
      );
      final deepLink = notificationFromDeepLink(
        Uri.parse('ompremote://session/omp-a?sessionId=notification-session'),
      );
      expect(deepLink, isNotNull);
      app.openNotification(deepLink!);
      await tester.pump();
      expect(find.byType(SessionPage), findsNothing);

      app.completeReconnect();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
      await tester.pump();
      expect(tester.takeException(), isNull);
      final sessionPage = tester.widget<SessionPage>(find.byType(SessionPage));
      expect(sessionPage.initialSessionId, 'notification-session');
      expect(client.subscriptions, [('omp-a', 'notification-session')]);

      await tester.pumpWidget(const SizedBox.shrink());
      app.dispose();
      await client._frames.close();
    },
  );
}
