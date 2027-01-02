import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:package_info_plus/package_info_plus.dart';
import 'package:omp_remote/remote/app_state.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/remote/remote_client.dart';
import 'package:omp_remote/ui/home_shell.dart';
import 'package:omp_remote/ui/session_page.dart';
import 'package:omp_remote/ui/theme.dart';

class _Client extends Fake implements RemoteClient {
  final StreamController<JsonMap> _frames = StreamController.broadcast();
  final subscriptions = <(String, String)>[];
  final unsubscriptions = <String>[];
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
  Future<void> unsubscribe(String instanceId) async {
    unsubscriptions.add(instanceId);
  }

  void deliver(String instanceId, JsonMap payload) {
    _frames.add({
      'type': 'delivery',
      'instanceId': instanceId,
      'payload': payload,
    });
  }
}

class _App extends RemoteAppState {
  _App(this.testClient, this._instances) {
    authenticated = true;
  }

  final _Client testClient;
  final List<RemoteInstance> _instances;
  final _connections = StreamController<RemoteClient?>.broadcast();
  final checkedLaunchRequests = <String>[];
  RemoteLaunchRequest? launchCheckResult;
  (String, bool)? launchDecision;

  @override
  RemoteClient get client => testClient;

  @override
  List<RemoteInstance> get instances => List.unmodifiable(_instances);

  @override
  Stream<RemoteClient?> get connectionEvents => _connections.stream;

  @override
  Future<void> refreshInstances() async {}

  void updateInstance(RemoteInstance instance) {
    final index = _instances.indexWhere(
      (current) => current.instanceId == instance.instanceId,
    );
    if (index >= 0) _instances[index] = instance;
    notifyListeners();
  }

  void emitConnection(RemoteClient? client) => _connections.add(client);

  @override
  Future<RemoteLaunchRequest?> checkLaunchRequest(
    RemoteNotification event,
  ) async {
    checkedLaunchRequests.add(event.requestId ?? '');
    return launchCheckResult;
  }

  @override
  void decideLaunch(String requestId, {required bool allow}) {
    launchDecision = (requestId, allow);
  }

