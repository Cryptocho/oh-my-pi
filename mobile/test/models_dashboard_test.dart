import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:omp_remote/remote/reports.dart';
import 'package:omp_remote/ui/models_dashboard.dart';
import 'package:omp_remote/ui/theme.dart';

final _start = DateTime(2026, 11, 4, 8).millisecondsSinceEpoch;
const _hour = 3600000;
const _points = [
  (2, 'west', 6, 84.36, 540.0),
  (0, 'east', 1, 10.0, 540.0),
  (0, 'west', 3, 32.0, null),
];

RemoteDashboardModel _model(
  String name,
  String provider,
  int requests, {
  double cost = 0,
  double daily = 0,
}) => RemoteDashboardModel.fromJson({
  'model': name,
  'provider': provider,
  'totals': {
    'requests': requests,
    'inputTokens': 2000,
    'cacheReadTokens': 6000,
    'cacheWriteTokens': 500,
    'outputTokens': 1500,
    'apiEquivalentCost': cost,
    'cacheSavings': -.125,
    'totalPremiumRequests': 1.75,
    'totalAiuNano': 1230000000,
    'avgTtftMs': 610,
    'avgDurationMs': 1400,
    'firstTimestamp': _start,
    'lastTimestamp': _start + _hour,
  },
  'rollingTokensPerDay': {'totalTokens': daily, 'cacheReadTokens': daily / 2},
});

RemoteDashboardReport _report({
  List<RemoteDashboardModel>? models,
  List<RemoteDashboardModelSeriesPoint>? series,
}) => RemoteDashboardReport(
  range: '24h',
  period: RemoteDashboardPeriod(from: _start, through: _start + 2 * _hour),
  summary: RemoteDashboardSummary.fromJson({}),
  series: [
    if (series == null)
      for (final (i, count) in [(0, 4), (2, 6)])
        RemoteDashboardSeriesPoint.fromJson({
          'timestamp': _start + i * _hour,
          'requests': count,
        }),
  ],
  providers: const [],
  attribution: const [],
  costSeries: const [],
  truncated: false,
  models:
      models ??
      [
        _model('Astra', 'east', 1, cost: 12, daily: 40000),
        _model('Astra', 'west', 9, cost: 3, daily: 1200),
      ],
  modelSeries:
      series ??
      [
        for (final (i, provider, count, _, _) in _points)
          RemoteDashboardModelSeriesPoint(
            timestamp: _start + i * _hour,
            model: 'Astra',
            provider: provider,
            requests: count,
          ),
      ],
  modelPerformanceSeries: series == null
      ? [
          for (final (i, provider, count, speed, ttft) in _points)
            RemoteDashboardModelPerformancePoint(
              timestamp: _start + i * _hour,
              model: 'Astra',
              provider: provider,
              requests: count,
              avgTokensPerSecond: speed,
              avgTtftMs: ttft,
            ),
        ]
      : null,
);

Future<void> _pump(
  WidgetTester t,
  RemoteDashboardReport report, {
  double width = 390,
}) async {
  t.view.devicePixelRatio = 1;
  t.view.physicalSize = Size(width, 844);
  addTearDown(t.view.reset);
  await t.pumpWidget(
    MaterialApp(
      theme: buildRemoteTheme(),
      home: Scaffold(
        body: SingleChildScrollView(
          padding: const EdgeInsets.all(16),
          child: ModelsDashboard(report: report),
        ),
      ),
    ),
  );
  await t.pumpAndSettle();
}

