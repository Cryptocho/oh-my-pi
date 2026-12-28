import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../remote/app_state.dart';
import '../remote/models.dart';
import '../remote/remote_client.dart';
import 'report_components.dart';
import 'report_source_selector.dart';
import 'report_trend_chart.dart';
import 'theme.dart';

class StatisticsPage extends StatefulWidget {
  const StatisticsPage({required this.app, required this.active, super.key});

  final RemoteAppState app;
  final bool active;

  @override
  State<StatisticsPage> createState() => _StatisticsPageState();
}

class _StatisticsPageState extends State<StatisticsPage> {
  String? _sourceComputerId;
  String? _sourceInstanceId;
  String? _reportSourceInstanceId;
  RemoteDashboardRange _range = RemoteDashboardRange.day;
  RemoteSpotlightAgentScope _spotlightAgent = RemoteSpotlightAgentScope.all;
  RemoteDashboardReport? _report;
  String? _error;
  bool _loading = false;
  int _requestVersion = 0;

  @override
  void initState() {
    super.initState();
    if (widget.active) _scheduleSourceReconciliation();
  }

  @override
  void didUpdateWidget(covariant StatisticsPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.active) _scheduleSourceReconciliation();
  }

  void _scheduleSourceReconciliation() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !widget.active) return;
      final source = _selectedSource ?? _onlineReportSources.firstOrNull;
      if (source == null) {
        if (_sourceComputerId != null || _report != null || _loading) {
          _requestVersion++;
          setState(() {
            _sourceComputerId = null;
            _sourceInstanceId = null;
            _reportSourceInstanceId = null;
            _report = null;
            _error = null;
            _loading = false;
          });
        }
        return;
      }
      if (_sourceComputerId != source.computerId ||
          _sourceInstanceId != source.instanceId) {
        setState(() {
          _sourceComputerId = source.computerId;
          _sourceInstanceId = source.instanceId;
          _reportSourceInstanceId = null;
          _report = null;
          _error = null;
        });
        unawaited(_load(source));
      }
    });
  }

  List<RemoteInstance> get _onlineReportSources => reportSourceComputers(
    widget.app.instances,
    widget.app.identityId,
    preferredComputerId: _sourceComputerId,
    preferredInstanceId: _sourceInstanceId,
  );

  RemoteInstance? get _selectedSource => _onlineReportSources
      .where((item) => item.computerId == _sourceComputerId)
      .firstOrNull;

  void _selectSource(RemoteInstance source) {
    if (!source.online) return;
    setState(() {
      _sourceComputerId = source.computerId;
      _sourceInstanceId = source.instanceId;
      _reportSourceInstanceId = null;
      _report = null;
      _error = null;
    });
    if (widget.active) unawaited(_load(source));
  }

  void _selectRange(RemoteDashboardRange range) {
    if (_range == range) return;
    setState(() {
      _range = range;
      _report = null;
      _error = null;
    });
    final source = _selectedSource;
    if (widget.active && source?.online == true) unawaited(_load(source!));
  }

  void _selectSpotlightAgent(RemoteSpotlightAgentScope agent) {
    if (_spotlightAgent == agent) return;
    setState(() => _spotlightAgent = agent);
  }

  Future<void> _load(RemoteInstance source) async {
    if (!source.online) return;
    final version = ++_requestVersion;
    final range = _range;
    final client = widget.app.client;
    if (client?.isOpen != true) {
      setState(() {
        _report = null;
        _error = '手机当前未连接到 Relay，请恢复连接后重试。';
        _loading = false;
      });
      return;
    }
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final report = await client!.fetchDashboard(
        source.computerId,
        source.instanceId,
        range: range,
      );
      if (!mounted || version != _requestVersion) return;
      if (!identical(widget.app.client, client)) {
        setState(() => _loading = false);
        return;
      }
      setState(() {
        _report = report;
        _reportSourceInstanceId = source.instanceId;
        _loading = false;
        _error = null;
      });
    } catch (error) {
      if (!mounted || version != _requestVersion) return;
      setState(() {
        _loading = false;
        _error = _errorMessage(error);
      });
    }
  }

  Future<void> _refresh() async {
    await widget.app.refreshInstances();
    final source = _selectedSource ?? _onlineReportSources.firstOrNull;
    if (source == null) {
      _requestVersion++;
      setState(() {
        _sourceComputerId = null;
        _sourceInstanceId = null;
        _reportSourceInstanceId = null;
        _report = null;
        _error = null;
        _loading = false;
      });
      return;
    }
    if (source.computerId != _sourceComputerId ||
        source.instanceId != _sourceInstanceId) {
      setState(() {
        _sourceComputerId = source.computerId;
        _sourceInstanceId = source.instanceId;
        _reportSourceInstanceId = null;
        _report = null;
        _error = null;
      });
    }
    await _load(source);
  }

  @override
  Widget build(BuildContext context) {
    final source = _selectedSource;
    final report = source?.instanceId == _reportSourceInstanceId
        ? _report
        : null;
    return RefreshIndicator(
      onRefresh: _refresh,
      child: CustomScrollView(
        physics: const AlwaysScrollableScrollPhysics(),
        slivers: [
          SliverAppBar(
            pinned: true,
            title: const Text('统计'),
            actions: [
              IconButton(
                tooltip: '刷新统计',
                onPressed: source?.online == true && !_loading
                    ? () => unawaited(_refresh())
                    : null,
                icon: const Icon(Icons.refresh_rounded),
              ),
            ],
          ),
          SliverPadding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 24),
            sliver: SliverToBoxAdapter(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  ReportSourceSelector(
                    instances: widget.app.instances,
                    identityId: widget.app.identityId,
                    selectedComputerId: _sourceComputerId,
                    preferredInstanceId: _sourceInstanceId,
                    onSelected: _selectSource,
                  ),
                  const SizedBox(height: 12),
                  _RangePicker(value: _range, onChanged: _selectRange),
                  const SizedBox(height: 12),
                  if (_sourceComputerId != null && source == null)
                    const _SourceUnavailable()
                  else if (_error != null)
                    ReportErrorCard(
                      message: _error!,
                      onRetry: () {
                        if (source != null) unawaited(_load(source));
                      },
                    )
                  else if (_loading && report == null)
                    const _ReportLoading()
                  else if (report == null && _onlineReportSources.isNotEmpty)
                    const _ReportIdle()
                  else if (report != null) ...[
                    if (_loading) ...[
                      const LinearProgressIndicator(minHeight: 2),
                      const SizedBox(height: 10),
                    ],
                    if (report.truncated) ...[
                      const _TruncatedNotice(),
                      const SizedBox(height: 10),
                    ],
                    _DashboardOverview(report: report),
                    const SizedBox(height: 12),
                    _SpotlightSection(
                      spotlight: report.spotlight,
                      selectedAgent: _spotlightAgent,
                      onAgentChanged: _selectSpotlightAgent,
                    ),
                  ],
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _SpotlightSection extends StatelessWidget {
  const _SpotlightSection({
    required this.spotlight,
    required this.selectedAgent,
    required this.onAgentChanged,
  });

  final List<RemoteDashboardSpotlight>? spotlight;
  final RemoteSpotlightAgentScope selectedAgent;
  final ValueChanged<RemoteSpotlightAgentScope> onAgentChanged;

  @override
  Widget build(BuildContext context) {
    final scopes = spotlight;
    if (scopes == null) {
      return const ReportSection(
        title: 'Spotlight',
        child: Text(
          '当前电脑未返回 Spotlight 统计，可能是旧版或数据暂不可用。',
          style: TextStyle(color: Mocha.muted, height: 1.4),
        ),
      );
    }
    final stats = scopes
        .where((item) => item.agent == selectedAgent)
        .firstOrNull;
    if (stats == null) {
      return const ReportSection(
        title: 'Spotlight',
        child: Text(
          '当前选择的会话范围统计暂不可用。',
          style: TextStyle(color: Mocha.muted, height: 1.4),
        ),
      );
    }
    if (stats.sessions == 0) {
      return ReportSection(
        title: 'Spotlight',
        subtitle: '按会话范围统计',
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            _SpotlightAgentPicker(
              value: selectedAgent,
              onChanged: onAgentChanged,
            ),
            const SizedBox(height: 14),
            const Text(
              '此时间范围暂无 Spotlight 活动。',
              style: TextStyle(color: Mocha.muted, height: 1.4),
            ),
          ],
        ),
      );
    }

    final tokenEstimate = stats.netTokens;
    final usdEstimate = stats.netUsd;
    final hasHoldoutBaseline = stats.holdouts > 0;
    final hasNetEstimate =
        hasHoldoutBaseline &&
        (tokenEstimate.value != null || usdEstimate.value != null);
    final activityPoints = stats.activity
        .map(
          (point) => ReportTrendPoint(
            at: DateTime.fromMillisecondsSinceEpoch(point.timestamp).toLocal(),
            value: point.results.toDouble(),
          ),
        )
        .toList();
    return ReportSection(
      title: 'Spotlight',
      subtitle: stats.holdouts == 0 ? '未设对照组，只展示实际裁剪量和回读量。' : '对照样本充足时，另列对照估算。',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _SpotlightAgentPicker(
            value: selectedAgent,
            onChanged: onAgentChanged,
          ),
          const SizedBox(height: 14),
          _ReportMetricGrid(
            metrics: [
              ReportMetricCard(
                label: '节省的 Token',
                value: _signedTokens(stats.savedTokens),
                detail: '未扣除后续回读',
                icon: Icons.token_outlined,
                color: stats.savedTokens < 0 ? Mocha.red : Mocha.green,
              ),
              ReportMetricCard(
                label: '评分成本',
                value: reportCost(stats.spotlightUsd),
                detail:
                    '${reportCount(stats.scoringQueries)} 次评分查询'
                    '${stats.scoringPromptTokens == null ? '' : ' · ${reportTokens(stats.scoringPromptTokens!)} prompt tokens'}',
                icon: Icons.payments_outlined,
                color: Mocha.peach,
              ),
              ReportMetricCard(
                label: '评分调用 P50',
                value: stats.overhead.spotlightMsP50 == null
                    ? '暂无数据'
                    : reportDuration(stats.overhead.spotlightMsP50!),
                detail: stats.overhead.failureRate == null
                    ? null
                    : '失败率 ${reportPercent(stats.overhead.failureRate!)}',
                icon: Icons.timer_outlined,
                color: Mocha.yellow,
              ),
              ReportMetricCard(
                label: '评分调用 P90',
                value: stats.overhead.spotlightMsP90 == null
                    ? '暂无数据'
                    : reportDuration(stats.overhead.spotlightMsP90!),
                detail: stats.overhead.shapeMsP50 == null
                    ? null
                    : '塑形 P50 ${reportDuration(stats.overhead.shapeMsP50!)}',
                icon: Icons.speed_rounded,
                color: Mocha.blue,
              ),
            ],
          ),
          const SizedBox(height: 14),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              _SpotlightFact(
                label: 'Spotlight 会话',
                value: reportCount(stats.sessions),
              ),
              _SpotlightFact(label: '评估结果', value: reportCount(stats.results)),
              _SpotlightFact(
                label: '已缩短',
                value:
                    '${reportCount(stats.shaped)} / ${reportCount(stats.results)}',
              ),
              _SpotlightFact(
                label: '回读 tokens',
                value: reportTokens(stats.recoveredTokens),
              ),
              _SpotlightFact(label: '对照样本', value: reportCount(stats.holdouts)),
              _SpotlightFact(
                label: '塑形耗时',
                value: reportDuration(stats.shapeMs),
              ),
            ],
          ),
          const SizedBox(height: 12),
          if (hasNetEstimate) ...[
            Text(
              '对照样本估算 · ${reportCount(stats.holdouts)} 个样本',
              style: const TextStyle(
                color: Mocha.text,
                fontSize: 12,
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 5),
            Text(
              '${tokenEstimate.value == null ? 'tokens —' : '${_signedTokens(tokenEstimate.value!)} tokens'}'
              ' · ${usdEstimate.value == null ? '成本 —' : _signedCost(usdEstimate.value!)}',
              style: const TextStyle(color: Mocha.text, fontSize: 13),
            ),
            if (tokenEstimate.value != null &&
                _estimateInterval(tokenEstimate, reportTokens) != null) ...[
              const SizedBox(height: 3),
              Text(
                _estimateInterval(tokenEstimate, reportTokens)!,
                style: const TextStyle(color: Mocha.muted, fontSize: 11),
              ),
            ],
          ] else if (stats.holdouts > 0)
            Text(
              '对照样本不足，暂不估算净值。',
              style: const TextStyle(color: Mocha.muted, fontSize: 12),
            ),
          const SizedBox(height: 14),
          Text(
            '评估结果活动',
            style: TextStyle(
              color: Mocha.text,
              fontSize: 13,
              fontWeight: FontWeight.w600,
            ),
          ),
          const SizedBox(height: 8),
          if (activityPoints.isEmpty)
            const Text(
              '暂无可绘制的活动序列。',
              style: TextStyle(color: Mocha.muted, fontSize: 12),
            )
          else
            ReportTrendChart(
              points: activityPoints,
              color: Mocha.mauve,
              formatValue: (value) => '${reportCount(value)} 个结果',
            ),
        ],
      ),
    );
  }
}

