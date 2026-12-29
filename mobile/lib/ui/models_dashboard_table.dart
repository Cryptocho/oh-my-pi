part of 'models_dashboard.dart';

String _duration(double? ms) =>
    ms == null ? '–' : '${(ms / 1000).toStringAsFixed(ms < 1000 ? 2 : 1)}s';

String _errorRate(double rate) {
  if (rate > 0 && rate < .00005) return '<0.01%';
  return _percent(rate, rate > 0 && rate < .001 ? 2 : 1);
}

Color _tone(double rate) =>
    rate >= .05 ? Mocha.red : (rate >= .01 ? Mocha.peach : Mocha.green);

double? _cacheRate(RemoteDashboardModelTotals t) {
  if (t.cacheRate != null) return t.cacheRate;
  final input = t.inputTokens + t.cacheReadTokens;
  return input == 0 ? null : t.cacheReadTokens / input;
}

String _relative(int timestamp, int through) {
  final delta = Duration(milliseconds: through - timestamp);
  if (delta.inDays > 0) return '${delta.inDays} 天前';
  if (delta.inHours > 0) return '${delta.inHours} 小时前';
  if (delta.inMinutes > 0) return '${delta.inMinutes} 分钟前';
  return '刚刚';
}

enum _Metric {
  model('模型', 0),
  requests('请求数', 66),
  cost('费用', 78, '按公开 API 单价估算的费用'),
  tokens('Tokens', 64, '未缓存输入、缓存读取、缓存写入与输出之和'),
  daily('Tokens/日 7d', 119, '最近 168 小时的 Token 总量除以 7，包含空闲日，不受所选时间范围影响。'),
  cache('缓存命中率', 94, '缓存读取 ÷（未缓存输入 + 缓存读取）'),
  errors('错误率', 80),
  tps('Tokens/s', 86, '平均每秒输出 Token 数'),
  ttft('TTFT', 75, '平均首 Token 延迟'),
  trend('趋势', 112);

  const _Metric(this.label, this.width, [this.hint]);
  final String label;
  final double width;
  final String? hint;

  num value(RemoteDashboardModel m) => switch (this) {
    requests => m.totals.requests,
    cost => m.totals.apiEquivalentCost,
    tokens => m.tokens,
    daily => m.rollingTokensPerDay?.totalTokens ?? -1,
    cache => _cacheRate(m.totals) ?? -1,
    errors => m.totals.errorRate,
    tps => m.totals.avgTokensPerSecond ?? -1,
    ttft => m.totals.avgTtftMs ?? -1,
    model || trend => 0,
  };
}

class _ModelTable extends StatefulWidget {
  const _ModelTable(this.view);
  final _ModelsView view;

  @override
  State<_ModelTable> createState() => _ModelTableState();
}

class _ModelTableState extends State<_ModelTable> {
  static const _limit = 25;
  final _scroll = ScrollController();
  _Metric _sort = _Metric.requests;
  bool _descending = true;
  int _shown = _limit;
  _ModelId? _expanded;

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  int _compare(RemoteDashboardModel a, RemoteDashboardModel b) {
    final diff = _sort == _Metric.model
        ? a.model.toLowerCase().compareTo(b.model.toLowerCase())
        : _sort.value(a).compareTo(_sort.value(b));
    if (diff != 0) return _descending ? -diff : diff;
    return _compareIds(a.id, b.id);
  }

  Widget _header(_Metric metric) {
    final selected = metric == _sort;
    final name = metric == _Metric.model;
    final sortable = metric != _Metric.trend;
    final hint = sortable ? metric.hint : '每${widget.view.bucket.label}请求数';
    final cell = Semantics(
      button: sortable,
      value: selected ? (_descending ? '降序' : '升序') : null,
      child: InkWell(
        onTap: sortable
            ? () => setState(() {
                _descending = selected ? !_descending : !name;
                _sort = metric;
              })
            : null,
        child: Container(
          height: 38,
          alignment: name ? Alignment.centerLeft : Alignment.centerRight,
          padding: EdgeInsets.only(left: name ? 36 : 6, right: 6),
          child: FittedBox(
            fit: BoxFit.scaleDown,
            child: Row(
              mainAxisSize: MainAxisSize.min,
              spacing: 3,
              children: [
                Text(
                  metric.label,
                  style: _label.copyWith(
                    fontWeight: FontWeight.w500,
                    color: selected ? Mocha.text : Mocha.muted,
                  ),
                ),
                if (selected)
                  Icon(
                    _descending ? Icons.arrow_downward : Icons.arrow_upward,
                    size: 12,
                    color: Mocha.text,
                  ),
              ],
            ),
          ),
        ),
      ),
    );
    return hint == null ? cell : Tooltip(message: hint, child: cell);
  }

