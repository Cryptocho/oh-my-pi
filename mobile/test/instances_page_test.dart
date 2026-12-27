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

const _ownerDirectoryLauncher = LauncherPresence(
  computerId: 'computer-1',
  label: 'Gentoo 工作站',
  ownerId: 'owner-1',
  ownerName: '小林',
  directoryMode: 'owner',
  projects: [],
);

const _shortcutLauncher = LauncherPresence(
  computerId: 'computer-1',
  label: 'Gentoo 工作站',
  ownerId: 'owner-1',
  ownerName: '小林',
  directoryMode: 'owner',
  projects: [
    LauncherProject(projectId: 'root-one', label: '/allowed/one'),
    LauncherProject(projectId: 'root-two', label: '/safe/two'),
  ],
);

const _defaultOnlyLauncher = LauncherPresence(
  computerId: 'computer-1',
  label: 'Gentoo 工作站',
  ownerId: 'owner-1',
  ownerName: '小林',
  projects: [
    LauncherProject(projectId: 'default-only', label: '/work/default-only'),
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
    Map<String, List<String>>? storedOrders,
  }) : storedOrders = storedOrders ?? {},
       super.testing(httpClient: _UnwiredHttpClient());

  List<LauncherPresence> testLaunchers;
  List<RemoteInstance> testInstances;
  final List<RemoteLaunchRequest> testRequests;
  final Map<String, List<String>> storedOrders;
  final _OpenClient openClient = _OpenClient();
  Map<String, Object?>? submitted;
  final List<Map<String, Object?>> submittedDirectories = [];
  final List<({String action, String? path, String? name, int? offset})>
  directoryCalls = [];
  (String, bool)? decision;
  Completer<List<String>>? pendingOrderRead;
  Completer<LaunchDirectoryResult>? pendingInitialDirectory;
  List<String>? testStartingDirectories;
  final Map<String, Completer<LaunchDirectoryResult>> pendingDirectoryLists =
      {};
  bool failNextDirectoryList = false;
  int testLauncherRevision = 0;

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
  int launcherRevisionFor(String computerId) => testLauncherRevision;

  @override
  List<RemoteLaunchRequest> get launchRequests => testRequests;

  @override
  Future<void> refreshInstances() async {}

  @override
  Future<void> refreshLaunchers() async {}

  @override
  Future<List<String>> loadInstanceOrder(String computerId) =>
      pendingOrderRead?.future ?? Future.value(storedOrders[computerId] ?? []);

  @override
  Future<void> saveInstanceOrder(
    String computerId,
    List<String> instanceIds,
  ) async {
    storedOrders[computerId] = List.of(instanceIds);
  }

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
  Future<LaunchDirectoryResult> requestLaunchDirectory({
    required String computerId,
    required String action,
    String? path,
    String? name,
    int? offset,
  }) async {
    directoryCalls.add((
      action: action,
      path: path,
      name: name,
      offset: offset,
    ));
    if (action == 'list' && path == null && pendingInitialDirectory != null) {
      return pendingInitialDirectory!.future;
    }
    if (action == 'list' && path != null) {
      final pending = pendingDirectoryLists[path];
      if (pending != null) return pending.future;
    }
    if (action == 'list' && failNextDirectoryList) {
      failNextDirectoryList = false;
      return LaunchDirectoryResult(
        requestId: 'directory-request',
        computerId: computerId,
        action: action,
        state: 'rejected',
        startingDirectories: path == null ? testStartingDirectories : null,
        message: '没有权限读取此目录。',
      );
    }
    final currentPath =
        path ?? testStartingDirectories?.firstOrNull ?? '/home/小林/工作区';
    if (action == 'mkdir') {
      return LaunchDirectoryResult(
        requestId: 'directory-request',
        computerId: computerId,
        action: action,
        state: 'ok',
        path: '$currentPath/$name',
      );
    }
    if (action == 'select') {
      final secondProject =
          currentPath.contains('项目 二') || currentPath.startsWith('/safe/two');
      final models = [secondProject ? 'provider/model-b' : 'provider/model-a'];
      return LaunchDirectoryResult(
        requestId: 'directory-request',
        computerId: computerId,
        action: action,
        state: 'ok',
        path: currentPath,
        directoryId: 'directory-$currentPath',
        models: models,
        effortsByModel: {
          models.single: [secondProject ? 'high' : 'medium'],
        },
      );
    }
    final pageOffset = offset ?? 0;
    final entries = currentPath == '/allowed'
        ? const [
            LaunchDirectoryEntry(
              name: 'one',
              path: '/allowed/one',
              isDirectory: true,
            ),
            LaunchDirectoryEntry(
              name: 'sibling',
              path: '/allowed/sibling',
              isDirectory: true,
            ),
          ]
        : currentPath == '/allowed/one'
        ? const [
            LaunchDirectoryEntry(
              name: 'one-child',
              path: '/allowed/one/one-child',
              isDirectory: true,
            ),
            LaunchDirectoryEntry(
              name: 'escape-link',
              path: '/outside/secret',
              isDirectory: true,
            ),
          ]
        : currentPath == '/allowed/one/one-child'
        ? const [
            LaunchDirectoryEntry(
              name: 'deep',
              path: '/allowed/one/one-child/deep',
              isDirectory: true,
            ),
          ]
        : currentPath == '/safe/two'
        ? const [
            LaunchDirectoryEntry(
              name: 'two-child',
              path: '/safe/two/two-child',
              isDirectory: true,
            ),
          ]
        : currentPath == '/home/小林/工作区'
        ? pageOffset == 0
              ? List.generate(
                  100,
                  (index) => LaunchDirectoryEntry(
                    name: '项目 ${index.toString().padLeft(3, '0')}',
                    path: '/home/小林/工作区/项目 ${index.toString().padLeft(3, '0')}',
                    isDirectory: true,
                  ),
                )
              : pageOffset == 100
              ? const [
                  LaunchDirectoryEntry(
                    name: '项目 100',
                    path: '/home/小林/工作区/项目 100',
                    isDirectory: true,
                  ),
                ]
              : const <LaunchDirectoryEntry>[]
        : const <LaunchDirectoryEntry>[];
    return LaunchDirectoryResult(
      requestId: 'directory-request',
      computerId: computerId,
      action: action,
      state: 'ok',
      path: currentPath,
      entries: entries,
      startingDirectories: path == null ? testStartingDirectories : null,
      offset: pageOffset,
      hasMore: currentPath == '/home/小林/工作区' && pageOffset == 0,
    );
  }

  @override
  String requestDirectoryLaunch({
    required String computerId,
    required String directoryId,
    required String path,
    String? model,
    String? effort,
  }) {
    submitted = {
      'computerId': computerId,
      'directoryId': directoryId,
      'path': path,
      'model': ?model,
      'effort': ?effort,
    };
    submittedDirectories.add(Map<String, Object?>.from(submitted!));
    return 'directory-request-1';
  }

  @override
  void decideLaunch(String requestId, {required bool allow}) {
    decision = (requestId, allow);
  }
}