class _SpotlightAgentPicker extends StatelessWidget {
  const _SpotlightAgentPicker({required this.value, required this.onChanged});

  final RemoteSpotlightAgentScope value;
  final ValueChanged<RemoteSpotlightAgentScope> onChanged;

  @override
  Widget build(BuildContext context) => Wrap(
    spacing: 7,
    children: [
      for (final agent in RemoteSpotlightAgentScope.values)
        ChoiceChip(
          label: Text(agent.label),
          selected: value == agent,
          onSelected: (_) => onChanged(agent),
          visualDensity: VisualDensity.compact,
          materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
        ),
    ],
  );
}

class _SpotlightFact extends StatelessWidget {
  const _SpotlightFact({required this.label, required this.value});

  final String label;
  final String value;

  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
    decoration: BoxDecoration(
      color: Mocha.surface.withValues(alpha: .7),
      borderRadius: BorderRadius.circular(8),
    ),
    child: Text(
      '$label $value',
      style: const TextStyle(color: Mocha.text, fontSize: 12),
    ),
  );
}

String _signedTokens(double value) {
  final sign = value > 0
      ? '+'
      : value < 0
      ? '−'
      : '';
  return '$sign${reportTokens(value.abs())}';
}

String _signedCost(double value) {
  final sign = value > 0
      ? '+'
      : value < 0
      ? '−'
      : '';
  return '$sign${reportCost(value.abs())}';
}

