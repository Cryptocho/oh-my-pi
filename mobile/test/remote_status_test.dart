import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/ui/remote_status.dart';
import 'package:omp_remote/ui/theme.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUpAll(() async {
    final titleFont = FontLoader('OmpTitle')
      ..addFont(rootBundle.load('assets/fonts/OmpTitle.ttf'));
    await titleFont.load();
    final symbolsFont = FontLoader('OmpSymbols')
      ..addFont(rootBundle.load('assets/fonts/OmpSymbols.ttf'));
    await symbolsFont.load();
  });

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
        'cost': 1.32,
      });
      expect(find.text('模型 · high'), findsOneWidget);
      expect(find.bySemanticsLabel('模型：provider/模型 · high'), findsOneWidget);
      expect(find.text('26%'), findsOneWidget);
      expect(find.bySemanticsLabel('上下文：32640 / 128000'), findsOneWidget);
      expect(find.text('81.3 tok/s'), findsOneWidget);
      expect(find.text('1.2M'), findsOneWidget);
      expect(find.text('1h 2m'), findsOneWidget);
      expect(find.text('7s'), findsNothing);
      expect(find.text('1.32'), findsOneWidget);
      await tester.longPress(find.text('1.2M'));
      await tester.pumpAndSettle();
      expect(find.text('缓存读取：1246000', findRichText: true), findsOneWidget);
    },
  );

  testWidgets('Git counts, session API cost, and ModelDial match CLI metrics', (
    tester,
  ) async {
    final status = InstanceStatus.fromJson({
      'state': 'working',
      'gitBranch': 'feature/statusline',
      'gitStatus': {'staged': 3, 'unstaged': 2, 'untracked': 1},
      'modelDialRate': 0.127,
      'cost': 1.23,
      'sessionCost': 5.67,
      'cacheRead': 3200,
      'cacheWrite': 750,
    });
    expect(status.toJson()['gitStatus'], {
      'staged': 3,
      'unstaged': 2,
      'untracked': 1,
    });
    expect(status.sessionCost, 5.67);
    expect(status.modelDialRate, 0.127);

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: RemoteStatusBand(status: status, onInterrupt: () {}),
        ),
      ),
    );
    expect(find.text('*2'), findsOneWidget);
    expect(find.text('+3'), findsOneWidget);
    expect(find.text('?1'), findsOneWidget);
    expect(find.text('5.67'), findsOneWidget);
    expect(find.text('1.23'), findsNothing);
    expect(find.text('87.3%'), findsOneWidget);
    expect(find.bySemanticsLabel('ModelDial 满血率：87.3%'), findsOneWidget);
    expect(find.text('3.2k'), findsOneWidget);
    expect(find.text('750'), findsOneWidget);

    Color textColor(String value) =>
        tester.widget<Text>(find.text(value)).style!.color!;
    expect(textColor('*2'), Mocha.yellow);
    expect(textColor('+3'), Mocha.green);
    expect(textColor('?1'), Mocha.muted);
    expect(textColor('87.3%'), Mocha.green);
    expect(
      tester.widget<Text>(find.text('feature/statusline')).style!.color,
      Mocha.yellow,
    );
    await tester.longPress(find.text('5.67'));
    await tester.pumpAndSettle();
    expect(find.text('会话等效 API 费用：\$5.67', findRichText: true), findsOneWidget);

    await showBand(tester, {'modelDialRate': 1.1});
    expect(find.text('10%'), findsNothing);
    await showBand(tester, {'modelDialRate': 0.35});
    expect(find.text('65%'), findsOneWidget);
    expect(tester.widget<Text>(find.text('65%')).style!.color, Mocha.yellow);
    await showBand(tester, {'modelDialRate': 0.5});
    expect(tester.widget<Text>(find.text('50%')).style!.color, Mocha.red);
  });

  testWidgets(
    'ModelDial renders the Nerd brain as terminal text, not a static icon',
    (tester) async {
      await showBand(tester, {'tokenRate': 45.2, 'modelDialRate': 0.127});

      final gauge = tester.widget<Icon>(find.byType(Icon));
      expect(gauge.icon!.codePoint, 0xf0e4);
      expect(gauge.icon!.fontFamily, 'OmpSymbols');
      final brain = tester.widget<Text>(find.text('\uee9c'));
      expect(brain.style!.fontFamily, 'OmpTitle');
    },
  );

  testWidgets('busy and idle status fit 360 and 420 logical pixels', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    for (final width in [360.0, 420.0]) {
      tester.view.physicalSize = Size(width, 900);
      for (final state in ['working', 'idle']) {
        await showBand(tester, {
          'state': state,
          'model': 'provider/a-very-long-model-name',
          'effort': 'high',
          'contextUsed': 32640,
          'contextLimit': 128000,
          'tokenRate': 81.3,
          'timeSpentMs': 3723000,
          'inputTokens': 32400,
          'outputTokens': 10800,
          'cacheRead': 1246000,
          'cacheWrite': 1234,
          'gitBranch': 'feature/a-very-long-branch-name',
          'gitStatus': {'staged': 3, 'unstaged': 2, 'untracked': 1},
          'sessionCost': 12.34,
          'modelDialRate': 0.127,
          'subagentCount': 3,
        }, onInterrupt: state == 'working' ? () {} : null);
        await tester.pump();

        expect(tester.takeException(), isNull, reason: '$width px / $state');
        expect(find.text('*2'), findsOneWidget);
        expect(find.text('+3'), findsOneWidget);
        expect(find.text('?1'), findsOneWidget);
        expect(find.text('87.3%'), findsOneWidget);
        expect(find.text('12.34'), findsOneWidget);
        expect(
          find.text('停止'),
          state == 'working' ? findsOneWidget : findsNothing,
        );
        final rowMetrics = [
          'a-very-long-model-name · high',
          '26%',
          '81.3 tok/s',
          '1h 2m',
          '32.4k',
          '10.8k',
          '1.2M',
          '1.2k',
          'feature/a-very-long-branch-name',
          '*2',
          '+3',
          '?1',
          '12.34',
          '87.3%',
          '3',
        ];
        final rowTops = rowMetrics
            .map((metric) => tester.getTopLeft(find.text(metric)).dy)
            .toSet();
        expect(rowTops.length, lessThan(rowMetrics.length));
        expect(
          tester.getSize(find.byType(RemoteStatusBand)).height,
          lessThan(200),
          reason: '$width px / $state should wrap compactly',
        );
        for (final metric in ['*2', '+3', '?1', '87.3%', '12.34']) {
          final rect = tester.getRect(find.text(metric));
          expect(
            rect.left,
            greaterThanOrEqualTo(0),
            reason: '$width px / $state / $metric',
          );
          expect(
            rect.right,
            lessThanOrEqualTo(width),
            reason: '$width px / $state / $metric',
          );
        }
      }
    }
  });

  testWidgets('live snapshots replace the visible status metrics', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(420, 900);
    addTearDown(tester.view.reset);
    final status = ValueNotifier(
      InstanceStatus.fromJson({
        'state': 'working',
        'gitStatus': {'staged': 1, 'unstaged': 0, 'untracked': 0},
        'sessionCost': 1.25,
        'modelDialRate': 0.1,
      }),
    );
    addTearDown(status.dispose);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: ValueListenableBuilder(
            valueListenable: status,
            builder: (context, value, _) => RemoteStatusBand(
              status: value,
              onInterrupt: value.state == InstanceState.working ? () {} : null,
            ),
          ),
        ),
      ),
    );
    expect(find.text('+1'), findsOneWidget);
    expect(find.text('90%'), findsOneWidget);
    expect(find.text('1.25'), findsOneWidget);
    expect(find.text('停止'), findsOneWidget);

    status.value = InstanceStatus.fromJson({
      'state': 'idle',
      'gitStatus': {'staged': 0, 'unstaged': 2, 'untracked': 3},
      'sessionCost': 2.5,
      'modelDialRate': 0.2,
    });
    await tester.pump();
    expect(find.text('+1'), findsNothing);
    expect(find.text('*2'), findsOneWidget);
    expect(find.text('?3'), findsOneWidget);
    expect(find.text('80%'), findsOneWidget);
    expect(find.text('1.25'), findsNothing);
    expect(find.text('2.50'), findsOneWidget);
    expect(find.text('停止'), findsNothing);
  });

  testWidgets('crowded metrics wrap without displacing or activating stop', (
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
    expect(tester.getTopLeft(branch).dx, before);
    expect(tester.getCenter(stop), center);
    expect(stopped, isFalse);
    await tester.tap(stop);
    expect(stopped, isTrue);
  });

  testWidgets('both lines use Nerd symbols and monospaced terminal text', (
    tester,
  ) async {
    await showBand(tester, {
      'model': 'provider/模型',
      'effort': 'high',
      'contextUsed': 3200,
      'contextLimit': 8000,
      'tokenRate': 45.2,
      'timeSpentMs': 9000,
      'inputTokens': 1200,
      'outputTokens': 400,
      'cacheRead': 3200,
      'cacheWrite': 750,
      'gitBranch': 'lts',
      'cost': 1.32,
      'subagentCount': 3,
    }, onInterrupt: () {});
    // packages/tui/src/theme/data/symbols.json: presets.nerd. Both cache
    // segments share the database glyph but retain their input/output colors.
    final icons = tester.widgetList<Icon>(find.byType(Icon));
    expect(icons.map((icon) => icon.icon!.codePoint), [
      0xec19,
      0xe70f,
      0xf0e4,
      0xf017,
      0xf090,
      0xf08b,
      0xf1c0,
      0xf1c0,
      0xf126,
      0xf155,
      0xf0c0,
      0xf04d,
    ]);
    expect(icons.elementAt(6).color, isNot(icons.elementAt(7).color));
    for (final value in ['模型 · high', '45.2 tok/s', '3.2k', 'lts', '停止']) {
      expect(
        tester.widget<Text>(find.text(value)).style?.fontFamily,
        'OmpTitle',
      );
    }
  });
}