  Widget _cell(_Metric metric, RemoteDashboardModel m, Color color) {
    final t = m.totals;
    final daily = m.rollingTokensPerDay?.totalTokens;
    final cache = _cacheRate(t);
    final trend = widget.view.trends[m.id];
    final errorColor = _tone(t.errorRate);
    Widget number(String text, {String? title}) {
      final value = FittedBox(
        fit: BoxFit.scaleDown,
        child: Text(text, style: _number),
      );
      return title == null ? value : Tooltip(message: title, child: value);
    }

    final value = switch (metric) {
      _Metric.requests => Column(
        crossAxisAlignment: CrossAxisAlignment.end,
        mainAxisSize: MainAxisSize.min,
        spacing: 5,
        children: [
          number(reportCount(t.requests)),
          ClipRRect(
            borderRadius: BorderRadius.circular(2),
            child: ColoredBox(
              color: _line,
              child: Align(
                alignment: Alignment.centerLeft,
                child: FractionallySizedBox(
                  widthFactor:
                      t.requests / math.max(1, widget.view.top.totals.requests),
                  child: Container(height: 4, color: color),
                ),
              ),
            ),
          ),
        ],
      ),
      _Metric.cost => number(
        _price(t.apiEquivalentCost, t.unpricedRequests),
        title: t.unpricedRequests > 0
            ? '${reportCount(t.unpricedRequests)} 次请求未定价'
            : null,
      ),
      _Metric.tokens => number(
        _compact(m.tokens),
        title: '${reportCount(m.tokens)} Tokens',
      ),
      _Metric.daily =>
        daily == null
            ? number('–')
            : number(
                _compact(daily),
                title: '${reportCount(daily)} Tokens/日 · 近 7 天日均',
              ),
      _Metric.cache => number(cache == null ? '–' : _percent(cache)),
      _Metric.errors =>
        t.failedRequests == 0
            ? Text('0%', style: _number.copyWith(color: Mocha.muted))
            : Tooltip(
                message: '${reportCount(t.failedRequests)} 次失败',
                child: FittedBox(
                  fit: BoxFit.scaleDown,
                  child: Container(
                    padding: const EdgeInsets.symmetric(
                      vertical: 2,
                      horizontal: 8,
                    ),
                    decoration: BoxDecoration(
                      color: errorColor.withValues(alpha: .13),
                      borderRadius: BorderRadius.circular(12),
                    ),
                    child: Text(
                      _errorRate(t.errorRate),
                      style: _number.copyWith(color: errorColor, fontSize: 11),
                    ),
                  ),
                ),
              ),
      _Metric.tps => number(t.avgTokensPerSecond?.toStringAsFixed(1) ?? '–'),
      _Metric.ttft => number(_duration(t.avgTtftMs)),
      _Metric.trend => trend == null ? number('–') : _Sparkline(trend, color),
      _Metric.model => throw StateError(
        'Model labels occupy the pinned column',
      ),
    };
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 6),
      child: Align(alignment: Alignment.centerRight, child: value),
    );
  }

  Widget _name(RemoteDashboardModel m, Color color, bool expanded) => Tooltip(
    message: '${m.model} · ${m.provider}',
    child: Padding(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 9),
      child: Row(
        spacing: 4,
        children: [
          AnimatedRotation(
            turns: expanded ? .25 : 0,
            duration: const Duration(milliseconds: 200),
            curve: _easeOut,
            child: Icon(
              Icons.chevron_right,
              size: 14,
              color: expanded ? Mocha.text : Mocha.muted,
            ),
          ),
          _Swatch(color),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  m.model,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: _number.copyWith(fontWeight: FontWeight.w500),
                ),
                Text(
                  m.provider,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: _label,
                ),
              ],
            ),
          ),
        ],
      ),
    ),
  );

  // One horizontal viewport keeps all rows synchronized. Paint the leading
  // cells and the expanded detail back at the viewport edge, above the metrics.
  Widget _pin(double width, Widget child) => AnimatedBuilder(
    animation: _scroll,
    builder: (context, child) => Transform.translate(
      offset: Offset(_scroll.hasClients ? _scroll.offset : 0, 0),
      child: child,
    ),
    child: SizedBox(width: width, child: child),
  );

  Widget _row(double pinned, RemoteDashboardModel? m) {
    final expanded = m != null && _expanded == m.id;
    final bg = expanded
        ? Color.alphaBlend(Mocha.mauve.withValues(alpha: .16), Mocha.base)
        : Mocha.base;
    final color = widget.view.colors[m?.id] ?? _other;
    final cells = Stack(
      alignment: Alignment.centerLeft,
      children: [
        Padding(
          padding: EdgeInsets.only(left: pinned),
          child: Row(
            children: [
              for (final metric in _Metric.values.skip(1))
                SizedBox(
                  width: metric.width,
                  child: m == null ? _header(metric) : _cell(metric, m, color),
                ),
            ],
          ),
        ),
        _pin(
          pinned,
          Material(
            color: bg,
            child: DecoratedBox(
              decoration: const BoxDecoration(
                border: Border(right: BorderSide(color: _line)),
              ),
              child: m == null
                  ? _header(_Metric.model)
                  : _name(m, color, expanded),
            ),
          ),
        ),
      ],
    );
    return DecoratedBox(
      decoration: const BoxDecoration(
        border: Border(top: BorderSide(color: _line)),
      ),
      child: Padding(
        padding: const EdgeInsets.only(top: 1),
        child: m == null
            ? cells
            : Material(
                color: bg,
                child: Semantics(
                  button: true,
                  expanded: expanded,
                  child: InkWell(
                    onTap: () =>
                        setState(() => _expanded = expanded ? null : m.id),
                    child: cells,
                  ),
                ),
              ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final models = [...widget.view.report.models]..sort(_compare);
    final visible = models.take(_shown);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const _PanelTitle('全部模型', '点按行展开详情，左右滑动比较各项指标。Tokens/日为最近 7 天日均。'),
        const SizedBox(height: 10),
        LayoutBuilder(
          builder: (context, constraints) {
            final width = constraints.maxWidth;
            final otherWidth = _Metric.values.fold<double>(
              0,
              (sum, m) => sum + m.width,
            );
            final pinned = math.max(
              width - otherWidth,
              (width * .41).clamp(138.0, 224.0),
            );
            return Scrollbar(
              controller: _scroll,
              child: SingleChildScrollView(
                controller: _scroll,
                scrollDirection: Axis.horizontal,
                child: SizedBox(
                  width: pinned + otherWidth,
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      _row(pinned, null),
                      for (final m in visible) ...[
                        _row(pinned, m),
                        if (m.id == _expanded)
                          _pin(
                            width,
                            _ModelDetail(
                              key: ValueKey(m.id),
                              model: m,
                              view: widget.view,
                            ),
                          ),
                      ],
                    ],
                  ),
                ),
              ),
            );
          },
        ),
        if (models.length > _limit) ...[
          const Divider(height: 1, color: _line),
          Wrap(
            alignment: WrapAlignment.center,
            crossAxisAlignment: WrapCrossAlignment.center,
            spacing: 8,
            children: [
              Text('${visible.length} / ${models.length}', style: _label),
              if (models.length > _shown)
                TextButton(
                  onPressed: () => setState(() => _shown += _limit * 4),
                  child: const Text('显示更多'),
                ),
              if (_shown > _limit)
                TextButton(
                  onPressed: () => setState(() => _shown = _limit),
                  child: const Text('收起'),
                ),
            ],
          ),
        ],
      ],
    );
  }
}