String? _estimateInterval(
  RemoteSpotlightEstimate estimate,
  String Function(num value) format,
) {
  if (estimate.lo == null || estimate.hi == null) return null;
  return '90% 区间 ${format(estimate.lo!)} ～ ${format(estimate.hi!)}';
}

class _RangePicker extends StatelessWidget {
  const _RangePicker({required this.value, required this.onChanged});

  final RemoteDashboardRange value;
  final ValueChanged<RemoteDashboardRange> onChanged;

  static const _ranges = RemoteDashboardRange.values;

  @override
  Widget build(BuildContext context) => SingleChildScrollView(
    scrollDirection: Axis.horizontal,
    child: Row(
      children: [
        for (final range in _ranges) ...[
          ChoiceChip(
            label: Text(_rangeLabel(range)),
            selected: value == range,
            onSelected: (_) => onChanged(range),
            visualDensity: VisualDensity.compact,
            materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
          ),
          if (range != _ranges.last) const SizedBox(width: 7),
        ],
      ],
    ),
  );
}

class _DashboardOverview extends StatelessWidget {
  const _DashboardOverview({required this.report});

  final RemoteDashboardReport report;

  @override
  Widget build(BuildContext context) {
    final totals = report.summary;
    final totalTokens =
        totals.inputTokens +
        totals.outputTokens +
        totals.cacheReadTokens +
        totals.cacheWriteTokens;
    final costPoints = report.costSeries
        .where((point) => point.costAvailable)
        .map(
          (point) => ReportTrendPoint(
            at: DateTime.fromMillisecondsSinceEpoch(point.timestamp).toLocal(),
            value:
                point.input + point.output + point.cacheRead + point.cacheWrite,
          ),
        )
        .toList();
    final requestPoints = report.series
        .map(
          (point) => ReportTrendPoint(
            at: DateTime.fromMillisecondsSinceEpoch(point.timestamp).toLocal(),
            value: point.requests.toDouble(),
          ),
        )
        .toList();
    final tokenPoints = report.series
        .map(
          (point) => ReportTrendPoint(
            at: DateTime.fromMillisecondsSinceEpoch(point.timestamp).toLocal(),
            value: point.tokens.toDouble(),
          ),
        )
        .toList();
    final periodLabel = report.period.currentDay == null
        ? '截至 ${reportDateTime(report.period.through)}'
        : '截至 ${report.period.currentDay} · 源电脑本地日期';

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _SummaryGrid(totals: totals, totalTokens: totalTokens),
        const SizedBox(height: 12),
        ReportSection(
          title: '请求活动',
          subtitle:
              '${_rangeLabel(_rangeFrom(report.range))} · $periodLabel · 按本机统计记录汇总',
          child: ReportTrendChart(
            points: requestPoints,
            color: Mocha.blue,
            currentDay: report.period.currentDay,
            formatValue: (value) => '${reportCount(value)} 次请求',
          ),
        ),
        const SizedBox(height: 12),
        ReportSection(
          title: 'Token 活动',
          child: ReportTrendChart(
            points: tokenPoints,
            color: Mocha.mauve,
            currentDay: report.period.currentDay,
            formatValue: (value) => '${reportTokens(value)} tokens',
          ),
        ),
        const SizedBox(height: 12),
        _TokenMixSection(totals: totals, series: report.series),
        const SizedBox(height: 12),
        ReportSection(
          title: 'API 等价成本',
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (totals.costAvailable) ...[
                ReportTrendChart(
                  points: costPoints,
                  color: Mocha.peach,
                  formatValue: reportCost,
                ),
                const SizedBox(height: 14),
                _CostMix(breakdown: totals.costBreakdown),
              ] else
                Text(
                  totals.requests == 0 ? '此时间范围暂无活动。' : '此范围内暂无已定价成本。',
                  style: const TextStyle(color: Mocha.muted, height: 1.4),
                ),
              if (totals.unpricedRequests > 0) ...[
                const SizedBox(height: 10),
                Text(
                  '${reportCount(totals.unpricedRequests)} 次调用没有公开价格，成本合计不包含这些调用。',
                  style: const TextStyle(color: Mocha.yellow, fontSize: 12),
                ),
              ],
            ],
          ),
        ),
        const SizedBox(height: 12),
        _ModelBreakdown(models: report.models),
        const SizedBox(height: 12),
        _ProviderBreakdown(providers: report.providers),
        const SizedBox(height: 12),
        _AttributionBreakdown(attribution: report.attribution),
      ],
    );
  }
}

