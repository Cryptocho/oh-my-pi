import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';

import '../remote/reports.dart';
import 'report_components.dart';
import 'theme.dart';

part 'models_dashboard_charts.dart';
part 'models_dashboard_table.dart';

// Mirror omp stats' Mocha card, type and chart tokens.
const _soft = Color(0xffbac2de);
const _other = Color(0xff9399b2);
const _line = Color(0x1acdd6f4);
const _edge = Color(0x3dcdd6f4);
const _shareLimit = 6;
const _palette = [
  Color(0xff89dceb),
  Color(0xfff5c2e7),
  Mocha.mauve,
  Mocha.yellow,
  Mocha.green,
  Mocha.blue,
  Mocha.peach,
  Mocha.teal,
  Color(0xffb4befe),
  Mocha.red,
];
const _label = TextStyle(fontSize: 12, color: Mocha.muted, height: 1.5);
const _number = TextStyle(
  fontSize: 12,
  fontFamily: 'monospace',
  letterSpacing: -.12,
  color: Mocha.text,
  height: 1.5,
);
const _easeOut = Cubic(.16, 1, .3, 1);

String _percent(num value, [int precision = 1]) =>
    '${(value * 100).toStringAsFixed(precision)}%';

String _decimal(num value, int places) {
  final parts = value.toStringAsFixed(places).split('.');
  if (parts.length == 1) return parts.first;
  return '${reportCount(int.parse(parts.first))}.${parts.last}';
}

String _price(double value, int unpriced) {
  if (value == 0) return unpriced > 0 ? 'N/A' : r'$0';
  return '\$${_decimal(value, value < .01 ? 4 : 2)}';
}

// Match the dashboard's en-US compact notation (also used on both axes).
String _compact(num value) {
  const units = ['', 'K', 'M', 'B', 'T'];
  var n = value.toDouble();
  var unit = 0;
  while (n >= 999.5 && unit < units.length - 1) {
    n /= 1000;
    unit++;
  }
  final number = n >= 10
      ? n.round().toString()
      : double.parse(n.toStringAsPrecision(2))
            .toString()
            .replaceFirst(RegExp(r'\.0$'), '');
  return '$number${units[unit]}';
}

typedef _ModelId = (String, String);

enum _Bucket {
  minutes('5 分钟', Duration(minutes: 5)),
  hour('小时', Duration(hours: 1)),
  day('天', Duration(days: 1));

  const _Bucket(this.label, this.duration);
  final String label;
  final Duration duration;
}

DateTime? _calendarDay(String? day) =>
    day == null ? null : DateTime.tryParse('${day}T00:00:00Z');

int _compareIds(_ModelId a, _ModelId b) {
  final name = a.$1.compareTo(b.$1);
  return name != 0 ? name : a.$2.compareTo(b.$2);
}

extension on RemoteDashboardModel {
  _ModelId get id => (model, provider);
  int get tokens =>
      totals.inputTokens +
      totals.cacheReadTokens +
      totals.cacheWriteTokens +
      totals.outputTokens;
}

class _ModelsView {
  _ModelsView(this.report) {
    final models = report.models;
    final names = <String>{};
    final duplicateNames = <String>{};
    final providers = <String>{};
    for (final m in models) {
      if (!names.add(m.model)) duplicateNames.add(m.model);
      providers.add(m.provider);
      requests += m.totals.requests;
      failed += m.totals.failedRequests;
      cost += m.totals.apiEquivalentCost;
      unpriced += m.totals.unpricedRequests;
    }
    providerCount = providers.length;
    final ranked = [...models]
      ..sort((a, b) {
        final diff = b.totals.requests.compareTo(a.totals.requests);
        return diff != 0 ? diff : _compareIds(a.id, b.id);
      });
    top = ranked.first;
    final summary = report.summary;
    if (report.truncated && summary.requests > requests) {
      requests = summary.requests;
      failed = summary.failedRequests;
      cost = summary.apiEquivalentCost;
      unpriced = summary.unpricedRequests;
    }
    final points = report.modelSeries;
    final slots = _bucketAxis(
      report.series.isNotEmpty
          ? report.series.map((p) => p.timestamp)
          : points?.map((p) => p.timestamp) ?? const [],
    );
    requestTotals = List.filled(buckets.length, 0);
    for (final p in report.series) {
      final slot = slots[p.timestamp];
      if (slot != null) requestTotals[slot] += p.requests;
    }
    if (points == null) return;
    final known = List.filled(buckets.length, 0);
    final weights = <_ModelId, int>{};
    for (final p in points) {
      final slot = slots[p.timestamp];
      if (slot == null || p.requests <= 0) continue;
      final id = (p.model, p.provider);
      final values = trends.putIfAbsent(
        id,
        () => List.filled(buckets.length, 0),
      );
      values[slot] += p.requests;
      known[slot] += p.requests;
      weights[id] = (weights[id] ?? 0) + p.requests;
    }
    // The overview includes requests from models beyond the detail limit.
    // Never draw a stack above 100% if the two queries straddled an update.
    for (var i = 0; i < known.length; i++) {
      requestTotals[i] = math.max(requestTotals[i], known[i]);
    }
    final active = weights.keys.toList()
      ..sort((a, b) {
        final diff = weights[b]!.compareTo(weights[a]!);
        return diff != 0 ? diff : _compareIds(a, b);
      });
    final total = math.max(1, requestTotals.fold(0, (a, b) => a + b));
    final palette = {
      for (final (i, m) in ranked.indexed) m.id: _palette[i % _palette.length],
    };
    final other = [...requestTotals];
    for (final id in active.take(_shareLimit)) {
      final color = palette[id] ?? _palette[series.length];
      colors[id] = color;
      final values = trends[id]!;
      for (var i = 0; i < other.length; i++) {
        other[i] -= values[i];
      }
      series.add(
        _Series(
          id,
          duplicateNames.contains(id.$1) ? '${id.$1} · ${id.$2}' : id.$1,
          color,
          values,
          fraction: weights[id]! / total,
        ),
      );
    }
    final otherTotal = other.fold(0, (a, b) => a + b);
    if (otherTotal > 0) {
      final omitted = known.fold(0, (a, b) => a + b) < total;
      series.add(
        _Series(
          'other',
          omitted ? '其他' : '其他 (${active.length - series.length})',
          _other,
          other,
          fraction: otherTotal / total,
        ),
      );
    }
  }

