import 'package:flutter/rendering.dart';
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

  testWidgets('total token metric sums known counters and preserves zero', (
    tester,
  ) async {
    final zero = InstanceStatus.fromJson({'inputTokens': 0});
    expect(zero.inputTokens, 0);
    expect(zero.toJson()['inputTokens'], 0);
    await showBand(tester, zero.toJson());
    expect(find.text('0'), findsOneWidget);
    expect(find.bySemanticsLabel('Token 总量：0'), findsOneWidget);

    await showBand(tester, {'cacheRead': 3200});
    expect(find.text('3.2K'), findsOneWidget);
    expect(find.bySemanticsLabel('Token 总量：3200'), findsOneWidget);

    final allCounters = InstanceStatus.fromJson({
      'inputTokens': 2500000000,
      'outputTokens': 30000000,
      'cacheRead': 38000000,
      'cacheWrite': 800000,
    });
    const total = 2568800000;
    expect(allCounters.toJson()['inputTokens'], 2500000000);
    expect(allCounters.toJson()['outputTokens'], 30000000);
    expect(allCounters.toJson()['cacheRead'], 38000000);
    expect(allCounters.toJson()['cacheWrite'], 800000);
    await showBand(tester, allCounters.toJson());
    expect(find.text('2.57B'), findsOneWidget);
    expect(find.bySemanticsLabel('Token 总量：$total'), findsOneWidget);
  });

  testWidgets('inclusive session tokens show the compact child split', (
    tester,
  ) async {
    final status = InstanceStatus.fromJson({
      'inputTokens': 600,
      'sessionTokens': 47280000,
      'subagentTokens': 12470000,
    });
    expect(status.sessionTokens, 47280000);
    expect(status.subagentTokens, 12470000);
    expect(status.toJson()['sessionTokens'], 47280000);
    expect(status.toJson()['subagentTokens'], 12470000);
    final copiedStatus = InstanceStatus.fromJson(status.toJson());
    expect(copiedStatus.sessionTokens, 47280000);
    expect(copiedStatus.subagentTokens, 12470000);
    await showBand(tester, status.toJson());
    expect(find.text('34.81M (+12.47M)'), findsOneWidget);
    expect(
      find.bySemanticsLabel('Token 总量：47280000（主会话：34810000，子 Agent：12470000）'),
      findsOneWidget,
    );

    await showBand(tester, {'sessionTokens': 0, 'subagentTokens': 0});
    expect(find.text('0'), findsOneWidget);
    expect(find.bySemanticsLabel('Token 总量：0'), findsOneWidget);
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
      expect(find.text('模型'), findsOneWidget);
      expect(find.textContaining('high'), findsOneWidget);
      expect(find.bySemanticsLabel('模型：provider/模型 · high'), findsOneWidget);
      expect(find.text('26%'), findsOneWidget);
      expect(find.bySemanticsLabel('上下文：32640 / 128000'), findsOneWidget);
      expect(find.text('81.3 tok/s'), findsOneWidget);
      expect(find.text('1.25M'), findsOneWidget);
      expect(find.text('1h 2m'), findsOneWidget);
      expect(find.text('7s'), findsNothing);
      expect(find.text('1.32'), findsOneWidget);
      await tester.longPress(find.text('1.25M'));
      await tester.pumpAndSettle();
      expect(find.text('Token 总量：1246000', findRichText: true), findsOneWidget);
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
    expect(status.cacheWrite, 750);
    expect(status.toJson()['cacheWrite'], 750);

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
    expect(find.text('3.95K'), findsOneWidget);
    expect(find.bySemanticsLabel('缓存写入：750'), findsNothing);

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

  testWidgets('model and effort fit the phone status without a third row', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 3;
    tester.view.physicalSize = const Size(1080, 1920);
    addTearDown(tester.view.reset);
    const fields = {
      'model': 'provider/deepseek-v4.1-flash',
      'effort': 'max',
      'contextUsed': 5120,
      'contextLimit': 128000,
      'tokenRate': 135.4,
      'timeSpentMs': 49000,
      'sessionTokens': 387910,
      'gitBranch': 'Hoslow/dev',
      'sessionCost': 0.01,
    };
    for (final working in [false, true]) {
      await showBand(tester, fields, onInterrupt: working ? () {} : null);
      final rows = <double>{};
      for (final value in [
        'max',
        'deepseek-v4.1-flash',
        '4%',
        '135.4 tok/s',
        '49s',
        '387.91K',
        'Hoslow/dev',
        '0.01',
      ]) {
        final text = find.descendant(
          of: find.textContaining(value),
          matching: find.byType(RichText),
        );
        final paragraph = tester.renderObject<RenderParagraph>(text);
        expect(paragraph.didExceedMaxLines, isFalse, reason: value);
        rows.add(tester.getCenter(text).dy);
      }
      expect(rows, hasLength(2));
    }
  });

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
          'sessionTokens': 1410434,
          'subagentTokens': 120000,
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
          'a-very-long-model-name',
          ' · high',
          '26%',
          '81.3 tok/s',
          '1h 2m',
          '1.29M (+120K)',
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
        'inputTokens': 1000,
        'outputTokens': 200,
        'cacheRead': 3000,
        'cacheWrite': 400,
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
    expect(find.text('4.6K'), findsOneWidget);
    expect(find.text('1.25'), findsOneWidget);
    expect(find.text('停止'), findsOneWidget);

    status.value = InstanceStatus.fromJson({
      'state': 'idle',
      'gitStatus': {'staged': 0, 'unstaged': 2, 'untracked': 3},
      'outputTokens': 750,
      'sessionCost': 2.5,
      'modelDialRate': 0.2,
    });
    await tester.pump();
    expect(find.text('+1'), findsNothing);
    expect(find.text('*2'), findsOneWidget);
    expect(find.text('?3'), findsOneWidget);
    expect(find.text('80%'), findsOneWidget);
    expect(find.text('4.6K'), findsNothing);
    expect(find.text('750'), findsOneWidget);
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
    tester.platformDispatcher.textScaleFactorTestValue = 1.6;
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    var stopped = false;
    final model = '很长的中文模型名称' * 8;
    await showBand(tester, {
      'model': 'provider/$model',
      'effort': 'xhigh',
      'sessionTokens': 47280000,
      'subagentTokens': 12470000,
      'gitBranch': 'feature/很长的中文分支名',
    }, onInterrupt: () => stopped = true);
    final stop = find.text('停止');
    final center = tester.getCenter(stop);
    final branch = find.text('feature/很长的中文分支名');
    final before = tester.getTopLeft(branch).dx;
    final name = find.textContaining(model);
    final effort = find.textContaining('xhigh');
    final tokens = find.text('34.81M (+12.47M)');
    expect(
      tester.renderObject<RenderParagraph>(name).didExceedMaxLines,
      isTrue,
    );
    expect(tester.getCenter(name).dy, tester.getCenter(effort).dy);
    for (final text in [effort, tokens]) {
      expect(
        tester.renderObject<RenderParagraph>(text).didExceedMaxLines,
        isFalse,
      );
      expect(tester.getRect(text).right, lessThan(tester.getRect(stop).left));
    }
    await tester.drag(tokens, const Offset(-180, 0));
    await tester.pumpAndSettle();
    expect(tester.getTopLeft(branch).dx, before);
    expect(tester.getCenter(stop), center);
    expect(stopped, isFalse);
    await tester.tap(stop);
    expect(stopped, isTrue);
  });

  testWidgets('statusline uses Nerd symbols and monospaced terminal text', (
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
    // packages/tui/src/theme/data/symbols.json: presets.nerd.
    final icons = tester.widgetList<Icon>(find.byType(Icon));
    expect(icons.map((icon) => icon.icon!.codePoint), [
      0xec19,
      0xe70f,
      0xf0e4,
      0xf017,
      0xf126,
      0xf155,
      0xf0c0,
      0xf04d,
    ]);
    expect(
      tester.widget<Text>(find.text('\ue26b')).style!.fontFamily,
      'OmpTitle',
    );
    expect(find.text('5.55K'), findsOneWidget);
    for (final value in ['模型', ' · high', '45.2 tok/s', '5.55K', 'lts', '停止']) {
      expect(
        tester.widget<Text>(find.text(value)).style?.fontFamily,
        'OmpTitle',
      );
    }
  });
}