class _SummaryGrid extends StatelessWidget {
  const _SummaryGrid({required this.totals, required this.totalTokens});

  final RemoteDashboardSummary totals;
  final int totalTokens;

  @override
  Widget build(BuildContext context) {
    final metrics = [
      ReportMetricCard(
        label: '请求',
        value: reportCount(totals.requests),
        detail:
            '${reportCount(totals.successfulRequests)} 成功 · ${reportCount(totals.failedRequests)} 失败',
        icon: Icons.forum_outlined,
        color: Mocha.blue,
      ),
      ReportMetricCard(
        label: 'Tokens',
        value: reportTokens(totalTokens),
        detail:
            '输入 ${reportTokens(totals.inputTokens)} · 输出 ${reportTokens(totals.outputTokens)}',
        icon: Icons.token_outlined,
        color: Mocha.mauve,
      ),
      ReportMetricCard(
        label: '错误率',
        value: reportPercent(totals.errorRate),
        detail: '${reportCount(totals.failedRequests)} 次失败请求',
        icon: Icons.error_outline_rounded,
        color: totals.errorRate > 0 ? Mocha.red : Mocha.green,
      ),
      ReportMetricCard(
        label: 'API 等价成本',
        value: totals.costAvailable
            ? reportCost(totals.apiEquivalentCost)
            : totals.requests == 0
            ? '暂无数据'
            : '无定价',
        detail: totals.unpricedRequests > 0
            ? '${reportCount(totals.unpricedRequests)} 次未定价'
            : !totals.costAvailable && totals.requests > 0
            ? '此范围内没有公开价格'
            : null,
        icon: Icons.payments_outlined,
        color: Mocha.peach,
      ),
      ReportMetricCard(
        label: 'Cache 命中率',
        value: reportPercent(totals.cacheRate),
        detail: totals.costAvailable
            ? reportCacheSavings(totals.cacheSavings)
            : '暂无已定价成本估算',
        icon: Icons.cached_rounded,
        color: Mocha.teal,
      ),
      ReportMetricCard(
        label: '模型请求耗时',
        value: reportTotalDuration(totals.activeTimeMs),
        detail: totals.avgDurationMs == null
            ? '平均请求耗时暂无数据'
            : '平均请求 ${reportDuration(totals.avgDurationMs!)}',
        icon: Icons.timer_outlined,
        color: Mocha.yellow,
      ),
      ReportMetricCard(
        label: '首字时间 TTFT',
        value: totals.avgTtftMs == null
            ? '暂无数据'
            : reportDuration(totals.avgTtftMs!),
        icon: Icons.hourglass_top_rounded,
        color: Mocha.green,
      ),
      ReportMetricCard(
        label: '生成速度',
        value: totals.avgTokensPerSecond == null
            ? '暂无数据'
            : '${totals.avgTokensPerSecond!.toStringAsFixed(1)} tok/s',
        icon: Icons.speed_rounded,
        color: Mocha.blue,
      ),
    ];
    return _ReportMetricGrid(metrics: metrics);
  }
}