Future<void> _pumpPage(
  WidgetTester tester,
  _InstancesApp app, {
  Size? screenSize,
}) async {
  if (screenSize != null) {
    tester.view.physicalSize = screenSize;
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
  }
  await tester.pumpWidget(
    MaterialApp(
      theme: buildRemoteTheme(),
      home: Scaffold(
        body: ListenableBuilder(
          listenable: app,
          builder: (context, _) => InstancesPage(app: app),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

RemoteInstance _session(
  String id, {
  required String project,
  String computerId = 'computer-1',
  String computerLabel = 'Gentoo 工作站',
  String ownerId = 'owner-1',
  String ownerName = '小林',
  InstanceState state = InstanceState.idle,
}) => RemoteInstance(
  instanceId: id,
  computerId: computerId,
  computerLabel: computerLabel,
  ownerId: ownerId,
  ownerName: ownerName,
  online: true,
  status: InstanceStatus(
    sessionId: 'session-$id',
    project: project,
    title: '会话 $id',
    state: state,
  ),
);

List<String> _visibleProjectOrder(WidgetTester tester, List<String> projects) {
  final visible = projects
      .where((project) => find.text(project).evaluate().isNotEmpty)
      .toList();
  visible.sort(
    (a, b) => tester
        .getTopLeft(find.text(a))
        .dy
        .compareTo(tester.getTopLeft(find.text(b)).dy),
  );
  return visible;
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

  testWidgets('empty model catalog explains computer defaults', (tester) async {
    final app = _InstancesApp(testLaunchers: const [_defaultOnlyLauncher]);
    addTearDown(app.dispose);
    await _pumpPage(tester, app);
    await tester.tap(find.byTooltip('新建实例'));
    await tester.pumpAndSettle();

    expect(find.text('/work/default-only'), findsOneWidget);
    expect(find.text('使用电脑默认模型'), findsOneWidget);
    expect(find.text('使用电脑默认强度'), findsOneWidget);
    expect(find.text('当前项目或目录使用电脑配置的默认模型和推理强度。'), findsOneWidget);
    expect(find.text('先选模型，再选推理强度。'), findsNothing);
    expect(tester.takeException(), isNull);
  });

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

  testWidgets(
    'owner browses Chinese paths, retries, creates a folder, and launches with location models',
    (tester) async {
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1;
      tester.view.viewInsets = const FakeViewPadding(bottom: 248);
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetViewInsets);
      final app = _InstancesApp(testLaunchers: const [_ownerDirectoryLauncher])
        ..identityId = 'owner-1';
      app.failNextDirectoryList = true;
      addTearDown(app.dispose);
      await _pumpPage(tester, app);
      await tester.tap(find.byTooltip('新建实例'));
      await tester.pumpAndSettle();

      expect(find.text('没有权限读取此目录。'), findsOneWidget);
      await tester.ensureVisible(find.text('重试'));
      await tester.tap(find.text('重试'));
      await tester.pumpAndSettle();
      expect(find.text('/home/小林/工作区'), findsWidgets);
      expect(find.text('已显示 100 个子目录'), findsOneWidget);
      await tester.ensureVisible(find.text('加载更多目录'));
      await tester.tap(find.text('加载更多目录'));
      await tester.pumpAndSettle();
      expect(find.text('已显示 101 个子目录'), findsOneWidget);
      final directoryList = tester.widget<ListView>(find.byType(ListView));
      expect(
        (directoryList.childrenDelegate as SliverChildBuilderDelegate)
            .estimatedChildCount,
        201,
      );

      final pathField = find.byKey(const ValueKey('launch-directory-path'));
      await tester.ensureVisible(pathField);
      await tester.enterText(pathField, '/home/小林/工作区/项目 二');
      await tester.pump();
      await tester.ensureVisible(find.text('打开路径'));
      await tester.tap(find.text('打开路径'));
      await tester.pumpAndSettle();
      expect(find.text('/home/小林/工作区/项目 二'), findsWidgets);

      await tester.ensureVisible(find.text('新建文件夹'));
      await tester.tap(find.text('新建文件夹'));
      await tester.pumpAndSettle();
      final folderField = find.byKey(const ValueKey('launch-folder-name'));
      await tester.ensureVisible(folderField);
      await tester.enterText(folderField, '新建的工作区');
      await tester.tap(find.byTooltip('创建并打开文件夹'));
      await tester.pumpAndSettle();
      expect(find.text('/home/小林/工作区/项目 二/新建的工作区'), findsWidgets);

      await tester.ensureVisible(find.text('选择此目录'));
      await tester.tap(find.text('选择此目录'));
      await tester.pumpAndSettle();
      final modelDropdown = find.byType(DropdownButtonFormField<String>).at(1);
      await tester.ensureVisible(modelDropdown);
      await tester.tap(modelDropdown);
      await tester.pumpAndSettle();
      expect(find.text('provider/model-b'), findsWidgets);
      await tester.tap(find.text('provider/model-b').last);
      await tester.pumpAndSettle();
      final effortDropdown = find.byType(DropdownButtonFormField<String>).at(2);
      await tester.ensureVisible(effortDropdown);
      await tester.tap(effortDropdown);
      await tester.pumpAndSettle();
      expect(find.text('high'), findsWidgets);
      expect(find.text('medium'), findsNothing);
      await tester.tap(find.text('high').last);
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.text('创建实例'));
      await tester.tap(find.text('创建实例'));
      await tester.pumpAndSettle();

      expect(app.submitted, {
        'computerId': 'computer-1',
        'directoryId': 'directory-/home/小林/工作区/项目 二/新建的工作区',
        'path': '/home/小林/工作区/项目 二/新建的工作区',
        'model': 'provider/model-b',
        'effort': 'high',
      });
      expect(app.directoryCalls.first, (
        action: 'list',
        path: null,
        name: null,
        offset: null,
      ));
      expect(
        app.directoryCalls,
        contains((
          action: 'mkdir',
          path: '/home/小林/工作区/项目 二',
          name: '新建的工作区',
          offset: null,
        )),
      );
      expect(
        app.directoryCalls,
        contains((
          action: 'list',
          path: '/home/小林/工作区',
          name: null,
          offset: 100,
        )),
      );
    },
  );

  testWidgets(
    'late owner directory response cannot replace a newer typed path',
    (tester) async {
      final app = _InstancesApp(testLaunchers: const [_ownerDirectoryLauncher])
        ..identityId = 'owner-1';
      addTearDown(app.dispose);
      await _pumpPage(tester, app, screenSize: const Size(360, 780));
      await tester.tap(find.byTooltip('新建实例'));
      await tester.pumpAndSettle();

      final pathField = find.byKey(const ValueKey('launch-directory-path'));
      app.pendingDirectoryLists['/srv/迟到的目录'] =
          Completer<LaunchDirectoryResult>();
      await tester.ensureVisible(pathField);
      await tester.enterText(pathField, '/srv/迟到的目录');
      await tester.pump();
      await tester.testTextInput.receiveAction(TextInputAction.go);
      await tester.pump();
      await tester.enterText(pathField, '/srv/最新目录');
      await tester.pump();
      await tester.testTextInput.receiveAction(TextInputAction.go);
      await tester.pumpAndSettle();
      expect(tester.widget<TextField>(pathField).controller?.text, '/srv/最新目录');

      app.pendingDirectoryLists['/srv/迟到的目录']!.complete(
        const LaunchDirectoryResult(
          requestId: 'late-directory-request',
          computerId: 'computer-1',
          action: 'list',
          state: 'ok',
          path: '/srv/迟到的目录',
          offset: 0,
          hasMore: false,
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      expect(tester.widget<TextField>(pathField).controller?.text, '/srv/最新目录');
    },
  );

  testWidgets(
    'typed path can be selected and used as mkdir parent without listing',
    (tester) async {
      final app = _InstancesApp(testLaunchers: const [_ownerDirectoryLauncher])
        ..identityId = 'owner-1'
        ..failNextDirectoryList = true;
      addTearDown(app.dispose);
      await _pumpPage(tester, app, screenSize: const Size(360, 780));
      await tester.tap(find.byTooltip('新建实例'));
      await tester.pumpAndSettle();
      expect(find.text('没有权限读取此目录。'), findsOneWidget);

      final pathField = find.byKey(const ValueKey('launch-directory-path'));
      await tester.ensureVisible(pathField);
      await tester.enterText(pathField, '/mnt/不可枚举的工作区');
      await tester.pump();
      expect(
        tester.widget<TextField>(pathField).controller?.text,
        '/mnt/不可枚举的工作区',
      );
      await tester.ensureVisible(find.text('选择此目录'));
      expect(
        tester
            .widget<OutlinedButton>(
              find.widgetWithText(OutlinedButton, '选择此目录'),
            )
            .onPressed,
        isNotNull,
      );
      await tester.tap(find.text('选择此目录'));
      await tester.pumpAndSettle();
      expect(
        app.directoryCalls,
        contains((
          action: 'select',
          path: '/mnt/不可枚举的工作区',
          name: null,
          offset: null,
        )),
      );
      expect(find.text('已选择目录'), findsOneWidget);
      expect(find.byKey(const ValueKey('launch-directory-path')), findsNothing);
      expect(
        app.directoryCalls.indexWhere((call) => call.action == 'select'),
        1,
      );

      await tester.tap(find.text('更改'));
      await tester.pumpAndSettle();
      await tester.ensureVisible(pathField);
      await tester.enterText(pathField, '/mnt/新建父目录');
      await tester.pump();
      await tester.ensureVisible(find.text('新建文件夹'));
      await tester.tap(find.text('新建文件夹'));
      await tester.pumpAndSettle();
      final folderField = find.byKey(const ValueKey('launch-folder-name'));
      await tester.ensureVisible(folderField);
      await tester.enterText(folderField, '子目录');
      await tester.tap(find.byTooltip('创建并打开文件夹'));
      await tester.pumpAndSettle();
      expect(
        app.directoryCalls,
        contains((
          action: 'mkdir',
          path: '/mnt/新建父目录',
          name: '子目录',
          offset: null,
        )),
      );
      expect(
        app.directoryCalls.where(
          (call) => call.action == 'list' && call.path == '/mnt/新建父目录',
        ),
        isEmpty,
      );
    },
  );

  testWidgets('launcher restart invalidates selected directory before launch', (
    tester,
  ) async {
    final app = _InstancesApp(testLaunchers: const [_ownerDirectoryLauncher])
      ..identityId = 'owner-1';
    addTearDown(app.dispose);
    await _pumpPage(tester, app, screenSize: const Size(360, 780));
    await tester.tap(find.byTooltip('新建实例'));
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('选择此目录'));
    await tester.tap(find.text('选择此目录'));
    await tester.pumpAndSettle();

    final createButton = find.widgetWithText(FilledButton, '创建实例');
    expect(tester.widget<FilledButton>(createButton).onPressed, isNotNull);
    app.testLauncherRevision++;
    app.notifyListeners();
    await tester.pumpAndSettle();
    expect(tester.widget<FilledButton>(createButton).onPressed, isNull);
  });

  testWidgets('non-owner cannot browse a free-path launcher', (tester) async {
    final app = _InstancesApp(testLaunchers: const [_ownerDirectoryLauncher])
      ..identityId = 'guest-2';
    addTearDown(app.dispose);
    await _pumpPage(tester, app);
    await tester.tap(find.byTooltip('新建实例'));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('launch-directory-path')), findsNothing);
    expect(find.text('这台电脑当前没有可选项目。'), findsOneWidget);
    expect(app.directoryCalls, isEmpty);
  });

  testWidgets(
    'non-owner still requests fixed-project approval with shortcuts',
    (tester) async {
      final app = _InstancesApp(testLaunchers: const [_shortcutLauncher])
        ..identityId = 'guest-2';
      addTearDown(app.dispose);
      await _pumpPage(tester, app);
      await tester.tap(find.byTooltip('新建实例'));
      await tester.pumpAndSettle();

      expect(find.byKey(const ValueKey('launch-directory-path')), findsNothing);
      expect(find.text('项目目录'), findsOneWidget);
      expect(find.text('启动快捷目录'), findsNothing);
      expect(find.text('请求所有者批准'), findsOneWidget);
      expect(app.directoryCalls, isEmpty);
      await tester.tap(find.byType(DropdownButtonFormField<String>).at(1));
      await tester.pumpAndSettle();
      await tester.tap(find.text('/safe/two').last);
      await tester.pumpAndSettle();
      await tester.tap(find.text('请求所有者批准'));
      await tester.pumpAndSettle();
      expect(app.submitted?['projectId'], 'root-two');
      expect(app.submitted?.containsKey('directoryId'), isFalse);
    },
  );

  testWidgets(
    'starting shortcut is only a launch point; parent sibling outside can be selected and started',
    (tester) async {
      final app = _InstancesApp(testLaunchers: const [_shortcutLauncher])
        ..identityId = 'owner-1'
        ..testStartingDirectories = const ['/allowed/one', '/safe/two'];
      addTearDown(app.dispose);
      await _pumpPage(tester, app, screenSize: const Size(360, 780));
      await tester.tap(find.byTooltip('新建实例'));
      await tester.pumpAndSettle();

      expect(find.text('启动快捷目录'), findsOneWidget);
      expect(find.text('/allowed/one'), findsWidgets);
      await tester.ensureVisible(find.text('上级目录'));
      await tester.tap(find.text('上级目录'));
      await tester.pumpAndSettle();
      expect(find.text('/allowed'), findsWidgets);
      await tester.ensureVisible(find.text('sibling'));
      await tester.tap(find.text('sibling'));
      await tester.pumpAndSettle();
      expect(find.text('/allowed/sibling'), findsWidgets);
      await tester.ensureVisible(find.text('选择此目录'));
      await tester.tap(find.text('选择此目录'));
      await tester.pumpAndSettle();

      final modelDropdown = find.byType(DropdownButtonFormField<String>).at(1);
      await tester.ensureVisible(modelDropdown);
      await tester.tap(modelDropdown);
      await tester.pumpAndSettle();
      expect(find.text('provider/model-a'), findsWidgets);
      await tester.tap(find.text('provider/model-a').last);
      await tester.pumpAndSettle();
      final effortDropdown = find.byType(DropdownButtonFormField<String>).at(2);
      await tester.ensureVisible(effortDropdown);
      await tester.tap(effortDropdown);
      await tester.pumpAndSettle();
      expect(find.text('medium'), findsWidgets);
      await tester.tap(find.text('medium').last);
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.text('创建实例'));
      await tester.tap(find.text('创建实例'));
      await tester.pumpAndSettle();

      expect(app.submittedDirectories.single['path'], '/allowed/sibling');
      expect(app.submittedDirectories.single['model'], 'provider/model-a');
    },
  );

  testWidgets(
    'shortcut switching keeps unrestricted absolute input and per-path models',
    (tester) async {
      final app = _InstancesApp(testLaunchers: const [_shortcutLauncher])
        ..identityId = 'owner-1'
        ..testStartingDirectories = const ['/allowed/one', '/safe/two'];
      addTearDown(app.dispose);
      await _pumpPage(tester, app, screenSize: const Size(360, 780));
      await tester.tap(find.byTooltip('新建实例'));
      await tester.pumpAndSettle();

      final shortcuts = find.byType(DropdownButtonFormField<String>).at(1);
      await tester.tap(shortcuts);
      await tester.pumpAndSettle();
      await tester.tap(find.text('/safe/two').last);
      await tester.pumpAndSettle();
      expect(find.text('/safe/two/two-child'), findsOneWidget);
      await tester.tap(find.text('two-child'));
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.text('选择此目录'));
      await tester.tap(find.text('选择此目录'));
      await tester.pumpAndSettle();
      final modelDropdown = find.byType(DropdownButtonFormField<String>).at(1);
      await tester.ensureVisible(modelDropdown);
      await tester.tap(modelDropdown);
      await tester.pumpAndSettle();
      expect(find.text('provider/model-b'), findsWidgets);
      expect(find.text('provider/model-a'), findsNothing);
      await tester.tap(find.text('provider/model-b').last);
      await tester.pumpAndSettle();
      final effortDropdown = find.byType(DropdownButtonFormField<String>).at(2);
      await tester.ensureVisible(effortDropdown);
      await tester.tap(effortDropdown);
      await tester.pumpAndSettle();
      expect(find.text('high'), findsWidgets);
      await tester.tap(find.text('high').last);
      await tester.pumpAndSettle();

      await tester.ensureVisible(find.text('更改'));
      await tester.tap(find.text('更改'));
      await tester.pumpAndSettle();
      final pathField = find.byKey(const ValueKey('launch-directory-path'));
      await tester.ensureVisible(pathField);
      await tester.enterText(pathField, '/outside/任意项目');
      await tester.pump();
      await tester.ensureVisible(find.text('打开路径'));
      await tester.tap(find.text('打开路径'));
      await tester.pumpAndSettle();
      expect(find.text('/outside/任意项目'), findsWidgets);
      await tester.ensureVisible(find.text('选择此目录'));
      await tester.tap(find.text('选择此目录'));
      await tester.pumpAndSettle();
      final outsideModel = find.byType(DropdownButtonFormField<String>).at(1);
      await tester.ensureVisible(outsideModel);
      await tester.tap(outsideModel);
      await tester.pumpAndSettle();
      expect(find.text('provider/model-a'), findsWidgets);
      expect(find.text('provider/model-b'), findsNothing);
      await tester.tap(find.text('provider/model-a').last);
      await tester.pumpAndSettle();
      final outsideEffort = find.byType(DropdownButtonFormField<String>).at(2);
      await tester.ensureVisible(outsideEffort);
      await tester.tap(outsideEffort);
      await tester.pumpAndSettle();
      expect(find.text('medium'), findsWidgets);
      await tester.tap(find.text('medium').last);
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.text('创建实例'));
      await tester.tap(find.text('创建实例'));
      await tester.pumpAndSettle();

      expect(app.submittedDirectories.last['path'], '/outside/任意项目');
      expect(app.submittedDirectories.last['model'], 'provider/model-a');
      expect(
        app.directoryCalls.where(
          (call) => call.action == 'list' && call.path == '/safe/two',
        ),
        hasLength(1),
      );
    },
  );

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

  testWidgets(
    'long-press drag orders sessions per computer across filters and updates',
    (tester) async {
      final storedOrders = <String, List<String>>{};
      final app = _InstancesApp(
        testLaunchers: const [_launcher],
        testInstances: [
          _session('session-a', project: '/work/a'),
          _session('session-b', project: '/work/b'),
          _session('session-c', project: '/work/c'),
          _session(
            'other-owner',
            project: '/work/other',
            computerId: 'computer-2',
            computerLabel: '另一台电脑',
            ownerId: 'owner-2',
            ownerName: '小周',
          ),
        ],
        storedOrders: storedOrders,
      )..identityId = 'owner-1';
      addTearDown(app.dispose);
      addTearDown(app.openClient.close);
      await _pumpPage(tester, app, screenSize: const Size(432, 960));
      await tester.pumpAndSettle();
      expect(_visibleProjectOrder(tester, ['/work/a', '/work/b', '/work/c']), [
        '/work/a',
        '/work/b',
        '/work/c',
      ]);

      final drag = await tester.startGesture(
        tester.getCenter(find.text('/work/a')),
      );
      await tester.pump(const Duration(milliseconds: 600));
      await drag.moveTo(
        tester.getBottomLeft(find.byKey(const ValueKey('session-c'))) +
            const Offset(0, 100),
      );
      await tester.pump(const Duration(milliseconds: 100));
      await drag.up();
      await tester.pumpAndSettle();

      expect(_visibleProjectOrder(tester, ['/work/a', '/work/b', '/work/c']), [
        '/work/b',
        '/work/c',
        '/work/a',
      ]);
      expect(storedOrders['computer-1'], [
        'session-b',
        'session-c',
        'session-a',
      ]);

      await tester.tap(find.text('我的'));
      await tester.pumpAndSettle();
      expect(_visibleProjectOrder(tester, ['/work/a', '/work/b', '/work/c']), [
        '/work/b',
        '/work/c',
        '/work/a',
      ]);

      app.testInstances = [
        _session('session-a', project: '/work/a'),
        _session('session-b', project: '/work/b', state: InstanceState.waiting),
        _session('session-c', project: '/work/c'),
        _session('session-d', project: '/work/d'),
        _session(
          'other-owner',
          project: '/work/other',
          computerId: 'computer-2',
          computerLabel: '另一台电脑',
          ownerId: 'owner-2',
          ownerName: '小周',
        ),
      ];
      app.notifyListeners();
      await tester.pumpAndSettle();
      expect(
        _visibleProjectOrder(tester, [
          '/work/a',
          '/work/b',
          '/work/c',
          '/work/d',
        ]),
        ['/work/b', '/work/c', '/work/a', '/work/d'],
      );

      await tester.pumpWidget(const SizedBox.shrink());
      final restoredApp = _InstancesApp(
        testLaunchers: const [_launcher],
        testInstances: [
          _session('session-a', project: '/work/a'),
          _session('session-b', project: '/work/b'),
          _session('session-c', project: '/work/c'),
          _session('session-d', project: '/work/d'),
        ],
        storedOrders: storedOrders,
      )..identityId = 'owner-1';
      addTearDown(restoredApp.dispose);
      addTearDown(restoredApp.openClient.close);
      await _pumpPage(tester, restoredApp, screenSize: const Size(432, 960));
      await tester.pumpAndSettle();
      expect(
        _visibleProjectOrder(tester, [
          '/work/a',
          '/work/b',
          '/work/c',
          '/work/d',
        ]),
        ['/work/b', '/work/c', '/work/a', '/work/d'],
      );
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('tapping an ordered session card still opens the session', (
    tester,
  ) async {
    final app = _InstancesApp(
      testLaunchers: const [_launcher],
      testInstances: [_session('session-a', project: '/work/a')],
      storedOrders: {
        'computer-1': ['session-a'],
      },
    );
    addTearDown(app.dispose);
    addTearDown(app.openClient.close);
    await _pumpPage(tester, app, screenSize: const Size(432, 960));
    await tester.tap(find.text('/work/a'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 500));

    final session = tester.widget<SessionPage>(find.byType(SessionPage));
    expect(session.instance.instanceId, 'session-a');
    expect(tester.takeException(), isNull);
  });

  testWidgets('an ordinary vertical swipe still scrolls the session list', (
    tester,
  ) async {
    final app = _InstancesApp(
      testLaunchers: const [_launcher],
      testInstances: [
        for (var index = 0; index < 12; index++)
          _session('scroll-$index', project: '/work/$index'),
      ],
    );
    addTearDown(app.dispose);
    addTearDown(app.openClient.close);
    await _pumpPage(tester, app, screenSize: const Size(432, 960));
    await tester.drag(find.byType(CustomScrollView), const Offset(0, -600));
    await tester.pumpAndSettle();

    expect(find.text('/work/11'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('disposing the page while order loads completes safely', (
    tester,
  ) async {
    final app = _InstancesApp(
      testLaunchers: const [_launcher],
      testInstances: [_session('session-a', project: '/work/a')],
    )..pendingOrderRead = Completer<List<String>>();
    addTearDown(app.dispose);
    addTearDown(app.openClient.close);
    await _pumpPage(tester, app);
    await tester.pumpWidget(const SizedBox.shrink());

    app.pendingOrderRead!.complete(const []);
    await tester.pump();

    expect(tester.takeException(), isNull);
  });
}
