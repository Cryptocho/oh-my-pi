import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/ui/session_transients.dart';
import 'package:omp_remote/ui/theme.dart';

void main() {
  testWidgets(
    'relayed IRC transient renders without chat controls',
    (tester) async {
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: const Scaffold(
            body: SessionTransients(
              event: RemoteTransientEvent(
                id: 'relay-1',
                kind: 'irc',
                direction: 'relay',
                text: '测试已通过，正在准备截图。',
                originLabel: 'agent://MobileUI',
                recipientLabel: 'agent://Main',
                createdAt: 200,
                expiresAt: 10200,
              ),
            ),
          ),
        ),
      );

      expect(find.text('IRC 中继 · 临时'), findsOneWidget);
      expect(find.text('agent://MobileUI → agent://Main'), findsOneWidget);
      expect(find.text('测试已通过，正在准备截图。'), findsOneWidget);
      expect(find.byTooltip('回退到这里'), findsNothing);
      expect(find.byType(ExpansionTile), findsNothing);
    },
  );

  testWidgets('a single incoming IRC transient still renders', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: const Scaffold(
          body: SessionTransients(
            event: RemoteTransientEvent(
              id: 'incoming-1',
              kind: 'irc',
              direction: 'incoming',
              text: '请检查当前构建状态。',
              originLabel: 'Desktop/IRC',
              recipientLabel: '主会话',
              createdAt: 100,
              expiresAt: 10100,
            ),
          ),
        ),
      ),
    );

    expect(find.text('IRC 收件 · 临时'), findsOneWidget);
    expect(find.text('Desktop/IRC → 主会话'), findsOneWidget);
    expect(find.text('请检查当前构建状态。'), findsOneWidget);
  });

  testWidgets('no selected IRC transient renders no card', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: const Scaffold(
          body: SessionTransients(event: null),
        ),
      ),
    );

    expect(find.byType(Card), findsNothing);
    expect(find.byType(SessionTransients), findsOneWidget);
  });
}