  @override
  void dispose() {
    unawaited(_connections.close());
    super.dispose();
  }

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
    'reopening an already visible notification session keeps its subscription',
    (tester) async {
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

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

      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: HomeShell(app: app),
        ),
      );
      app.openNotification(event);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));

      app.openNotification(event);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));

      expect(find.byType(SessionPage), findsOneWidget);
      expect(client.subscriptions, [('omp-a', 'notification-session')]);
      expect(client.unsubscriptions, isEmpty);

      Navigator.of(tester.element(find.byType(SessionPage))).pop();
      await tester.pumpAndSettle();
      expect(client.unsubscriptions, ['omp-a']);

      await tester.pumpWidget(const SizedBox.shrink());
      app.dispose();
      await client._frames.close();
    },
  );

  testWidgets(
    'notification route changes cannot switch subscriptions while instance close is pending',
    (tester) async {
      final client = _Client();
      final app = _App(client, [
        const RemoteInstance(
          instanceId: 'omp-a',
          computerId: 'computer-a',
          computerLabel: '工作站 A',
          ownerId: 'owner-a',
          ownerName: '我',
          online: true,
          status: InstanceStatus(
            sessionId: 'session-a',
            project: '/project-a',
            title: '会话 A',
            state: InstanceState.idle,
          ),
        ),
        const RemoteInstance(
          instanceId: 'omp-b',
          computerId: 'computer-b',
          computerLabel: '工作站 B',
          ownerId: 'owner-b',
          ownerName: '同事',
          online: true,
          status: InstanceStatus(
            sessionId: 'session-b',
            project: '/project-b',
            title: '会话 B',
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
      app.openNotification(
        RemoteNotification(
          kind: 'complete',
          instanceId: 'omp-a',
          sessionId: 'session-a',
          at: 100,
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(client.subscriptions, [('omp-a', 'session-a')]);
      expect(SessionPage.beginInstanceClose(app, 'omp-a'), isTrue);

      app.openNotification(
        RemoteNotification(
          kind: 'complete',
          instanceId: 'omp-b',
          sessionId: 'session-b',
          at: 101,
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(find.byType(SessionPage), findsOneWidget);
      expect(client.subscriptions, [('omp-a', 'session-a')]);

      SessionPage.endInstanceClose(app, 'omp-a');
      app.openNotification(
        RemoteNotification(
          kind: 'complete',
          instanceId: 'omp-b',
          sessionId: 'session-b',
          at: 102,
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(find.byType(SessionPage), findsNWidgets(2));
      expect(client.subscriptions, [
        ('omp-a', 'session-a'),
        ('omp-b', 'session-b'),
      ]);

      await tester.pumpWidget(const SizedBox.shrink());
      app.dispose();
      await client._frames.close();
    },
  );

  testWidgets(
    'covered session pages cannot reclaim the relay on status or connection changes',
    (tester) async {
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      PackageInfo.setMockInitialValues(
        appName: 'OMP Remote',
        packageName: 'dev.ohmypi.omp_remote',
        version: '0.2.8',
        buildNumber: '11',
        buildSignature: '',
      );

      RemoteInstance instance(String id, {String? sessionId}) => RemoteInstance(
        instanceId: id,
        computerId: 'computer-$id',
        computerLabel: '工作站 $id',
        ownerId: 'owner-$id',
        ownerName: '我',
        online: true,
        status: InstanceStatus(
          sessionId: sessionId ?? 'session-$id',
          project: '/project',
          title: '活动会话',
          state: InstanceState.idle,
        ),
      );

      RemoteNotification notification(String id) => RemoteNotification(
        kind: 'complete',
        instanceId: id,
        sessionId: 'session-$id',
        at: 100,
      );

      final client = _Client();
      final app = _App(client, [instance('a'), instance('b'), instance('c')]);
      Future<void> open(RemoteNotification event) async {
        app.openNotification(event);
        await tester.pump();
        await tester.pump(const Duration(seconds: 1));
        await tester.pump();
      }

      Future<void> emitConnection(RemoteClient? nextClient) async {
        app.emitConnection(nextClient);
        await tester.pump();
        await tester.runAsync(() async {
          await Future<void>.delayed(Duration.zero);
          await Future<void>.delayed(Duration.zero);
        });
        await tester.pump();
      }

      Future<void> enterDraft(String draft) async {
        await tester.enterText(
          find.byKey(const ValueKey('session-composer')),
          draft,
        );
        FocusScope.of(
          tester.element(find.byKey(const ValueKey('session-composer'))),
        ).unfocus();
        await tester.pump();
      }

      Future<void> popSessionPage() async {
        Navigator.of(
          tester.element(find.byType(SessionPage, skipOffstage: false).last),
        ).pop();
        await tester.pump();
        await tester.pump(const Duration(seconds: 1));
        await tester.pump();
      }

      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: HomeShell(app: app),
        ),
      );
      await open(notification('a'));
      client.deliver('a', {
        'type': 'snapshot',
        'sessionId': 'session-a',
        'seq': 1,
        'branchRevision': 1,
        'blocks': const [],
        'rights': {'mode': 'owner'},
        'status': instance('a').status.toJson(),
      });
      await tester.pump();
      await enterDraft('A 的旧会话草稿');
      await open(notification('c'));
      await open(notification('b'));

      expect(client.subscriptions, [
        ('a', 'session-a'),
        ('c', 'session-c'),
        ('b', 'session-b'),
      ]);
      app
        ..updateInstance(instance('a', sessionId: 'session-a2'))
        ..updateInstance(instance('c', sessionId: 'session-c2'));
      await tester.pump();
      expect(client.subscriptions, [
        ('a', 'session-a'),
        ('c', 'session-c'),
        ('b', 'session-b'),
      ]);

      client.open = false;
      await emitConnection(null);
      client.open = true;
      await emitConnection(client);
      expect(client.subscriptions.last, ('b', 'session-b'));
      await emitConnection(client);
      expect(client.subscriptions.last, ('b', 'session-b'));
      expect(client.subscriptions, [
        ('a', 'session-a'),
        ('c', 'session-c'),
        ('b', 'session-b'),
        ('b', 'session-b'),
        ('b', 'session-b'),
      ]);

      await popSessionPage();
      expect(client.subscriptions.last, ('c', 'session-c2'));
      await popSessionPage();
      expect(client.subscriptions.last, ('a', 'session-a2'));

      app.updateInstance(instance('a', sessionId: 'session-a'));
      await tester.pump();
      expect(client.subscriptions.last, ('a', 'session-a'));
      client.deliver('a', {
        'type': 'snapshot',
        'sessionId': 'session-a',
        'seq': 1,
        'branchRevision': 1,
        'blocks': const [],
        'rights': {'mode': 'owner'},
        'status': instance('a').status.toJson(),
      });
      await tester.pump();
      expect(
        tester
            .widget<TextField>(find.byKey(const ValueKey('session-composer')))
            .controller!
            .text,
        'A 的旧会话草稿',
      );

      final sessionContext = tester.element(find.byType(SessionPage));
      unawaited(
        showModalBottomSheet<void>(
          context: sessionContext,
          builder: (_) => const SizedBox(height: 100),
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
      await tester.pump();
      expect(ModalRoute.of(sessionContext)?.isCurrent, isFalse);
      await open(notification('b'));
      await popSessionPage();
      expect(ModalRoute.of(sessionContext)?.isCurrent, isFalse);
      expect(client.subscriptions.last, ('a', 'session-a'));
      final previousSubscriptions = client.subscriptions.length;
      client.open = false;
      await emitConnection(null);
      client.open = true;
      await emitConnection(client);
      expect(client.subscriptions.length, previousSubscriptions + 1);
      expect(client.subscriptions.last, ('a', 'session-a'));
      client.deliver('a', {
        'type': 'snapshot',
        'sessionId': 'session-a',
        'seq': 2,
        'branchRevision': 1,
        'blocks': const [],
        'rights': {'mode': 'owner'},
        'status': instance('a', sessionId: 'session-a').status.toJson(),
      });
      await tester.pump();
      Navigator.of(sessionContext).pop();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
      await tester.pump();

      await open(notification('b'));
      await open(notification('a'));
      expect(client.subscriptions.last, ('a', 'session-a'));
      expect(client.unsubscriptions.last, 'b');
      expect(
        tester
            .widget<TextField>(find.byKey(const ValueKey('session-composer')))
            .controller!
            .text,
        'A 的旧会话草稿',
      );

      await tester.pumpWidget(const SizedBox.shrink());
      app.dispose();
      await client._frames.close();
    },
  );

  testWidgets(
    'same-instance notification reuses the top route and back restores its draft',
    (tester) async {
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final client = _Client();
      final instance = const RemoteInstance(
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
      );
      final app = _App(client, [instance]);
      final eventA = RemoteNotification(
        kind: 'complete',
        instanceId: instance.instanceId,
        sessionId: 'session-a',
        at: 100,
      );

      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: HomeShell(app: app),
        ),
      );
      app.openNotification(eventA);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(client.subscriptions, [('omp-a', 'session-a')]);
      final routeA = SessionPage.openRouteForInstance(app, instance.instanceId);
      expect(routeA, isNotNull);
      client.deliver('omp-a', {
        'type': 'snapshot',
        'sessionId': 'session-a',
        'seq': 1,
        'branchRevision': 1,
        'blocks': const [],
        'rights': {'mode': 'owner'},
        'status': instance.status.toJson(),
      });
      await tester.pump();
      await tester.enterText(
        find.byKey(const ValueKey('session-composer')),
        'A 的草稿',
      );
      FocusScope.of(
        tester.element(find.byKey(const ValueKey('session-composer'))),
      ).unfocus();
      await tester.pump();

      final navigator = Navigator.of(tester.element(find.byType(SessionPage)));
      final routeB = MaterialPageRoute<void>(
        builder: (_) => SessionPage(
          app: app,
          instance: instance,
          initialSessionId: 'session-b',
        ),
      );
      unawaited(navigator.push<void>(routeB));
      await tester.pump(const Duration(milliseconds: 400));
      await tester.pump();
      expect(
        SessionPage.openRouteForInstance(app, instance.instanceId),
        same(routeB),
      );
      expect(
        tester
            .widgetList<SessionPage>(
              find.byType(SessionPage, skipOffstage: false),
            )
            .last
            .initialSessionId,
        'session-b',
      );
      expect(client.subscriptions, [
        ('omp-a', 'session-a'),
        ('omp-a', 'session-b'),
      ]);

      app.openNotification(eventA);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(find.byType(SessionPage, skipOffstage: false), findsNWidgets(2));
      expect(
        tester
            .widgetList<SessionPage>(
              find.byType(SessionPage, skipOffstage: false),
            )
            .last
            .initialSessionId,
        'session-b',
      );
      expect(client.subscriptions, [
        ('omp-a', 'session-a'),
        ('omp-a', 'session-b'),
      ]);

      Navigator.of(
        tester.element(find.byType(SessionPage, skipOffstage: false).last),
      ).pop();
      await tester.pumpAndSettle();
      expect(find.byType(SessionPage, skipOffstage: false), findsOneWidget);
      expect(
        SessionPage.openRouteForInstance(app, instance.instanceId),
        same(routeA),
      );
      expect(
        tester.widget<SessionPage>(find.byType(SessionPage)).initialSessionId,
        'session-a',
      );
      expect(
        tester
            .widget<TextField>(find.byKey(const ValueKey('session-composer')))
            .controller!
            .text,
        'A 的草稿',
      );
      expect(client.subscriptions, [
        ('omp-a', 'session-a'),
        ('omp-a', 'session-b'),
        ('omp-a', 'session-a'),
      ]);
      expect(client.unsubscriptions, ['omp-a']);

      app.openNotification(eventA);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(find.byType(SessionPage, skipOffstage: false), findsOneWidget);
      expect(client.subscriptions, [
        ('omp-a', 'session-a'),
        ('omp-a', 'session-b'),
        ('omp-a', 'session-a'),
      ]);

      await tester.pumpWidget(const SizedBox.shrink());
      app.dispose();
      await client._frames.close();
    },
  );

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

  testWidgets(
    'launch notification rechecks request and shows computer-scoped one-shot approval',
    (tester) async {
      final client = _Client();
      final app = _App(client, const [])
        ..identityId = 'owner-a'
        ..launchCheckResult = RemoteLaunchRequest(
          requestId: 'launch-1',
          computerId: 'computer-a',
          computerLabel: '工作站 A',
          projectId: 'opaque-a',
          projectLabel: '/work/a',
          ownerId: 'owner-a',
          requesterIdentityId: 'guest-b',
          requesterName: '小周',
          model: 'provider/model-a',
          effort: 'medium',
          expiresAt: DateTime.now().millisecondsSinceEpoch + 20000,
          state: 'pending',
        );
      final notification = RemoteNotification(
        kind: 'launch_request',
        instanceId: 'computer-a',
        sessionId: '',
        requestId: 'launch-1',
        at: 100,
        computerId: 'computer-a',
        computerLabel: '工作站 A',
        projectId: 'opaque-a',
        projectLabel: '/work/a',
        ownerId: 'owner-a',
        requesterIdentityId: 'guest-b',
        requesterName: '小周',
        expiresAt: 1,
      );
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: HomeShell(app: app),
        ),
      );
      app.openNotification(notification);
      await tester.pumpAndSettle();

      expect(app.checkedLaunchRequests, ['launch-1']);
      expect(find.textContaining('工作站 A'), findsOneWidget);
      expect(find.textContaining('/work/a'), findsOneWidget);
      await tester.tap(find.text('允许一次'));
      await tester.pump();
      expect(app.launchDecision, ('launch-1', true));

      await tester.pumpWidget(const SizedBox.shrink());
      app.dispose();
      await client._frames.close();
    },
  );

  testWidgets(
    'expired launch notification does not recreate a pending request',
    (tester) async {
      final client = _Client();
      final app = _App(client, const [])
        ..identityId = 'owner-a'
        ..launchCheckResult = null;
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: HomeShell(app: app),
        ),
      );
      app.openNotification(
        const RemoteNotification(
          kind: 'launch_request',
          instanceId: 'computer-a',
          sessionId: '',
          requestId: 'expired-1',
          at: 100,
          computerId: 'computer-a',
          ownerId: 'owner-a',
          requesterIdentityId: 'guest-b',
          expiresAt: 1,
        ),
      );
      await tester.pumpAndSettle();

      expect(app.checkedLaunchRequests, ['expired-1']);
      expect(find.byType(AlertDialog), findsNothing);
      expect(find.text('此新建请求已失效或已处理'), findsOneWidget);

      await tester.pumpWidget(const SizedBox.shrink());
      app.dispose();
      await client._frames.close();
    },
  );
}
