import 'dart:async';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:omp_remote/remote/app_state.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/remote/remote_client.dart';
import 'package:omp_remote/ui/instances_page.dart';
import 'package:omp_remote/ui/session_page.dart';
import 'package:omp_remote/ui/theme.dart';

const _launcher = LauncherPresence(
  computerId: 'computer-1',
  label: 'Gentoo 工作站',
  ownerId: 'owner-1',
  ownerName: '小林',
  projects: [
    LauncherProject(
      projectId: 'project-opaque',
      label: '/work/omp-demo',
      models: ['openai-codex/gpt-6-luna'],
      effortsByModel: {
        'openai-codex/gpt-6-luna': ['low', 'medium'],
      },
    ),
  ],
);

class _OpenClient extends Fake implements RemoteClient {
  final StreamController<JsonMap> _frames = StreamController.broadcast();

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
  }) async => 'subscription';

  @override
  Future<void> unsubscribe(String instanceId) async {}

  @override
  Future<void> close() => _frames.close();
}

class _UnwiredHttpClient extends Fake implements HttpClient {}

class _InstancesApp extends RemoteAppState {
  _InstancesApp({
    required this.testLaunchers,
    this.testInstances = const [],
    this.testRequests = const [],
  }) : super.testing(httpClient: _UnwiredHttpClient());

  List<LauncherPresence> testLaunchers;
  final List<RemoteInstance> testInstances;
  final List<RemoteLaunchRequest> testRequests;
  final _OpenClient openClient = _OpenClient();
  Map<String, Object?>? submitted;
  (String, bool)? decision;

  @override
  RemoteClient? get client => openClient;

  @override
  bool get instancesLoaded => true;

  @override
  bool get launchersLoaded => true;

  @override
  List<RemoteInstance> get instances => testInstances;

  @override
  List<LauncherPresence> get launchers => testLaunchers;

  @override
  List<RemoteLaunchRequest> get launchRequests => testRequests;

  @override
  Future<void> refreshInstances() async {}

  @override
  Future<void> refreshLaunchers() async {}

  @override
  String requestLaunch({
    required String computerId,
    required String projectId,
    String? model,
    String? effort,
  }) {
    submitted = {
      'computerId': computerId,
      'projectId': projectId,
      'model': ?model,
      'effort': ?effort,
    };
    return 'request-1';
  }

  @override
  void decideLaunch(String requestId, {required bool allow}) {
    decision = (requestId, allow);
  }
}