void main() {
  testWidgets(
    'host dates keep idle days on request plots but only active days on performance plots',
    (t) async {
      // UTC+8 host: the first midnight is before the cutoff and on the previous
      // UTC date. Neither handset midnight nor an inferred axis is its key.
      final first = DateTime.utc(2026, 11, 3, 16).millisecondsSinceEpoch;
      final report = RemoteDashboardReport.fromJson({
        'range': '7d',
        'period': {
          'from': first + 12 * _hour,
          'through': first + 180 * _hour,
          'fromDay': '2026-11-04',
          'currentDay': '2026-11-11',
        },
        'models': [
          {
            'model': 'Solo',
            'provider': 'host',
            'totals': {'requests': 23},
          },
        ],
        'series': [
          {'timestamp': first, 'day': '2026-11-04', 'requests': 7},
          {
            'timestamp': first + 144 * _hour,
            'day': '2026-11-10',
            'requests': 16,
          },
        ],
        'modelSeries': [
          {
            'model': 'Solo',
            'provider': 'host',
            'requests': [7, 16],
          },
        ],
        'modelPerformanceSeries': [
          {
            'model': 'Solo',
            'provider': 'host',
            'avgTtftMs': [320, 540],
            'avgTokensPerSecond': [51, 42],
          },
        ],
      });
      await _pump(t, report);
      final requests = find.bySemanticsLabel('请求分布图');
      await t.tap(find.text('请求数').first);
      await t.pumpAndSettle();
      await t.tapAt(t.getCenter(requests) - const Offset(115, 0));
      await t.pump();
      expect(find.text('11/4'), findsOneWidget);
      expect(find.text('7'), findsOneWidget);
      await t.tap(requests);
      await t.pump();
      expect(find.text('11/7'), findsOneWidget);
      expect(find.text('暂无请求'), findsOneWidget);
      await t.tapAt(t.getCenter(requests) + const Offset(100, 0));
      await t.pump();
      expect(find.text('11/10'), findsOneWidget);
      expect(find.text('16'), findsOneWidget);
      await t.tapAt(t.getCenter(requests) + const Offset(135, 0));
      await t.pump();
      expect(find.text('11/11'), findsOneWidget);
      expect(find.text('暂无请求'), findsOneWidget);
      await t.ensureVisible(find.text('host'));
      await t.pumpAndSettle();
      await t.tap(find.text('host'));
      await t.pumpAndSettle();
      final performance = find.bySemanticsLabel('性能趋势图');
      await t.ensureVisible(performance);
      await t.pumpAndSettle();
      await t.tapAt(t.getCenter(performance) - const Offset(40, 0));
      await t.pump();
      expect(find.text('11/4'), findsOneWidget);
      expect(find.text('51.0 tok/s'), findsOneWidget);
    },
  );

  testWidgets(
    'a leading idle day and two active midnights 23 hours apart occupy separate slots',
    (t) async {
      // Los Angeles switched from UTC-8 to UTC-7 on March 8.
      final from = DateTime.utc(2026, 3, 7, 14).millisecondsSinceEpoch;
      final report = RemoteDashboardReport.fromJson({
        'range': '7d',
        'period': {
          'from': from,
          'through': from + 168 * _hour,
          'fromDay': '2026-03-07',
          'currentDay': '2026-03-14',
        },
        'models': [
          {
            'model': 'Solo',
            'provider': 'host',
            'totals': {'requests': 9},
          },
        ],
        'series': [
          {'timestamp': from + 18 * _hour, 'day': '2026-03-08', 'requests': 4},
          {'timestamp': from + 41 * _hour, 'day': '2026-03-09', 'requests': 5},
        ],
        'modelSeries': [
          {
            'model': 'Solo',
            'provider': 'host',
            'requests': [4, 5],
          },
        ],
      });
      await _pump(t, report);
      final requests = find.bySemanticsLabel('请求分布图');
      await t.tap(find.text('请求数').first);
      await t.pumpAndSettle();
      for (final (x, day, reading) in [
        (115.0, '3/7', '暂无请求'),
        (80.0, '3/8', '4'),
        (44.0, '3/9', '5'),
      ]) {
        await t.tapAt(t.getCenter(requests) - Offset(x, 0));
        await t.pump();
        expect(find.text(day), findsOneWidget);
        expect(
          find.descendant(of: requests, matching: find.text(reading)),
          findsOneWidget,
        );
      }
    },
  );

  testWidgets(
    'omitted models count towards the full denominator and Other in the legend and touch readings',
    (t) async {
      final report = RemoteDashboardReport.fromJson({
        'truncated': true,
        'summary': {'requests': 120},
        'models': [
          for (var i = 0; i < 100; i++)
            {
              'model': 'M$i',
              'provider': 'P',
              'totals': {'requests': 1},
            },
        ],
        'series': [
          {'timestamp': _start, 'requests': 120},
        ],
        'modelSeries': [
          for (var i = 0; i < 100; i++)
            {
              'model': 'M$i',
              'provider': 'P',
              'requests': [1],
            },
        ],
      });
      await _pump(t, report);
      expect(find.text('0.8%'), findsNWidgets(6));
      expect(find.text('95.0%'), findsOneWidget);
      final chart = find.bySemanticsLabel('请求分布图');
      await t.tap(chart);
      await t.pump();
      expect(
        find.descendant(of: chart, matching: find.text('95.0%')),
        findsOneWidget,
      );
      await t.tap(find.text('请求数').first);
      await t.pumpAndSettle();
      await t.tap(chart);
      await t.pump();
      expect(
        find.descendant(of: chart, matching: find.text('114')),
        findsOneWidget,
      );
      expect(
        find.descendant(of: chart, matching: find.text('120')),
        findsOneWidget,
      );
    },
  );

  testWidgets(
    'series use provider identity, keep idle slots and never rebase hidden shares',
    (t) async {
      await _pump(t, _report());
      final chart = find.bySemanticsLabel('请求分布图');
      Finder reading(String value) =>
          find.descendant(of: chart, matching: find.text(value));
      final left = t.getCenter(chart) - const Offset(78, 0);
      await t.tapAt(left);
      await t.pump();
      expect(reading('75.0%'), findsOneWidget);
      expect(reading('25.0%'), findsOneWidget);
      await t.tap(chart);
      await t.pump();
      expect(find.text('暂无请求'), findsOneWidget);
      await t.tap(find.text('Astra · east'));
      await t.pumpAndSettle();
      await t.tapAt(left);
      await t.pump();
      expect(reading('75.0%'), findsOneWidget);
      expect(reading('25.0%'), findsNothing);
      await t.tap(find.text('Astra · east'));
      await t.tap(find.text('请求数').first);
      await t.pumpAndSettle();
      await t.tapAt(left);
      await t.pump();
      expect(find.text('合计'), findsOneWidget);
      expect(reading('4'), findsOneWidget);
      await t.dragFrom(left, const Offset(166, 0));
      await t.pumpAndSettle();
      expect(reading('6'), findsOneWidget);
      expect(reading('4'), findsNothing);
    },
  );

  testWidgets(
    'pinned labels, rolling sort and inline details stay paired while panning on a narrow phone',
    (t) async {
      await _pump(t, _report(), width: 320);
      final west = find.text('west');
      final east = find.text('east');
      await t.ensureVisible(east);
      await t.pumpAndSettle();
      final x = t.getTopLeft(west).dx;
      expect(t.getTopLeft(west).dy, lessThan(t.getTopLeft(east).dy));
      await t.tap(find.text('费用'));
      await t.pumpAndSettle();
      expect(t.getTopLeft(east).dy, lessThan(t.getTopLeft(west).dy));
      await t.drag(west, const Offset(-225, 0));
      await t.pumpAndSettle();
      expect(t.getTopLeft(west).dx, closeTo(x, .01));
      await t.tap(find.text('模型'));
      await t.pumpAndSettle();
      expect(t.getTopLeft(east).dy, lessThan(t.getTopLeft(west).dy));
      final daily = find.text('Tokens/日 7d');
      await t.tap(daily);
      await t.pumpAndSettle();
      expect(t.getTopLeft(east).dy, lessThan(t.getTopLeft(west).dy));
      await t.tap(daily);
      await t.pumpAndSettle();
      expect(t.getTopLeft(west).dy, lessThan(t.getTopLeft(east).dy));
      await t.tap(west);
      await t.pumpAndSettle();
      expect(find.text('10K'), findsNWidgets(3));
      expect(find.text('600'), findsOneWidget);
      expect(find.text('1.75'), findsOneWidget);
      expect(find.text('1.23'), findsOneWidget);
      expect(find.text('-12.5%'), findsOneWidget);
      expect(t.getTopLeft(find.text('效率')).dx, greaterThan(16));
      final chart = find.bySemanticsLabel('性能趋势图');
      await t.ensureVisible(chart);
      await t.pumpAndSettle();
      await t.tapAt(t.getCenter(chart) + const Offset(40, 0));
      await t.pumpAndSettle();
      expect(find.text('84.4 tok/s'), findsOneWidget);
      expect(find.text('0.54s'), findsOneWidget);
      await t.tap(find.text('TTFT').hitTestable().last);
      await t.pumpAndSettle();
      await t.tapAt(t.getCenter(chart) + const Offset(40, 0));
      await t.pumpAndSettle();
      expect(find.text('84.4 tok/s'), findsOneWidget);
      expect(find.text('0.54s'), findsNothing);
      await t.dragFrom(
        t.getCenter(chart) + const Offset(40, 0),
        const Offset(-90, 0),
      );
      await t.pumpAndSettle();
      expect(find.text('32.0 tok/s'), findsOneWidget);
      expect(t.getTopLeft(west).dx, closeTo(x, .01));
      await t.ensureVisible(east);
      await t.pumpAndSettle();
      await t.tap(east);
      await t.pumpAndSettle();
      expect(find.text('20K'), findsOneWidget);
      expect(find.text('600'), findsNothing);
      await t.ensureVisible(chart);
      await t.pumpAndSettle();
      await t.tap(chart);
      await t.pumpAndSettle();
      expect(find.text('10.0 tok/s'), findsOneWidget);
      expect(find.text('0.54s'), findsOneWidget);
    },
  );

  testWidgets(
    'top six remain distinct; remaining models aggregate in chart but can be revealed in full',
    (t) async {
      final rows = [
        for (var i = 0; i < 26; i++) _model('深度推理与长文本生成模型-$i', '来源-$i', 26 - i),
      ];
      final report = _report(
        models: rows,
        series: [
          for (final m in rows)
            RemoteDashboardModelSeriesPoint(
              timestamp: _start,
              model: m.model,
              provider: m.provider,
              requests: m.totals.requests,
            ),
        ],
      );
      await _pump(t, report, width: 320);
      expect(find.text('其他 (20)'), findsOneWidget);
      expect(find.text('来源-25'), findsNothing);
      await t.ensureVisible(find.text('显示更多'));
      await t.pumpAndSettle();
      await t.tap(find.text('显示更多'));
      await t.pumpAndSettle();
      expect(find.text('来源-25'), findsOneWidget);
      await t.ensureVisible(find.text('收起'));
      await t.pumpAndSettle();
      await t.tap(find.text('收起'));
      await t.pumpAndSettle();
      expect(find.text('来源-25'), findsNothing);
    },
  );

  testWidgets(
    'an older host keeps token totals and estimated cost distinct from missing metrics',
    (t) async {
      final old = RemoteDashboardReport.fromJson({
        'truncated': true,
        'models': [
          {
            'model': 'Solo',
            'provider': 'old',
            'totals': {
              'requests': 13,
              'unpricedRequests': 13,
              'inputTokens': 9000,
            },
          },
        ],
      });
      await _pump(t, old, width: 320);
      expect(find.text('N/A'), findsNWidgets(2));
      expect(find.bySemanticsLabel('请求分布图'), findsNothing);
      expect(find.textContaining('更新电脑端 OMP'), findsOneWidget);
      await t.tap(find.text('old'));
      await t.pumpAndSettle();
      expect(find.text('9K'), findsNWidgets(3));
      expect(find.text('–'), findsWidgets);
      expect(find.bySemanticsLabel('性能趋势图'), findsNothing);
    },
  );
}
