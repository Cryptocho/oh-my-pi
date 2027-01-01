import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:omp_remote/ui/advisor_card.dart';
import 'package:omp_remote/ui/theme.dart';

import 'session_page_test.dart' show message, openChat;

void main() {
  testWidgets('only system advisor messages become selectable advice cards', (
    tester,
  ) async {
    await openChat(tester, [
      message(1, '[advisor] 用户引用', kind: 'user'),
      message(2, '[other] 普通系统消息', kind: 'system'),
      message(3, '''[advisor] <advisory advisor="审查 &amp; &quot;QA&quot;" severity="concern" guidance="weigh, don't blindly obey">
检查 a &lt; b &amp;&amp; b &gt; c，保留 &amp;lt;。
</advisory>''', kind: 'system'),
    ]);
    expect(find.byType(AdvisorCard), findsOneWidget);
    expect(find.text('[advisor] 用户引用'), findsOneWidget);
    expect(find.text('[other] 普通系统消息'), findsOneWidget);
    expect(find.text('审查 & "QA"'), findsOneWidget);
    expect(find.text('注意'), findsOneWidget);
    final icon = tester.widget<Icon>(find.byIcon(Icons.warning_amber_rounded));
    expect(icon.color, Mocha.peach);
    expect(find.textContaining('guidance='), findsNothing);
    expect(find.textContaining('<advisory'), findsNothing);
    expect(find.text('展开全文'), findsNothing);
    final body = find.text('检查 a < b && b > c，保留 &lt;。');
    await tester.longPressAt(tester.getTopLeft(body) + const Offset(8, 8));
    await tester.pumpAndSettle();
    expect(find.text('复制'), findsOneWidget);
    expect(find.text('回退到这里'), findsOneWidget);
  });

  testWidgets('aggregate reviews show ordered notes and default to a nit', (
    tester,
  ) async {
    await openChat(tester, [
      message(1, '''[advisor] The following is an aggregated review from other models. Treat it critically.
<advisory advisor="安全审查" severity="blocker" turns_ago="2" guidance="weigh, don't blindly obey">
保留用户的手动停止。
</advisory>
<advisory guidance="weigh, don't blindly obey">
同步更新说明。
</advisory>''', kind: 'system'),
    ]);
    expect(find.textContaining('aggregated review'), findsNothing);
    expect(find.textContaining('<advisory'), findsNothing);
    expect(find.text('安全审查'), findsOneWidget);
    expect(find.text('阻断'), findsOneWidget);
    expect(find.text('Advisor'), findsOneWidget);
    expect(find.text('建议'), findsOneWidget);
    expect(
      tester.getTopLeft(find.text('保留用户的手动停止。')).dy,
      lessThan(tester.getTopLeft(find.text('同步更新说明。')).dy),
    );
  });

  testWidgets('a clipped host preview never passes off guidance as advice', (
    tester,
  ) async {
    await openChat(tester, [
      message(
        1,
        '[advisor] <advisory advisor="QA" severity="concern"> 核对实际投递…',
        kind: 'system',
      ),
      message(
        2,
        '[advisor] The following is an aggregated review from other models…',
        kind: 'system',
      ),
    ]);
    expect(find.text('核对实际投递…'), findsOneWidget);
    expect(find.text('电脑端未发来建议正文'), findsOneWidget);
    expect(find.text('展开全文'), findsNothing);
  });

  testWidgets('a long note expands without scrolling past its beginning', (
    tester,
  ) async {
    const name = '工作流与代码安全审查顾问 · Workflow Supervisor';
    final body = List.generate(40, (i) => '第 $i 行建议').join('\n');
    await openChat(tester, [
      message(
        1,
        '[advisor] <advisory advisor="$name" severity="nit">\n$body\n</advisory>',
        kind: 'system',
      ),
    ], size: const Size(320, 640));
    final top = tester.getTopLeft(find.text(name)).dy;
    final previewHeight = tester.getSize(find.byType(AdvisorCard)).height;
    await tester.tap(find.text('展开全文'));
    await tester.pumpAndSettle();
    expect(tester.getTopLeft(find.text(name)).dy, top);
    expect(tester.getSize(find.byType(AdvisorCard)).height, greaterThan(640));
    expect(find.text(body), findsOneWidget);
    await tester.ensureVisible(find.text('收起'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('收起'));
    await tester.pumpAndSettle();
    expect(tester.getSize(find.byType(AdvisorCard)).height, previewHeight);
  });
}
