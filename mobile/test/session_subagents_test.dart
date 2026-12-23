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
    activity: '正在检查按钮的窄屏布局',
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
            keyboardOpen: false,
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
                keyboardOpen: false,
                onToggle: () => setState(() => expanded = !expanded),
                onOpenAgent: (agent) => opened = agent,
              ),
            ),
          ),
        ),
      ),
    );

    expect(find.text('1 个子 Agent 正在运行'), findsOneWidget);
    expect(find.textContaining('正在检查按钮的窄屏布局'), findsNothing);

    await tester.tap(find.text('1 个子 Agent 正在运行'));
    await tester.pumpAndSettle();
    expect(find.text('MobileUI'), findsOneWidget);
    expect(find.textContaining('正在检查按钮的窄屏布局'), findsOneWidget);

    await tester.tap(find.text('MobileUI'));
    expect(opened, same(running));
  });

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
              keyboardOpen: true,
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
