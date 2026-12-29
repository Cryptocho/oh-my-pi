import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/ui/session_subagents.dart';
import 'package:omp_remote/ui/theme.dart';

void main() {
  const running = RemoteAgent(
    id: 'agent-1',
    title: 'MobileUI',
    status: 'running',
    name: 'agent-1',
    role: 'MobileUI',
    model: 'sonnet',
    effort: 'high',
    tool: 'read',
    intent: '检查窄屏布局',
  );

  testWidgets('the subagent strip hides when there are no active agents', (
    tester,
  ) async {
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: const Scaffold(
          body: SessionSubagents(
            agents: [],
            expanded: false,
            maxBodyHeight: 152,
            onToggle: _noop,
            onOpenAgent: _ignoreAgent,
          ),
        ),
      ),
    );

    expect(find.byType(SessionSubagents), findsOneWidget);
    expect(find.text('0 个子 Agent 正在运行'), findsNothing);
  });

  testWidgets('the list starts collapsed and opens existing agent details', (
    tester,
  ) async {
    var expanded = false;
    RemoteAgent? opened;

    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: StatefulBuilder(
          builder: (context, setState) => Scaffold(
            body: Align(
              alignment: Alignment.bottomCenter,
              child: SessionSubagents(
                agents: const [running],
                expanded: expanded,
                maxBodyHeight: 152,
                onToggle: () => setState(() => expanded = !expanded),
                onOpenAgent: (agent) => opened = agent,
              ),
            ),
          ),
        ),
      ),
    );

    expect(find.text('1 个子 Agent 正在运行'), findsOneWidget);
    expect(find.textContaining('检查窄屏布局'), findsNothing);

    await tester.tap(find.text('1 个子 Agent 正在运行'));
    await tester.pumpAndSettle();
    expect(find.text('agent-1'), findsOneWidget);
    expect(find.textContaining('类型：MobileUI'), findsOneWidget);
    expect(find.textContaining('sonnet · high'), findsOneWidget);
    expect(find.textContaining('read · 检查窄屏布局'), findsOneWidget);

    await tester.tap(find.text('agent-1'));
    expect(opened, same(running));
  });

  testWidgets(
    'narrow rows distinguish same-role agents without exposing call args',
    (tester) async {
      tester.view.physicalSize = const Size(320, 720);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      const agents = [
        RemoteAgent(
          id: 'task-name-1',
          title: 'task',
          status: 'running',
          role: 'task',
          model: 'model-a',
          effort: 'low',
          tool: 'read',
          intent: '读取长中文工作说明并核对内容',
        ),
        RemoteAgent(
          id: 'task-name-2',
          title: 'task',
          status: 'running',
          role: 'task',
          model: 'model-b',
          effort: 'high',
          tool: 'grep',
          intent: '搜索中文界面中的重复文案',
        ),
        RemoteAgent(
          id: 'task-name-3',
          title: 'task',
          status: 'running',
          role: 'task',
          model: 'model-c',
          effort: 'medium',
          tool: 'edit',
          intent: '整理多个相似子任务的结果',
        ),
      ];

      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: const Scaffold(
            body: SessionSubagents(
              agents: agents,
              expanded: true,
              maxBodyHeight: 440,
              onToggle: _noop,
              onOpenAgent: _ignoreAgent,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('task-name-1'), findsOneWidget);
      expect(find.text('task-name-2'), findsOneWidget);
      expect(find.text('task-name-3'), findsOneWidget);
      expect(find.textContaining('类型：task'), findsNWidgets(3));
      expect(find.textContaining('grep · 搜索中文界面中的重复文案'), findsOneWidget);
      expect(find.textContaining('private/secret'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('expanded list stays bounded above a narrow keyboard composer', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(320, 640);
    tester.view.devicePixelRatio = 1;
    tester.view.viewInsets = const FakeViewPadding(bottom: 280);
    addTearDown(tester.view.reset);

    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: const Scaffold(
          body: Align(
            alignment: Alignment.bottomCenter,
            child: SessionSubagents(
              agents: [
                running,
                RemoteAgent(
                  id: 'agent-2',
                  title: 'Status',
                  status: 'running',
                  activity: '生成中文截图',
                ),
                RemoteAgent(
                  id: 'agent-3',
                  title: 'RemoteOps',
                  status: 'running',
                  activity: '更新远程协议',
                ),
              ],
              expanded: true,
              maxBodyHeight: 96,
              onToggle: _noop,
              onOpenAgent: _ignoreAgent,
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(tester.takeException(), isNull);
    expect(find.text('3 个子 Agent 正在运行'), findsOneWidget);
    expect(find.byType(ListView), findsOneWidget);
  });
}

void _noop() {}
void _ignoreAgent(RemoteAgent agent) {}