  final RemoteDashboardReport report;
  late final RemoteDashboardModel top;
  late final int providerCount;
  int requests = 0;
  int failed = 0;
  double cost = 0;
  int unpriced = 0;
  final colors = <_ModelId, Color>{};
  final trends = <_ModelId, List<int>>{};
  final buckets = <DateTime>[];
  late final List<int> requestTotals;
  final series = <_Series>[];
  late final _hostDays = {
    for (final p in report.series)
      if (p.day != null) p.timestamp: _calendarDay(p.day),
  };

  DateTime chartDate(int timestamp) {
    final local = DateTime.fromMillisecondsSinceEpoch(timestamp);
    if (bucket != _Bucket.day) return local;
    return _hostDays[timestamp] ??
        DateTime.utc(local.year, local.month, local.day);
  }

  // Like desktop bucketAxis, keep idle slots in request plots but not in
  // performance plots. UTC here represents host calendar dates, not instants:
  // successive days remain one slot apart even across 23/25-hour DST days.
  Map<int, int> _bucketAxis(Iterable<int> timestamps) {
    final day = bucket == _Bucket.day;
    final step = bucket.duration.inMilliseconds;
    final keys = {
      for (final t in timestamps)
        t: (day ? chartDate(t).millisecondsSinceEpoch : t) ~/ step,
    };
    if (keys.isEmpty) return const {};
    final period = report.period;
    final from = day
        ? _calendarDay(period.fromDay)?.millisecondsSinceEpoch
        : period.from;
    final through = day
        ? _calendarDay(period.currentDay)?.millisecondsSinceEpoch
        : period.through;
    var first = keys.values.reduce(math.min);
    var last = keys.values.reduce(math.max);
    if (from != null) first = math.min(first, from ~/ step);
    if (through != null) last = math.max(last, through ~/ step);
    first = math.max(first, last - 1499);
    for (var i = first; i <= last; i++) {
      buckets.add(DateTime.fromMillisecondsSinceEpoch(i * step, isUtc: day));
    }
    return {
      for (final entry in keys.entries)
        if (entry.value >= first) entry.key: entry.value - first,
    };
  }

  String get missingSeriesHint =>
      report.truncated ? '请缩短时间范围重试，或更新电脑端 OMP。' : '更新电脑端 OMP 或稍后刷新重试。';

  _Bucket get bucket => switch (report.range) {
    '1h' => _Bucket.minutes,
    '24h' || '2d' || '3d' => _Bucket.hour,
    _ => _Bucket.day,
  };
}

class ModelsDashboard extends StatefulWidget {
  const ModelsDashboard({super.key, required this.report});
  final RemoteDashboardReport report;

  @override
  State<ModelsDashboard> createState() => _ModelsDashboardState();
}

class _ModelsDashboardState extends State<ModelsDashboard> {
  _ModelsView? _view;

  @override
  Widget build(BuildContext context) {
    if (widget.report.models.isEmpty) {
      return const _Panel(child: _Empty('此时间范围没有模型用量', '请选择更长的时间范围。'));
    }
    if (_view?.report != widget.report) _view = _ModelsView(widget.report);
    final view = _view!;
    final top = view.top;
    final share = _percent(top.totals.requests / math.max(1, view.requests));
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: 20,
      children: [
        _Panel(
          child: Table(
            border: const TableBorder.symmetric(
              inside: BorderSide(color: _line),
            ),
            children: [
              TableRow(
                children: [
                  _Stat(
                    '使用模型',
                    reportCount(view.report.models.length),
                    hint: '${reportCount(view.providerCount)} 个提供商',
                  ),
                  _Stat(
                    '最常用模型',
                    top.model,
                    hint: '$share · ${top.provider}',
                    tooltip: '${top.model} (${top.provider})\n占请求总数的 $share',
                  ),
                ],
              ),
              TableRow(
                children: [
                  _Stat(
                    '请求次数',
                    reportCount(view.requests),
                    hint: '${reportCount(view.failed)} 次失败',
                    spark: view.requestTotals,
                  ),
                  _Stat(
                    '等效 API 费用',
                    _price(view.cost, view.unpriced),
                    hint: view.unpriced > 0
                        ? '${reportCount(view.unpriced)} 次未定价'
                        : null,
                    tooltip: '按公开 API 单价估算的费用',
                  ),
                ],
              ),
            ],
          ),
        ),
        _Panel(
          child: _ModelChart(
            buckets: view.buckets,
            bucket: view.bucket,
            requests: view.requestTotals,
            series: view.series,
            unavailable: view.report.modelSeries == null
                ? view.missingSeriesHint
                : null,
          ),
        ),
        _Panel(child: _ModelTable(view)),
      ],
    );
  }
}