class _ReportMetricGrid extends StatelessWidget {
  const _ReportMetricGrid({required this.metrics});

  final List<ReportMetricCard> metrics;

  @override
  Widget build(BuildContext context) => Column(
    children: [
      for (var index = 0; index < metrics.length; index += 2)
        Padding(
          padding: EdgeInsets.only(bottom: index + 2 < metrics.length ? 10 : 0),
          child: IntrinsicHeight(
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Expanded(child: metrics[index]),
                if (index + 1 < metrics.length) ...[
                  const SizedBox(width: 10),
                  Expanded(child: metrics[index + 1]),
                ],
              ],
            ),
          ),
        ),
    ],
  );
}

class _TokenMixSection extends StatelessWidget {
  const _TokenMixSection({required this.totals, required this.series});

  final RemoteDashboardSummary totals;
  final List<RemoteDashboardSeriesPoint> series;

  @override
  Widget build(BuildContext context) {
    final values = [
      _MixValue('输入', totals.inputTokens.toDouble(), Mocha.blue),
      _MixValue('输出', totals.outputTokens.toDouble(), Mocha.mauve),
      _MixValue('缓存读取', totals.cacheReadTokens.toDouble(), Mocha.green),
      _MixValue('缓存写入', totals.cacheWriteTokens.toDouble(), Mocha.peach),
    ];
    final total = values.fold<double>(0, (sum, item) => sum + item.value);
    return ReportSection(
      title: 'Token 组成',
      subtitle: '按时间堆叠输入、输出与缓存读写',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (series.isEmpty)
            const Padding(
              padding: EdgeInsets.only(bottom: 8),
              child: Text(
                '此时间范围暂无 Token 序列。',
                style: TextStyle(color: Mocha.muted, fontSize: 12),
              ),
            )
          else
            SizedBox(
              height: 84,
              width: double.infinity,
              child: CustomPaint(
                painter: _TokenMixPainter(series),
                child: const SizedBox.expand(),
              ),
            ),
          const SizedBox(height: 12),
          ClipRRect(
            borderRadius: BorderRadius.circular(6),
            child: SizedBox(
              height: 13,
              child: Row(
                children: [
                  for (final value in values)
                    if (value.value > 0)
                      Expanded(
                        flex: (value.value / (total == 0 ? 1 : total) * 1000)
                            .round()
                            .clamp(1, 1000)
                            .toInt(),
                        child: ColoredBox(color: value.color),
                      ),
                  if (total == 0)
                    const Expanded(child: ColoredBox(color: Mocha.overlay)),
                ],
              ),
            ),
          ),
          const SizedBox(height: 13),
          for (final value in values) ...[
            Row(
              children: [
                Container(
                  width: 8,
                  height: 8,
                  decoration: BoxDecoration(
                    color: value.color,
                    borderRadius: BorderRadius.circular(2),
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    value.label,
                    style: const TextStyle(color: Mocha.muted, fontSize: 12),
                  ),
                ),
                Text(
                  reportTokens(value.value),
                  style: const TextStyle(color: Mocha.text, fontSize: 12),
                ),
              ],
            ),
            if (value != values.last) const SizedBox(height: 7),
          ],
        ],
      ),
    );
  }
}