class _ModelDetail extends StatelessWidget {
  const _ModelDetail({super.key, required this.model, required this.view});
  final RemoteDashboardModel model;
  final _ModelsView view;

  Widget _facts(String title, List<(String, String, Color?)> values) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    spacing: 8,
    children: [
      Text(title, style: _label.copyWith(fontWeight: FontWeight.w500)),
      LayoutBuilder(
        builder: (context, constraints) {
          final cols = values.length == 3 && constraints.maxWidth >= 250
              ? 3
              : (constraints.maxWidth / 144).floor().clamp(2, values.length);
          return Wrap(
            spacing: 16,
            runSpacing: 12,
            children: [
              for (final (label, value, tone) in values)
                SizedBox(
                  width: (constraints.maxWidth - (cols - 1) * 16) / cols,
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    spacing: 2,
                    children: [
                      Text(label, style: _label),
                      Text(
                        value,
                        style: _number.copyWith(fontSize: 12.5, color: tone),
                      ),
                    ],
                  ),
                ),
            ],
          );
        },
      ),
    ],
  );

  Widget _tokens() {
    final t = model.totals;
    final daily = model.rollingTokensPerDay;
    final rows = [
      ('未缓存输入', t.inputTokens, daily?.inputTokens),
      ('缓存读取', t.cacheReadTokens, daily?.cacheReadTokens),
      ('缓存写入', t.cacheWriteTokens, daily?.cacheWriteTokens),
      ('输出', t.outputTokens, daily?.outputTokens),
      ('合计', model.tokens, daily?.totalTokens),
    ];
    Widget value(num? count) => count == null
        ? const Text('–', textAlign: TextAlign.right, style: _number)
        : Tooltip(
            message: '${reportCount(count)} Tokens',
            child: Text(
              _compact(count),
              textAlign: TextAlign.right,
              style: _number,
            ),
          );
    return Table(
      children: [
        TableRow(
          children: [
            Text('Tokens', style: _label.copyWith(fontWeight: FontWeight.w500)),
            const Text('区间总量', style: _label, textAlign: TextAlign.right),
            const Text('日均 · 7 天', style: _label, textAlign: TextAlign.right),
          ],
        ),
        for (final (label, total, avg) in rows)
          TableRow(
            children: [
              for (final child in [
                Text(label, style: _label),
                value(total),
                value(avg),
              ])
                Padding(padding: const EdgeInsets.only(top: 4), child: child),
            ],
          ),
      ],
    );
  }

  Widget _performance() {
    final source = view.report.modelPerformanceSeries;
    final points =
        (source ?? const <RemoteDashboardModelPerformancePoint>[])
            .where((p) => (p.model, p.provider) == model.id)
            .toList()
          ..sort((a, b) => a.timestamp.compareTo(b.timestamp));
    return _ModelChart(
      buckets: [for (final p in points) view.chartDate(p.timestamp)],
      bucket: view.bucket,
      performance: true,
      unavailable: source == null ? view.missingSeriesHint : null,
      requests: [for (final p in points) p.requests],
      series: [
        _Series('tps', 'Tokens/s', view.colors[model.id] ?? _palette.first, [
          for (final p in points) p.avgTokensPerSecond,
        ]),
        _Series('ttft', 'TTFT', _other, [
          for (final p in points)
            p.avgTtftMs == null ? null : p.avgTtftMs! / 1000,
        ], right: true),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = model.totals;
    final cache = _cacheRate(t);
    final through = view.report.period.through;
    final first = t.firstTimestamp;
    final last = t.lastTimestamp;
    final premium = t.totalPremiumRequests;
    final facts = Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: 16,
      children: [
        _facts('效率', [
          (
            '错误率',
            '${_errorRate(t.errorRate)} (${reportCount(t.failedRequests)} 次失败)',
            _tone(t.errorRate),
          ),
          ('缓存命中率', cache == null ? '–' : _percent(cache), null),
          (
            '缓存节省',
            t.cacheSavings == null ? '–' : _percent(t.cacheSavings!),
            (t.cacheSavings ?? 0) < 0 ? Mocha.red : null,
          ),
          (
            '高级请求',
            premium == null
                ? '–'
                : _decimal(premium, 2).replaceFirst(RegExp(r'\.?0+$'), ''),
            null,
          ),
          (
            'AI 积分',
            t.totalAiuNano == null ? '–' : _decimal(t.totalAiuNano! / 1e9, 2),
            null,
          ),
        ]),
        _facts('延迟', [
          ('平均耗时', _duration(t.avgDurationMs), null),
          ('平均 TTFT', _duration(t.avgTtftMs), null),
          ('Tokens/s', t.avgTokensPerSecond?.toStringAsFixed(1) ?? '–', null),
        ]),
        _tokens(),
        if (first != null && last != null)
          Tooltip(
            message: '首次：${reportDateTime(first)}\n最后：${reportDateTime(last)}',
            child: Text(
              '首次使用 ${_relative(first, through)} · 最后使用 ${_relative(last, through)}',
              style: _label,
            ),
          ),
      ],
    );
    return _Rise(
      child: Material(
        color: Mocha.mantle,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 16, 16, 18),
          child: LayoutBuilder(
            builder: (context, constraints) {
              final chart = _performance();
              if (constraints.maxWidth > 900) {
                return Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  spacing: 24,
                  children: [
                    SizedBox(width: 340, child: facts),
                    Expanded(child: chart),
                  ],
                );
              }
              return Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                spacing: 12,
                children: [facts, chart],
              );
            },
          ),
        ),
      ),
    );
  }
}
