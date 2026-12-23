import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/ui/remote_status.dart';

void main() {
  Future<void> showBand(
    WidgetTester tester,
    JsonMap fields, {
    VoidCallback? onInterrupt,
  }) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Align(
            alignment: Alignment.bottomCenter,
            child: RemoteStatusBand(
              status: InstanceStatus.fromJson(fields),
              onInterrupt: onInterrupt,
            ),
          ),
        ),
      ),
    );
  }

  testWidgets('no empty strip or fake totals for older desktops', (
    tester,
  ) async {
    await showBand(tester, {});
    expect(tester.getSize(find.byType(RemoteStatusBand)).height, 0);

    await showBand(tester, {
      'state': 'working',
      'contextUsed': 3200,
      'contextLimit': 0,
      'elapsedMs': 63000,
    });
    expect(find.text('3.2k'), findsOneWidget);
    expect(find.text('1:03'), findsOneWidget);
    expect(find.bySemanticsLabel('本轮用时：63 秒'), findsOneWidget);
    expect(find.text('停止'), findsNothing);
  });

  testWidgets(
    'compact numbers retain exact values and session time takes precedence',
    (tester) async {
      await showBand(tester, {
        'model': 'provider/模型',
        'effort': 'high',
        'contextUsed': 32640,
        'contextLimit': 128000,
        'tokenRate': 81.279,
        'cacheRead': 1246000,
        'elapsedMs': 7500,
        'timeSpentMs': 3723000,
      });
      expect(find.text('模型 · high'), findsOneWidget);
      expect(find.bySemanticsLabel('模型：provider/模型 · high'), findsOneWidget);
      expect(find.text('26%'), findsOneWidget);
      expect(find.bySemanticsLabel('上下文：32640 / 128000'), findsOneWidget);
      expect(find.text('81.3 tok/s'), findsOneWidget);
      expect(find.text('1.2M'), findsOneWidget);
      expect(find.text('1h 2m'), findsOneWidget);
      expect(find.text('7s'), findsNothing);
      await tester.longPress(find.text('1.2M'));
      await tester.pumpAndSettle();
      expect(find.text('缓存读取：1246000', findRichText: true), findsOneWidget);
    },
  );

  testWidgets('swiping crowded metrics never displaces or activates stop', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(320, 640);
    addTearDown(tester.view.reset);
    var stopped = false;
    await showBand(tester, {
      'model': '很长的中文模型名称' * 8,
      'inputTokens': 32400,
      'outputTokens': 10800,
      'cacheRead': 1234567,
      'cacheWrite': 1234,
      'gitBranch': 'feature/很长的中文分支名',
    }, onInterrupt: () => stopped = true);
    final stop = find.text('停止');
    final center = tester.getCenter(stop);
    final branch = find.text('feature/很长的中文分支名');
    final before = tester.getTopLeft(branch).dx;
    await tester.drag(find.text('32.4k'), const Offset(-180, 0));
    await tester.pumpAndSettle();
    expect(tester.getTopLeft(branch).dx, lessThan(before));
    expect(tester.getCenter(stop), center);
    expect(stopped, isFalse);
    await tester.tap(stop);
    expect(stopped, isTrue);
  });
}