class _TokenMixPainter extends CustomPainter {
  const _TokenMixPainter(this.series);

  final List<RemoteDashboardSeriesPoint> series;

  @override
  void paint(Canvas canvas, Size size) {
    if (series.isEmpty || size.width <= 0 || size.height <= 0) return;
    const top = 4.0;
    const bottom = 5.0;
    final plot = Rect.fromLTRB(0, top, size.width, size.height - bottom);
    final points = [...series]
      ..sort((a, b) => a.timestamp.compareTo(b.timestamp));
    final values = points
        .map(
          (point) => [
            point.inputTokens.toDouble(),
            point.outputTokens.toDouble(),
            point.cacheReadTokens.toDouble(),
            point.cacheWriteTokens.toDouble(),
          ],
        )
        .toList();
    var maxTotal = 0.0;
    for (final item in values) {
      final total = item.fold<double>(0, (sum, value) => sum + value);
      if (total > maxTotal) maxTotal = total;
    }
    if (maxTotal <= 0) return;

    final grid = Paint()
      ..color = Mocha.overlay.withValues(alpha: .52)
      ..strokeWidth = 1;
    for (var row = 0; row <= 2; row++) {
      final y = plot.top + plot.height * row / 2;
      canvas.drawLine(Offset(0, y), Offset(size.width, y), grid);
    }
    const colors = [Mocha.blue, Mocha.mauve, Mocha.green, Mocha.peach];
    final barWidth = (plot.width / points.length * .72)
        .clamp(1.0, 6.0)
        .toDouble();
    final first = points.first.timestamp;
    final last = points.last.timestamp;
    final span = last - first;
    for (var index = 0; index < values.length; index++) {
      var y = plot.bottom;
      final fraction = points.length == 1
          ? .5
          : span <= 0
          ? index / (points.length - 1)
          : (points[index].timestamp - first) / span;
      final center = plot.left + plot.width * fraction;
      final x = center - barWidth / 2;
      for (var component = 0; component < colors.length; component++) {
        final height = plot.height * values[index][component] / maxTotal;
        if (height > 0) {
          y -= height;
          canvas.drawRect(
            Rect.fromLTWH(x, y, barWidth, height),
            Paint()..color = colors[component],
          );
        }
      }
    }
  }

  @override
  bool shouldRepaint(covariant _TokenMixPainter oldDelegate) =>
      oldDelegate.series != series;
}

class _MixValue {
  const _MixValue(this.label, this.value, this.color);

  final String label;
  final double value;
  final Color color;
}

class _CostMix extends StatelessWidget {
  const _CostMix({required this.breakdown});

  final RemoteDashboardCostBreakdown breakdown;

  @override
  Widget build(BuildContext context) {
    final values = [
      _MixValue('输入', breakdown.input, Mocha.blue),
      _MixValue('输出', breakdown.output, Mocha.mauve),
      _MixValue('缓存读取', breakdown.cacheRead, Mocha.green),
      _MixValue('缓存写入', breakdown.cacheWrite, Mocha.peach),
    ];
    final total = values.fold<double>(0, (sum, item) => sum + item.value);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const Text(
          '成本组成',
          style: TextStyle(
            color: Mocha.text,
            fontSize: 13,
            fontWeight: FontWeight.w600,
          ),
        ),
        const SizedBox(height: 8),
        ClipRRect(
          borderRadius: BorderRadius.circular(6),
          child: SizedBox(
            height: 9,
            child: Row(
              children: [
                for (final value in values)
                  if (value.value > 0)
                    Expanded(
                      flex: (value.value / (total == 0 ? 1 : total) * 1000)
                          .round()
                          .clamp(1, 1000)
                          .toInt(),
                      child: ColoredBox(color: value.color),
                    ),
                if (total == 0)
                  const Expanded(child: ColoredBox(color: Mocha.overlay)),
              ],
            ),
          ),
        ),
        const SizedBox(height: 9),
        Wrap(
          spacing: 12,
          runSpacing: 5,
          children: [
            for (final value in values)
              Text(
                '${value.label} ${reportCost(value.value)}',
                style: const TextStyle(color: Mocha.muted, fontSize: 10),
              ),
          ],
        ),
      ],
    );
  }
}