class _Stat extends StatelessWidget {
  const _Stat(this.label, this.value, {this.hint, this.tooltip, this.spark});
  final String label;
  final String value;
  final String? hint;
  final String? tooltip;
  final List<int>? spark;

  @override
  Widget build(BuildContext context) {
    final tile = Padding(
      padding: const EdgeInsets.fromLTRB(14, 14, 14, 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        spacing: 6,
        children: [
          Text(
            label,
            style: _label.copyWith(
              fontSize: 12.5,
              color: _soft,
              fontWeight: FontWeight.w500,
            ),
          ),
          SizedBox(
            width: double.infinity,
            height: MediaQuery.textScalerOf(context).scale(24) * 1.15,
            child: FittedBox(
              fit: BoxFit.scaleDown,
              alignment: Alignment.centerLeft,
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 204),
                child: Text(
                  value,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    fontSize: 24,
                    height: 1.15,
                    letterSpacing: -.6,
                    fontWeight: FontWeight.w600,
                    color: Mocha.text,
                  ),
                ),
              ),
            ),
          ),
          if (hint != null)
            Text(
              hint!,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: _label,
            ),
          if (spark != null && spark!.length > 1)
            _Sparkline(spark!, _palette.first, height: 28),
        ],
      ),
    );
    return tooltip == null ? tile : Tooltip(message: tooltip!, child: tile);
  }
}

class _Rise extends StatelessWidget {
  const _Rise({required this.child});
  final Widget child;

  @override
  Widget build(BuildContext context) => MediaQuery.disableAnimationsOf(context)
      ? child
      : TweenAnimationBuilder<double>(
          duration: const Duration(milliseconds: 360),
          curve: _easeOut,
          tween: Tween(begin: 0, end: 1),
          builder: (context, value, child) => Opacity(
            opacity: value,
            child: Transform.translate(
              offset: Offset(0, 6 * (1 - value)),
              child: child,
            ),
          ),
          child: child,
        );
}

class _Panel extends StatelessWidget {
  const _Panel({required this.child});
  final Widget child;

  @override
  Widget build(BuildContext context) => _Rise(
    child: DecoratedBox(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(12),
        gradient: const LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: [_edge, _line],
          stops: [0, .4],
        ),
        boxShadow: const [
          BoxShadow(
            color: Color(0x8011111b),
            offset: Offset(0, 1),
            blurRadius: 2,
          ),
        ],
      ),
      child: Padding(
        padding: const EdgeInsets.all(1),
        child: Material(
          color: Mocha.base,
          borderRadius: BorderRadius.circular(11),
          clipBehavior: Clip.antiAlias,
          child: child,
        ),
      ),
    ),
  );
}

class _PanelTitle extends StatelessWidget {
  const _PanelTitle(this.title, this.description, {this.action});
  final String title;
  final String description;
  final Widget? action;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.fromLTRB(16, 14, 16, 0),
    child: Row(
      spacing: 10,
      children: [
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            spacing: 2,
            children: [
              Text(
                title,
                style: _label.copyWith(
                  fontSize: 14,
                  color: Mocha.text,
                  fontWeight: FontWeight.w600,
                ),
              ),
              Text(description, style: _label.copyWith(fontSize: 12.5)),
            ],
          ),
        ),
        ?action,
      ],
    ),
  );
}

class _Empty extends StatelessWidget {
  const _Empty(this.title, this.hint);
  final String title;
  final String hint;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 36, horizontal: 16),
    child: Column(
      spacing: 6,
      children: [
        Text(
          title,
          textAlign: TextAlign.center,
          style: _label.copyWith(
            color: _soft,
            fontSize: 13.5,
            fontWeight: FontWeight.w500,
          ),
        ),
        Text(
          hint,
          textAlign: TextAlign.center,
          style: _label.copyWith(fontSize: 12.5),
        ),
      ],
    ),
  );
}

class _Swatch extends StatelessWidget {
  const _Swatch(this.color);
  final Color color;

  @override
  Widget build(BuildContext context) => Container(
    width: 8,
    height: 8,
    decoration: BoxDecoration(
      color: color,
      borderRadius: BorderRadius.circular(2),
    ),
  );
}