Future<void> _pumpPage(WidgetTester tester, _InstancesApp app) async {
  await tester.pumpWidget(
    MaterialApp(
      theme: buildRemoteTheme(),
      home: Scaffold(body: InstancesPage(app: app)),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  testWidgets(
    'empty session list shows ready launcher and separate create flow',
    (tester) async {
      final app = _InstancesApp(testLaunchers: const [_launcher]);
      addTearDown(app.dispose);
      await _pumpPage(tester, app);

      expect(find.text('电脑已就绪，还没有会话'), findsOneWidget);
      await tester.tap(find.byTooltip('新建实例'));
      await tester.pumpAndSettle();
      expect(find.text('新建实例'), findsNWidgets(2));
      expect(find.text('/work/omp-demo'), findsOneWidget);
      expect(find.text('使用电脑默认模型'), findsOneWidget);
      expect(find.text('使用电脑默认强度'), findsOneWidget);
      expect(find.text('请求所有者批准'), findsOneWidget);
    },
  );

  testWidgets('offline launcher is distinct and can be retried', (
    tester,
  ) async {
    final app = _InstancesApp(testLaunchers: const []);
    addTearDown(app.dispose);
    await _pumpPage(tester, app);

    expect(find.text('暂未发现可用电脑'), findsOneWidget);
    await tester.tap(find.byTooltip('新建实例'));
    await tester.pumpAndSettle();
    expect(find.textContaining('没有在线的 launcher'), findsOneWidget);
    expect(find.text('重新查找电脑'), findsOneWidget);
  });

  testWidgets('model-specific effort selection submits only allowed values', (
    tester,
  ) async {
    final app = _InstancesApp(testLaunchers: const [_launcher]);
    addTearDown(app.dispose);
    await _pumpPage(tester, app);
    await tester.tap(find.byTooltip('新建实例'));
    await tester.pumpAndSettle();

    final dropdowns = find.byType(DropdownButtonFormField<String>);
    expect(dropdowns, findsNWidgets(4));
    await tester.tap(dropdowns.at(2));
    await tester.pumpAndSettle();
    await tester.tap(find.text('openai-codex/gpt-6-luna').last);
    await tester.pumpAndSettle();
    await tester.tap(dropdowns.at(3));
    await tester.pumpAndSettle();
    expect(find.text('medium'), findsWidgets);
    expect(find.text('high'), findsNothing);
    await tester.tap(find.text('medium').last);
    await tester.pumpAndSettle();
    await tester.tap(find.text('请求所有者批准'));
    await tester.pumpAndSettle();

    expect(app.submitted, {
      'computerId': 'computer-1',
      'projectId': 'project-opaque',
      'model': 'openai-codex/gpt-6-luna',
      'effort': 'medium',
    });
  });

  testWidgets('owner sees one-shot approval and no control grant language', (
    tester,
  ) async {
    final request = RemoteLaunchRequest(
      requestId: 'launch-42',
      computerId: 'computer-1',
      projectId: 'project-opaque',
      projectLabel: '/work/omp-demo',
      computerLabel: 'Gentoo 工作站',
      ownerId: 'owner-1',
      requesterIdentityId: 'guest-2',
      requesterName: '小周',
      model: 'openai-codex/gpt-6-luna',
      effort: 'medium',
      expiresAt: DateTime.now().millisecondsSinceEpoch + 20000,
      state: 'pending',
    );
    final app = _InstancesApp(
      testLaunchers: const [_launcher],
      testRequests: [request],
    )..identityId = 'owner-1';
    addTearDown(app.dispose);
    await _pumpPage(tester, app);

    expect(find.text('新建实例请求'), findsOneWidget);
    expect(find.textContaining('小周'), findsOneWidget);
    expect(find.text('仅批准本次新建，不授予控制权。'), findsOneWidget);
    await tester.tap(find.text('允许一次'));
    await tester.pump();
    expect(app.decision, ('launch-42', true));
  });

  testWidgets('removed project falls back to an allowed default option', (
    tester,
  ) async {
    const twoProjects = LauncherPresence(
      computerId: 'computer-1',
      label: 'Gentoo 工作站',
      ownerId: 'owner-1',
      ownerName: '小林',
      projects: [
        LauncherProject(
          projectId: 'project-a',
          label: '/work/a',
          models: ['provider/model-a'],
          effortsByModel: {
            'provider/model-a': ['low'],
          },
        ),
        LauncherProject(
          projectId: 'project-b',
          label: '/work/b',
          models: ['provider/model-b'],
          effortsByModel: {
            'provider/model-b': ['high'],
          },
        ),
      ],
    );
    final app = _InstancesApp(testLaunchers: [twoProjects])
      ..identityId = 'owner-1';
    addTearDown(app.dispose);
    await _pumpPage(tester, app);
    await tester.tap(find.byTooltip('新建实例'));
    await tester.pumpAndSettle();
    final projectDropdown = find.byType(DropdownButtonFormField<String>).at(1);
    await tester.tap(projectDropdown);
    await tester.pumpAndSettle();
    await tester.tap(find.text('/work/b').last);
    await tester.pumpAndSettle();
    await tester.tap(find.byType(DropdownButtonFormField<String>).at(2));
    await tester.pumpAndSettle();
    expect(find.text('provider/model-b'), findsWidgets);
    expect(find.text('provider/model-a'), findsNothing);
    await tester.tap(find.text('provider/model-b').last);
    await tester.pumpAndSettle();
    await tester.tap(find.byType(DropdownButtonFormField<String>).at(3));
    await tester.pumpAndSettle();
    expect(find.text('high'), findsWidgets);
    expect(find.text('low'), findsNothing);
    await tester.tap(find.text('high').last);
    await tester.pumpAndSettle();

    app.testLaunchers = [
      const LauncherPresence(
        computerId: 'computer-1',
        label: 'Gentoo 工作站',
        ownerId: 'owner-1',
        ownerName: '小林',
        projects: [
          LauncherProject(
            projectId: 'project-a',
            label: '/work/a',
            models: ['provider/model-a'],
            effortsByModel: {
              'provider/model-a': ['low'],
            },
          ),
        ],
      ),
    ];
    app.notifyListeners();
    await tester.pumpAndSettle();
    expect(find.text('/work/a'), findsOneWidget);
    await tester.tap(find.text('创建实例'));
    await tester.pumpAndSettle();

    expect(app.submitted?['projectId'], 'project-a');
    expect(app.submitted?.containsKey('model'), isFalse);
    expect(app.submitted?.containsKey('effort'), isFalse);
  });

  testWidgets(
    'starting is not reported as success; acknowledged instance opens by instanceId',
    (tester) async {
      const remoteInstance = RemoteInstance(
        instanceId: 'tmux-instance-uuid',
        computerId: 'computer-1',
        computerLabel: 'Gentoo 工作站',
        ownerId: 'owner-1',
        ownerName: '小林',
        online: true,
        status: InstanceStatus(
          sessionId: 'omp-session-id',
          project: '/work/omp-demo',
          title: '新建会话',
          state: InstanceState.idle,
        ),
      );
      final starting = RemoteLaunchRequest(
        requestId: 'launch-starting',
        computerId: 'computer-1',
        computerLabel: 'Gentoo 工作站',
        projectId: 'project-opaque',
        projectLabel: '/work/omp-demo',
        ownerId: 'owner-1',
        requesterIdentityId: 'guest-1',
        expiresAt: DateTime.now().millisecondsSinceEpoch + 20000,
        state: 'starting',
        instanceId: 'tmux-instance-uuid',
        sessionId: 'omp-session-id',
      );
      final waitingApp = _InstancesApp(
        testLaunchers: const [_launcher],
        testRequests: [starting],
      );
      addTearDown(waitingApp.dispose);
      addTearDown(waitingApp.openClient.close);
      await _pumpPage(tester, waitingApp);
      expect(find.textContaining('等待实例上线'), findsOneWidget);
      expect(find.textContaining('实例已就绪'), findsNothing);
      expect(tester.takeException(), isNull);

      final registeredApp = _InstancesApp(
        testLaunchers: const [_launcher],
        testInstances: const [remoteInstance],
        testRequests: [starting.copyWith(state: 'started')],
      );
      addTearDown(registeredApp.dispose);
      addTearDown(registeredApp.openClient.close);
      await _pumpPage(tester, registeredApp);
      await tester.tap(
        find.textContaining('Gentoo 工作站 · /work/omp-demo · 实例已就绪'),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));

      final session = tester.widget<SessionPage>(find.byType(SessionPage));
      expect(session.instance.instanceId, 'tmux-instance-uuid');
      expect(session.initialSessionId, 'omp-session-id');
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'narrow keyboard-inset view remains scrollable without overflow',
    (tester) async {
      tester.view.physicalSize = const Size(320, 640);
      tester.view.devicePixelRatio = 1;
      tester.view.viewInsets = const FakeViewPadding(bottom: 286);
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetViewInsets);
      final app = _InstancesApp(testLaunchers: const [_launcher]);
      addTearDown(app.dispose);
      await _pumpPage(tester, app);
      await tester.tap(find.byTooltip('新建实例'));
      await tester.pumpAndSettle();

      expect(find.text('项目目录'), findsOneWidget);
      expect(find.text('推理强度'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );
}