class _ModelBreakdown extends StatelessWidget {
  const _ModelBreakdown({required this.models});

  final List<RemoteDashboardModel> models;

  @override
  Widget build(BuildContext context) => _BreakdownCard(
    title: '模型',
    emptyMessage: '此时间范围没有模型调用统计。',
    count: models.length,
    children: [
      for (final model in models)
        _BreakdownEntry(
          title: model.model,
          subtitle: model.provider,
          totals: model.totals,
          modelTotals: model.totals,
        ),
    ],
  );
}

class _ProviderBreakdown extends StatelessWidget {
  const _ProviderBreakdown({required this.providers});

  final List<RemoteDashboardProvider> providers;

  @override
  Widget build(BuildContext context) => _BreakdownCard(
    title: '提供商',
    emptyMessage: '此时间范围没有提供商统计。',
    count: providers.length,
    children: [
      for (final provider in providers)
        _BreakdownEntry(title: provider.provider, totals: provider.totals),
    ],
  );
}

class _AttributionBreakdown extends StatelessWidget {
  const _AttributionBreakdown({required this.attribution});

  final List<RemoteDashboardAttribution> attribution;

  @override
  Widget build(BuildContext context) => _BreakdownCard(
    title: '调用来源',
    emptyMessage: '此时间范围没有来源归因。',
    count: attribution.length,
    children: [
      for (final item in attribution)
        _BreakdownEntry(
          title: _attributionLabel(item.kind),
          subtitle: item.name,
          attributionTotals: item.totals,
        ),
    ],
  );
}

class _BreakdownCard extends StatelessWidget {
  const _BreakdownCard({
    required this.title,
    required this.emptyMessage,
    required this.count,
    required this.children,
  });

  final String title;
  final String emptyMessage;
  final int count;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => ReportSection(
    title: title,
    subtitle: count == 0 ? null : '$count 项 · 点按查看聚合明细',
    child: count == 0
        ? Text(emptyMessage, style: const TextStyle(color: Mocha.muted))
        : Column(children: [for (final child in children) child]),
  );
}

class _BreakdownEntry extends StatelessWidget {
  const _BreakdownEntry({
    required this.title,
    this.subtitle,
    this.totals,
    this.modelTotals,
    this.attributionTotals,
  });

  final String title;
  final String? subtitle;
  final RemoteDashboardBreakdown? totals;
  final RemoteDashboardModelTotals? modelTotals;
  final RemoteDashboardAttributionTotals? attributionTotals;

  @override
  Widget build(BuildContext context) => ExpansionTile(
    tilePadding: EdgeInsets.zero,
    childrenPadding: const EdgeInsets.only(bottom: 10),
    title: Text(
      title,
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      style: const TextStyle(color: Mocha.text, fontSize: 13),
    ),
    subtitle: subtitle == null
        ? null
        : Text(
            subtitle!,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(color: Mocha.muted, fontSize: 11),
          ),
    trailing: Text(
      _entryMetric(totals, attributionTotals),
      style: const TextStyle(color: Mocha.peach, fontSize: 12),
    ),
    children: [
      _TotalsDetails(
        totals: totals,
        modelTotals: modelTotals,
        attributionTotals: attributionTotals,
      ),
    ],
  );
}

class _TotalsDetails extends StatelessWidget {
  const _TotalsDetails({this.totals, this.modelTotals, this.attributionTotals});

  final RemoteDashboardBreakdown? totals;
  final RemoteDashboardModelTotals? modelTotals;
  final RemoteDashboardAttributionTotals? attributionTotals;

  @override
  Widget build(BuildContext context) {
    final breakdown = totals;
    final details = <(String, String)>[
      if (breakdown != null) ...[
        ('请求', reportCount(breakdown.requests)),
        ('成功', reportCount(breakdown.successfulRequests)),
        ('失败', reportCount(breakdown.failedRequests)),
        ('错误率', reportPercent(breakdown.errorRate)),
        ('输入 tokens', reportTokens(breakdown.inputTokens)),
        ('输出 tokens', reportTokens(breakdown.outputTokens)),
        ('缓存读取', reportTokens(breakdown.cacheReadTokens)),
        ('缓存写入', reportTokens(breakdown.cacheWriteTokens)),
        ('未定价请求', reportCount(breakdown.unpricedRequests)),
      ] else if (attributionTotals case final attribution?) ...[
        ('请求', reportCount(attribution.requests)),
        ('输入 tokens', reportTokens(attribution.inputTokens)),
        ('输出 tokens', reportTokens(attribution.outputTokens)),
        ('缓存读取', reportTokens(attribution.cacheReadTokens)),
        ('缓存写入', reportTokens(attribution.cacheWriteTokens)),
      ],
      if (modelTotals?.avgDurationMs != null)
        ('平均耗时', reportDuration(modelTotals!.avgDurationMs!)),
      if (modelTotals?.avgTtftMs != null)
        ('TTFT', reportDuration(modelTotals!.avgTtftMs!)),
      if (modelTotals?.avgTokensPerSecond != null)
        (
          '生成速度',
          '${modelTotals!.avgTokensPerSecond!.toStringAsFixed(1)} tok/s',
        ),
    ];
    return LayoutBuilder(
      builder: (context, constraints) {
        final width = (constraints.maxWidth - 8) / 2;
        return Wrap(
          spacing: 8,
          runSpacing: 7,
          children: [
            for (final (label, value) in details)
              SizedBox(
                width: width,
                child: Text(
                  '$label  $value',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(color: Mocha.muted, fontSize: 11),
                ),
              ),
          ],
        );
      },
    );
  }
}

String _entryMetric(
  RemoteDashboardBreakdown? totals,
  RemoteDashboardAttributionTotals? attributionTotals,
) {
  final cost =
      totals?.apiEquivalentCost ?? attributionTotals!.apiEquivalentCost;
  final requests = totals?.requests ?? attributionTotals!.requests;
  return cost > 0 ? reportCost(cost) : '${reportCount(requests)} 次';
}

class _ReportLoading extends StatelessWidget {
  const _ReportLoading();

  @override
  Widget build(BuildContext context) => const Card(
    child: Padding(
      padding: EdgeInsets.all(22),
      child: Column(
        children: [
          CircularProgressIndicator(),
          SizedBox(height: 12),
          Text('正在读取统计报表…', style: TextStyle(color: Mocha.muted)),
        ],
      ),
    ),
  );
}

class _ReportIdle extends StatelessWidget {
  const _ReportIdle();

  @override
  Widget build(BuildContext context) => const Card(
    child: Padding(
      padding: EdgeInsets.all(18),
      child: Row(
        children: [
          Icon(Icons.touch_app_outlined, color: Mocha.muted),
          SizedBox(width: 10),
          Expanded(
            child: Text(
              '选择一台在线的自有电脑，再查看其统计数据。',
              style: TextStyle(color: Mocha.muted),
            ),
          ),
        ],
      ),
    ),
  );
}

class _SourceUnavailable extends StatelessWidget {
  const _SourceUnavailable();

  @override
  Widget build(BuildContext context) => const Card(
    child: Padding(
      padding: EdgeInsets.all(16),
      child: Row(
        children: [
          Icon(Icons.info_outline_rounded, color: Mocha.yellow),
          SizedBox(width: 10),
          Expanded(
            child: Text(
              '原报表来源当前不可用。请从上方明确选择另一台在线电脑。',
              style: TextStyle(color: Mocha.muted, height: 1.4),
            ),
          ),
        ],
      ),
    ),
  );
}

class _TruncatedNotice extends StatelessWidget {
  const _TruncatedNotice();

  @override
  Widget build(BuildContext context) => const Card(
    child: Padding(
      padding: EdgeInsets.symmetric(horizontal: 14, vertical: 11),
      child: Row(
        children: [
          Icon(Icons.info_outline_rounded, color: Mocha.yellow, size: 18),
          SizedBox(width: 8),
          Expanded(
            child: Text(
              '为限制报表大小，部分聚合条目已省略。',
              style: TextStyle(color: Mocha.muted, fontSize: 12),
            ),
          ),
        ],
      ),
    ),
  );
}

String _errorMessage(Object error) {
  final text = error.toString();
  return text.startsWith('Exception: ') ? text.substring(11) : text;
}

RemoteDashboardRange _rangeFrom(String value) =>
    RemoteDashboardRange.values
        .where((range) => range.value == value)
        .firstOrNull ??
    RemoteDashboardRange.day;

String _rangeLabel(RemoteDashboardRange range) => switch (range) {
  RemoteDashboardRange.hour => '1 小时',
  RemoteDashboardRange.day => '24 小时',
  RemoteDashboardRange.twoDays => '2 天',
  RemoteDashboardRange.threeDays => '3 天',
  RemoteDashboardRange.week => '7 天',
  RemoteDashboardRange.month => '30 天',
  RemoteDashboardRange.quarter => '90 天',
  RemoteDashboardRange.all => '全部时间',
};

String _attributionLabel(String kind) => switch (kind) {
  'main' => 'Main',
  'subagent' => '子 Agent',
  'advisor' => 'Advisor',
  'side-channel' => '侧信道',
  _ => kind,
};
