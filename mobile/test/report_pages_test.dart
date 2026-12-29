import 'dart:async';

import 'package:flutter_secure_storage/test/test_flutter_secure_storage_platform.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:flutter_secure_storage_platform_interface/flutter_secure_storage_platform_interface.dart';
import 'package:material_ui/material_ui.dart';
import 'package:omp_remote/remote/app_state.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/remote/remote_client.dart';
import 'package:omp_remote/ui/home_shell.dart';
import 'package:omp_remote/ui/models_dashboard.dart';
import 'package:omp_remote/ui/report_components.dart';
import 'package:omp_remote/ui/report_source_selector.dart';
import 'package:omp_remote/ui/report_trend_chart.dart';
import 'package:omp_remote/ui/theme.dart';
import 'package:omp_remote/ui/unified_usage_page.dart';

const _firstComputer = RemoteInstance(
  instanceId: 'omp-a',
  computerId: 'computer-a',
  computerLabel: '工作站 A',
  ownerId: 'owner-a',
  ownerName: '我',
  online: true,
  status: InstanceStatus(
    sessionId: 'unused',
    project: '',
    title: '',
    state: InstanceState.idle,
  ),
);

const _secondComputer = RemoteInstance(
  instanceId: 'omp-b',
  computerId: 'computer-b',
  computerLabel: '工作站 B',
  ownerId: 'owner-a',
  ownerName: '我',
  online: true,
  status: InstanceStatus(
    sessionId: 'unused',
    project: '',
    title: '',
    state: InstanceState.idle,
  ),
);

const _firstComputerSecondInstance = RemoteInstance(
  instanceId: 'omp-a2',
  computerId: 'computer-a',
  computerLabel: '工作站 A',
  ownerId: 'owner-a',
  ownerName: '我',
  online: true,
  status: InstanceStatus(
    sessionId: 'unused',
    project: '',
    title: '',
    state: InstanceState.idle,
  ),
);

const _secondComputerSecondInstance = RemoteInstance(
  instanceId: 'omp-b2',
  computerId: 'computer-b',
  computerLabel: '工作站 B',
  ownerId: 'owner-a',
  ownerName: '我',
  online: true,
  status: InstanceStatus(
    sessionId: 'unused',
    project: '',
    title: '',
    state: InstanceState.idle,
  ),
);

const _sameNamedComputer = RemoteInstance(
  instanceId: 'omp-c',
  computerId: 'computer-c',
  computerLabel: '工作站 A',
  ownerId: 'owner-a',
  ownerName: '我',
  online: true,
  status: InstanceStatus(
    sessionId: 'unused',
    project: '',
    title: '',
    state: InstanceState.idle,
  ),
);

const _otherOwner = RemoteInstance(
  instanceId: 'omp-other',
  computerId: 'computer-other',
  computerLabel: '他人的电脑',
  ownerId: 'owner-b',
  ownerName: '他人',
  online: true,
  status: InstanceStatus(
    sessionId: 'unused',
    project: '',
    title: '',
    state: InstanceState.idle,
  ),
);

const _sameLabelOtherOwner = RemoteInstance(
  instanceId: 'omp-other-same-name',
  computerId: 'computer-other-same-name',
  computerLabel: '工作站 A',
  ownerId: 'owner-b',
  ownerName: '他人',
  online: true,
  status: InstanceStatus(
    sessionId: 'unused',
    project: '',
    title: '',
    state: InstanceState.idle,
  ),
);

final _quotaReset = DateTime.now()
    .add(const Duration(hours: 3))
    .millisecondsSinceEpoch;

String _localDay(DateTime date) =>
    '${date.year.toString().padLeft(4, '0')}-'
    '${date.month.toString().padLeft(2, '0')}-'
    '${date.day.toString().padLeft(2, '0')}';

RemoteDashboardPeriod _periodFor(RemoteDashboardRange range) {
  final through = DateTime.utc(2026, 12, 24, 10).millisecondsSinceEpoch;
  final duration = switch (range) {
    RemoteDashboardRange.hour => const Duration(hours: 1),
    RemoteDashboardRange.day => const Duration(days: 1),
    RemoteDashboardRange.twoDays => const Duration(days: 2),
    RemoteDashboardRange.threeDays => const Duration(days: 3),
    RemoteDashboardRange.week => const Duration(days: 7),
    RemoteDashboardRange.month => const Duration(days: 30),
    RemoteDashboardRange.quarter => const Duration(days: 90),
    RemoteDashboardRange.all => null,
  };
  return RemoteDashboardPeriod(
    from: duration == null ? null : through - duration.inMilliseconds,
    through: through,
    currentDay: '2026-12-24',
  );
}

RemoteUsageReport _usageReport({
  List<RemoteUsageProvider>? providers,
  List<RemoteUsageDay>? daily,
  bool costAvailable = true,
  double totalCost = 24.12,
  int? snapshotAt,
  String? snapshotSource = 'history',
  int? checkedAt,
  int totalRequests = 2048,
  int totalTokens = 1234567,
}) => RemoteUsageReport(
  snapshotAt:
      snapshotAt ?? DateTime.utc(2026, 12, 24, 9, 30).millisecondsSinceEpoch,
  snapshotSource: snapshotSource,
  checkedAt: checkedAt,
  providers: providers ?? [_provider],
  truncated: false,
  activity: RemoteUsageActivity(
    from: '2025-12-25',
    through: '2026-12-24',
    costAvailable: costAvailable,
    totalRequests: totalRequests,
    totalTokens: totalTokens,
    totalCost: totalCost,
    daily:
        daily ??
        [
          const RemoteUsageDay(
            day: '2026-12-22',
            requests: 12,
            totalTokens: 1700,
            cost: .14,
          ),
          const RemoteUsageDay(
            day: '2026-12-23',
            requests: 21,
            totalTokens: 3200,
            cost: .31,
          ),
          const RemoteUsageDay(
            day: '2026-12-24',
            requests: 8,
            totalTokens: 900,
            cost: .08,
          ),
        ],
  ),
);

final _provider = RemoteUsageProvider(
  provider: 'openai-codex',
  name: 'OpenAI Codex',
  status: 'warning',
  accountCount: 2,
  unavailableCount: 0,
  unlimited: false,
  idle: false,
  windows: [
    RemoteQuotaWindow(
      label: '周额度',
      status: 'warning',
      fraction: .42,
      remainingFraction: .58,
      resetsAt: _quotaReset,
      amount: const RemoteQuotaAmount(
        unit: 'tokens',
        used: 42000,
        limit: 100000,
        remaining: 58000,
      ),
    ),
    RemoteQuotaWindow(
      label: '短时窗口',
      status: 'ok',
      fraction: .13,
      resetsAt: _quotaReset + 60 * 60 * 1000,
      amount: const RemoteQuotaAmount(unit: 'percent', used: 13, limit: 100),
    ),
    RemoteQuotaWindow(
      label: '已重置窗口',
      status: 'exhausted',
      fraction: .72,
      remainingFraction: .28,
      expired: true,
      resetsAt: DateTime.now()
          .subtract(const Duration(hours: 2))
          .millisecondsSinceEpoch,
    ),
  ],
  accounts: [
    RemoteUsageAccount(
      key: 'account-1',
      status: 'available',
      windows: [
        RemoteQuotaWindow(
          label: '周额度',
          status: 'warning',
          weeklyQuota: true,
          fraction: .42,
          remainingFraction: .58,
          resetsAt: _quotaReset,
          amount: const RemoteQuotaAmount(
            unit: 'tokens',
            used: 42000,
            limit: 100000,
            remaining: 58000,
          ),
          resetUsageByRange: const {
            RemoteResetUsageRange.month: RemoteResetUsage(
              consumed: 5.4,
              perDay: 0.18,
              utilization: 1.26,
              unusedAtResets: 0.12,
              cycles: 3,
              days: 30,
            ),
            RemoteResetUsageRange.week: RemoteResetUsage(
              consumed: 1.75,
              perDay: 0.25,
              utilization: 1.75,
              unusedAtResets: 0.2,
              cycles: 4,
              days: 7,
            ),
            RemoteResetUsageRange.all: RemoteResetUsage(
              consumed: 21.69,
              perDay: 0.18,
              utilization: 1.26,
              unusedAtResets: 1.42,
              cycles: 16,
              days: 120.5,
            ),
          },
        ),
        const RemoteQuotaWindow(label: '5 小时', status: 'ok', fraction: 0.13),
      ],
    ),
    RemoteUsageAccount(
      key: 'account-2',
      status: 'available',
      windows: [
        RemoteQuotaWindow(
          label: '周额度',
          status: 'ok',
          weeklyQuota: true,
          fraction: .18,
          resetsAt: _quotaReset,
          amount: const RemoteQuotaAmount(
            unit: 'tokens',
            used: 18000,
            limit: 100000,
            remaining: 82000,
          ),
          resetUsageByRange: const {
            RemoteResetUsageRange.all: RemoteResetUsage(
              consumed: 0.05,
              perDay: 0.2,
              utilization: 1.4,
              unusedAtResets: 0,
              cycles: 0,
              days: 0.25,
            ),
          },
        ),
      ],
    ),
  ],
  resetCredits: RemoteResetCredits(
    bankedCount: 2,
    redeemableCount: 1,
    soonestExpiryAt: _quotaReset,
  ),
);

RemoteDashboardBreakdown _breakdown({
  int requests = 130,
  int failed = 4,
  double cost = 1.24,
  int unpriced = 2,
}) => RemoteDashboardBreakdown(
  requests: requests,
  successfulRequests: requests - failed,
  failedRequests: failed,
  errorRate: requests == 0 ? 0 : failed / requests,
  inputTokens: 38000,
  outputTokens: 12000,
  cacheReadTokens: 9000,
  cacheWriteTokens: 1700,
  apiEquivalentCost: cost,
  unpricedRequests: unpriced,
);

RemoteDashboardModelTotals _modelTotals() => RemoteDashboardModelTotals(
  requests: 130,
  successfulRequests: 126,
  failedRequests: 4,
  errorRate: 4 / 130,
  inputTokens: 38000,
  outputTokens: 12000,
  cacheReadTokens: 9000,
  cacheWriteTokens: 1700,
  apiEquivalentCost: 1.24,
  unpricedRequests: 2,
  avgDurationMs: 2400,
  avgTtftMs: 390,
  avgTokensPerSecond: 31.2,
);

RemoteDashboardAttributionTotals _attributionTotals({
  int requests = 130,
  double cost = 1.24,
}) => RemoteDashboardAttributionTotals(
  requests: requests,
  inputTokens: 38000,
  outputTokens: 12000,
  cacheReadTokens: 9000,
  cacheWriteTokens: 1700,
  apiEquivalentCost: cost,
);

final _dashboardReport = RemoteDashboardReport(
  range: '24h',
  period: _periodFor(RemoteDashboardRange.day),
  summary: RemoteDashboardSummary(
    breakdown: _breakdown(),
    cacheRate: .28,
    cacheSavings: .32,
    costAvailable: true,
    activeTimeMs: 960000,
    avgDurationMs: 2400,
    avgTtftMs: 390,
    avgTokensPerSecond: 31.2,
    costBreakdown: const RemoteDashboardCostBreakdown(
      input: .52,
      output: .48,
      cacheRead: .08,
      cacheWrite: .16,
    ),
  ),
  truncated: false,
  series: [
    RemoteDashboardSeriesPoint(
      timestamp: DateTime.utc(2026, 12, 24, 8).millisecondsSinceEpoch,
      requests: 35,
      errors: 1,
      tokens: 14100,
      inputTokens: 9500,
      outputTokens: 2800,
      cacheReadTokens: 1600,
      cacheWriteTokens: 200,
      cost: .24,
      activeTimeMs: 210000,
    ),
    RemoteDashboardSeriesPoint(
      timestamp: DateTime.utc(2026, 12, 24, 9).millisecondsSinceEpoch,
      requests: 52,
      errors: 2,
      tokens: 24900,
      inputTokens: 16000,
      outputTokens: 5100,
      cacheReadTokens: 3200,
      cacheWriteTokens: 600,
      cost: .48,
      activeTimeMs: 330000,
    ),
    RemoteDashboardSeriesPoint(
      timestamp: DateTime.utc(2026, 12, 24, 10).millisecondsSinceEpoch,
      requests: 43,
      errors: 1,
      tokens: 25700,
      inputTokens: 12500,
      outputTokens: 4100,
      cacheReadTokens: 4200,
      cacheWriteTokens: 900,
      cost: .52,
      activeTimeMs: 420000,
    ),
  ],
  models: [
    RemoteDashboardModel(
      model: 'gpt-6-luna',
      provider: 'openai-codex',
      totals: _modelTotals(),
    ),
  ],
  providers: [
    RemoteDashboardProvider(provider: 'openai-codex', totals: _breakdown()),
  ],
  attribution: [
    RemoteDashboardAttribution(kind: 'main', totals: _attributionTotals()),
    RemoteDashboardAttribution(
      kind: 'subagent',
      name: 'research',
      totals: _attributionTotals(requests: 28, cost: .28),
    ),
  ],
  costSeries: [
    RemoteDashboardCostPoint(
      timestamp: DateTime.utc(2026, 12, 24, 8).millisecondsSinceEpoch,
      input: .52,
      output: .48,
      cacheRead: .08,
      cacheWrite: .16,
      unpricedRequests: 2,
      costAvailable: true,
    ),
  ],
);

RemoteDashboardSpotlight _spotlightScope(
  RemoteSpotlightAgentScope agent, {
  bool empty = false,
}) {
  final (
    sessions,
    results,
    shaped,
    savedTokens,
    recoveredTokens,
    cost,
    queries,
    promptTokens,
  ) = switch (agent) {
    RemoteSpotlightAgentScope.all => (2, 10, 7, 5000, 600, .05, 30, 4200),
    RemoteSpotlightAgentScope.main => (1, 6, 4, 3000, 400, .03, 18, 2500),
    RemoteSpotlightAgentScope.subagent => (1, 4, 3, 2000, 200, .02, 12, 1700),
  };
  return RemoteDashboardSpotlight(
    agent: agent,
    sessions: empty ? 0 : sessions,
    holdouts: 0,
    scoreFree: 0,
    results: empty ? 0 : results,
    shaped: empty ? 0 : shaped,
    savedTokens: empty ? 0 : savedTokens.toDouble(),
    recoveredTokens: empty ? 0 : recoveredTokens,
    netTokens: empty
        ? const RemoteSpotlightEstimate()
        : const RemoteSpotlightEstimate(value: 3400, lo: 2000, hi: 4200),
    netUsd: empty
        ? const RemoteSpotlightEstimate()
        : const RemoteSpotlightEstimate(value: .14, lo: .08, hi: .18),
    spotlightUsd: empty ? 0 : cost,
    scoringQueries: empty ? 0 : queries,
    scoringPromptTokens: empty ? null : promptTokens,
    shapeMs: empty ? 0 : 480,
    overhead: empty
        ? const RemoteSpotlightOverhead()
        : const RemoteSpotlightOverhead(
            shapeMsP50: 42,
            shapeMsP90: 90,
            spotlightMsP50: 510,
            spotlightMsP90: 900,
            failureRate: .1,
          ),
    activity: empty
        ? const []
        : [
            RemoteSpotlightActivity(
              timestamp: DateTime.utc(2026, 12, 24, 9).millisecondsSinceEpoch,
              results: results,
            ),
          ],
  );
}

RemoteDashboardReport _spotlightDashboardReport({bool empty = false}) =>
    RemoteDashboardReport(
      range: _dashboardReport.range,
      period: _dashboardReport.period,
      summary: _dashboardReport.summary,
      series: _dashboardReport.series,
      models: _dashboardReport.models,
      providers: _dashboardReport.providers,
      attribution: _dashboardReport.attribution,
      costSeries: _dashboardReport.costSeries,
      truncated: _dashboardReport.truncated,
      spotlight: [
        for (final agent in RemoteSpotlightAgentScope.values)
          _spotlightScope(agent, empty: empty),
      ],
    );

RemoteUsageProvider _providerOption(String provider, String name) =>
    RemoteUsageProvider(
      provider: provider,
      name: name,
      status: 'ok',
      accountCount: 0,
      windows: const [],
      accounts: const [],
    );

final _unpricedDashboardReport = RemoteDashboardReport(
  range: '24h',
  period: _periodFor(RemoteDashboardRange.day),
  summary: RemoteDashboardSummary(
    breakdown: _breakdown(requests: 40, failed: 1, cost: 0, unpriced: 40),
    cacheRate: 0,
    cacheSavings: 0,
    costAvailable: false,
    activeTimeMs: 120000,
    avgDurationMs: null,
    avgTtftMs: null,
    avgTokensPerSecond: null,
    costBreakdown: const RemoteDashboardCostBreakdown(
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    ),
  ),
  series: const [],
  models: const [],
  providers: const [],
  attribution: const [],
  costSeries: const [],
  truncated: false,
);

RemoteDashboardReport _metricLayoutDashboardReport() {
  final summary = _dashboardReport.summary;
  return RemoteDashboardReport(
    range: '24h',
    period: _periodFor(RemoteDashboardRange.day),
    summary: RemoteDashboardSummary(
      breakdown: RemoteDashboardBreakdown(
        requests: 130,
        successfulRequests: 126,
        failedRequests: 4,
        errorRate: 0,
        inputTokens: 38000,
        outputTokens: 12000,
        cacheReadTokens: 9000,
        cacheWriteTokens: 1700,
        apiEquivalentCost: 552.77,
        unpricedRequests: 0,
      ),
      cacheRate: summary.cacheRate,
      cacheSavings: summary.cacheSavings,
      costAvailable: true,
      activeTimeMs: 248148000,
      avgDurationMs: summary.avgDurationMs,
      avgTtftMs: summary.avgTtftMs,
      avgTokensPerSecond: summary.avgTokensPerSecond,
      costBreakdown: summary.costBreakdown,
    ),
    series: const [],
    models: const [],
    providers: const [],
    attribution: const [],
    costSeries: const [],
    truncated: false,
  );
}

class _ReportClient extends Fake implements RemoteClient {
  _ReportClient({
    RemoteUsageReport? usage,
    RemoteDashboardReport? dashboard,
    this.supportsThroughput = false,
    this.throughputSequence = const [],
    this.quotaResetOptions = const [],
    this.quotaResetResult = const RemoteQuotaResetResult(
      ok: true,
      code: 'reset',
    ),
  }) : usage = usage ?? _usageReport(),
       dashboard = dashboard ?? _dashboardReport;

  final RemoteUsageReport usage;
  final RemoteDashboardReport dashboard;
  final bool supportsThroughput;
  final List<RemoteTokenThroughput> throughputSequence;
  final RemoteTokenThroughput throughput = const RemoteTokenThroughput(
    sampledAt: 1798560000000,
    windowSeconds: 10,
    inputTokensPerSecond: 12450,
    outputTokensPerSecond: 87,
  );
  final List<RemoteQuotaResetOption> quotaResetOptions;
  final RemoteQuotaResetResult quotaResetResult;
  final usageRequests = <(String, String)>[];
  final usageRefreshes = <bool>[];
  final dashboardRequests = <(String, String, RemoteDashboardRange)>[];
  final throughputRequests = <(String, String)>[];
  final quotaResetOptionRequests = <(String, String)>[];
  final quotaResetRequests = <(String, String, String)>[];
  Object? usageError;
  Object? dashboardError;
  Object? throughputError;
  Completer<RemoteTokenThroughput>? pendingThroughput;
  int throughputInFlight = 0;
  int maxThroughputInFlight = 0;
  int _throughputSequenceIndex = 0;
  Completer<RemoteUsageReport>? pendingUsage;
  final pendingDashboards =
      <RemoteDashboardRange, Completer<RemoteDashboardReport>>{};
  Completer<List<RemoteQuotaResetOption>>? pendingQuotaResetOptions;
  Completer<RemoteQuotaResetResult>? pendingQuotaResetResult;

  @override
  bool get isOpen => true;

  @override
  Future<RemoteUsageReport> fetchUsage(
    String computerId,
    String instanceId, {
    bool refresh = false,
  }) async {
    usageRequests.add((computerId, instanceId));
    usageRefreshes.add(refresh);
    if (usageError case final error?) throw error;
    return pendingUsage?.future ?? usage;
  }

  @override
  Future<RemoteDashboardReport> fetchDashboard(
    String computerId,
    String instanceId, {
    RemoteDashboardRange range = RemoteDashboardRange.day,
  }) async {
    dashboardRequests.add((computerId, instanceId, range));
    if (dashboardError case final error?) throw error;
    final pending = pendingDashboards[range];
    if (pending != null) return pending.future;
    return RemoteDashboardReport(
      range: range.value,
      period: _periodFor(range),
      summary: dashboard.summary,
      series: dashboard.series,
      models: dashboard.models,
      providers: dashboard.providers,
      attribution: dashboard.attribution,
      costSeries: dashboard.costSeries,
      truncated: dashboard.truncated,
      spotlight: dashboard.spotlight,
      supportsThroughput: supportsThroughput,
    );
  }

  @override
  Future<RemoteTokenThroughput> fetchTokenThroughput(
    String computerId,
    String instanceId,
  ) async {
    throughputRequests.add((computerId, instanceId));
    throughputInFlight++;
    if (throughputInFlight > maxThroughputInFlight) {
      maxThroughputInFlight = throughputInFlight;
    }
    try {
      if (throughputError case final error?) throw error;
      final pending = pendingThroughput;
      if (pending != null) return await pending.future;
      if (throughputSequence.isEmpty) return throughput;
      final index = _throughputSequenceIndex++;
      return throughputSequence[index.clamp(0, throughputSequence.length - 1)];
    } finally {
      throughputInFlight--;
    }
  }

  @override
  Future<List<RemoteQuotaResetOption>> listQuotaResetOptions(
    String computerId,
    String instanceId,
  ) async {
    quotaResetOptionRequests.add((computerId, instanceId));
    return pendingQuotaResetOptions?.future ?? quotaResetOptions;
  }

  @override
  Future<RemoteQuotaResetResult> redeemQuotaReset(
    String computerId,
    String instanceId,
    String selectionId,
  ) async {
    quotaResetRequests.add((computerId, instanceId, selectionId));
    return pendingQuotaResetResult?.future ?? quotaResetResult;
  }
}

class _ReportApp extends RemoteAppState {
  _ReportApp(this.reportClient, List<RemoteInstance> instances)
    : _instances = instances {
    identityId = 'owner-a';
    authenticated = true;
  }

  final _ReportClient reportClient;
  final List<RemoteInstance> _instances;
  int refreshCount = 0;

  void replaceInstances(List<RemoteInstance> instances) {
    _instances
      ..clear()
      ..addAll(instances);
  }

  @override
  RemoteClient get client => reportClient;

  @override
  List<RemoteInstance> get instances => List.unmodifiable(_instances);

  @override
  Future<void> refreshInstances() async {
    refreshCount++;
  }
}

Future<void> _ensureBodyControlVisible(
  WidgetTester tester,
  Finder control,
) async {
  await tester.ensureVisible(control);
  final scroll = find.byType(CustomScrollView).first;
  final viewportHeight =
      tester.view.physicalSize.height / tester.view.devicePixelRatio;
  for (var attempt = 0; attempt < 16; attempt++) {
    final rect = tester.getRect(control);
    if (rect.top >= 64 && rect.bottom <= viewportHeight - 16) break;
    final offset = rect.top < 64 ? 600.0 : -600.0;
    await tester.drag(scroll, Offset(0, offset));
    await tester.pumpAndSettle();
  }
}

Future<void> _selectUsageTab(
  WidgetTester tester,
  String label, {
  bool waitForSettled = true,
}) async {
  final tab = find.text(label).first;
  await _ensureBodyControlVisible(tester, tab);
  await tester.tap(tab);
  if (waitForSettled) {
    await tester.pumpAndSettle();
  } else {
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
  }
}

void main() {
  late FlutterSecureStoragePlatform originalStorage;
  setUp(() {
    originalStorage = FlutterSecureStoragePlatform.instance;
    FlutterSecureStoragePlatform.instance = TestFlutterSecureStoragePlatform(
      {},
    );
  });
  tearDown(() {
    FlutterSecureStoragePlatform.instance = originalStorage;
  });

  test('token counts use decimal K/M/B units with boundary promotion', () {
    expect(reportTokens(0), '0');
    expect(reportTokens(999), '999');
    expect(reportTokens(1000), '1K');
    expect(reportTokens(1200), '1.2K');
    expect(reportTokens(1234), '1.23K');
    expect(reportTokens(1234567), '1.23M');
    expect(reportTokens(999999), '1M');
    expect(reportTokens(999999999), '1B');
    expect(reportTokens(2568800000), '2.57B');
  });

  test(
    'total model request duration uses hours; average duration stays seconds',
    () {
      expect(reportTotalDuration(248148000), '68.93 小时');
      expect(reportDuration(2400), '2.4 秒');
    },
  );

  test('report sources select one stable online instance per computer', () {
    const offlineComputer = RemoteInstance(
      instanceId: 'omp-offline',
      computerId: 'computer-offline',
      computerLabel: '离线工作站',
      ownerId: 'owner-b',
      ownerName: '他人',
      online: false,
      status: InstanceStatus(
        sessionId: 'unused',
        project: '',
        title: '',
        state: InstanceState.idle,
      ),
    );
    final sources = reportSourceComputers(
      [
        _otherOwner,
        offlineComputer,
        _firstComputerSecondInstance,
        _firstComputer,
        _sameNamedComputer,
        _sameLabelOtherOwner,
      ],
      'owner-a',
      preferredComputerId: 'computer-a',
      preferredInstanceId: 'omp-a2',
    );

    expect(sources.map((source) => source.computerId).toList(), [
      'computer-a',
      'computer-c',
      'computer-other',
      'computer-other-same-name',
    ]);
    expect(sources.first.instanceId, 'omp-a2');
  });

  testWidgets('top-level navigation merges statistics into usage tabs', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(360, 780);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final app = _ReportApp(_ReportClient(), [_firstComputer, _secondComputer]);
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: HomeShell(app: app),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.byType(NavigationBar), findsOneWidget);
    expect(find.text('实例'), findsWidgets);
    expect(find.text('用量'), findsOneWidget);
    expect(find.text('统计'), findsNothing);
    expect(find.text('通知'), findsNothing);
    expect(find.text('设置'), findsOneWidget);
    expect(find.byType(NavigationDestination), findsNWidgets(3));

    await tester.tap(find.text('用量'));
    await tester.pumpAndSettle();
    expect(find.byType(ModelsDashboard), findsOneWidget);
    expect(find.text('模型'), findsWidgets);
    expect(app.reportClient.dashboardRequests, hasLength(1));
    expect(app.reportClient.throughputRequests, isEmpty);
    expect(
      app.reportClient.dashboardRequests.single.$3,
      RemoteDashboardRange.day,
    );
    expect(app.reportClient.usageRequests, isEmpty);

    await tester.ensureVisible(find.text('30d'));
    await tester.tap(find.text('30d'));
    await tester.pumpAndSettle();
    expect(app.reportClient.dashboardRequests, hasLength(2));
    expect(
      app.reportClient.dashboardRequests.last.$3,
      RemoteDashboardRange.month,
    );

    await _selectUsageTab(tester, '额度');
    expect(find.text('过去一年活动'), findsNothing);
    expect(find.text('1.23M tokens'), findsNothing);
    expect(find.text('30d'), findsNothing);
    expect(app.reportClient.usageRequests, hasLength(1));

    await _selectUsageTab(tester, '总览');
    expect(find.text('请求活动'), findsOneWidget);
    expect(find.textContaining('25.7K tokens'), findsOneWidget);
    expect(find.text('过去一年活动'), findsOneWidget);
    expect(find.text('1.23M tokens'), findsOneWidget);
    expect(app.reportClient.dashboardRequests, hasLength(2));
    expect(app.reportClient.usageRequests, hasLength(1));

    final sourceDropdown = find.byType(DropdownButtonFormField<String>);
    await _ensureBodyControlVisible(tester, sourceDropdown);
    await tester.tap(sourceDropdown);
    await tester.pumpAndSettle();
    await tester.tap(find.text('工作站 B').last);
    await tester.pumpAndSettle();
    expect(app.reportClient.dashboardRequests, hasLength(3));
    expect(app.reportClient.dashboardRequests.last.$1, 'computer-b');
    expect(
      app.reportClient.dashboardRequests.last.$3,
      RemoteDashboardRange.month,
    );
    expect(app.reportClient.usageRequests, hasLength(2));
    expect(app.reportClient.usageRequests.last, ('computer-b', 'omp-b'));

    await _selectUsageTab(tester, '额度');
    expect(app.reportClient.usageRequests.last, ('computer-b', 'omp-b'));
    expect(app.reportClient.usageRequests, hasLength(2));
  });

  testWidgets('throughput gauges poll only while the models page is observed', (
    tester,
  ) async {
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    tester.view.physicalSize = const Size(360, 780);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _ReportClient(supportsThroughput: true);
    final app = _ReportApp(client, [_firstComputer]);
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(body: UnifiedUsagePage(app: app, active: true)),
      ),
    );
    await tester.pump();
    await tester.pump();
    await tester.pump();

    expect(client.dashboardRequests, hasLength(1));
    expect(client.throughputRequests, [('computer-a', 'omp-a')]);
    expect(find.text('实时吞吐'), findsOneWidget);
    expect(find.text('输入'), findsOneWidget);
    expect(find.text('输出'), findsOneWidget);
    expect(find.textContaining('12.5K tok/s'), findsOneWidget);
    expect(find.textContaining('87.0 tok/s'), findsOneWidget);
    expect(find.text('10 秒滚动窗口'), findsOneWidget);
    expect(find.textContaining('估算'), findsNothing);
    expect(tester.takeException(), isNull);

    tester.view.physicalSize = const Size(320, 720);
    await tester.pump();
    expect(tester.takeException(), isNull);
    tester.view.physicalSize = const Size(360, 780);

    await _selectUsageTab(tester, '额度');
    final afterTabSwitch = client.throughputRequests.length;
    await tester.pump(const Duration(seconds: 3));
    expect(client.throughputRequests, hasLength(afterTabSwitch));

    await _selectUsageTab(tester, '模型');
    expect(client.throughputRequests, hasLength(afterTabSwitch + 1));
    final navigator = Navigator.of(
      tester.element(find.byType(UnifiedUsagePage)),
    );
    unawaited(
      navigator.push<void>(
        MaterialPageRoute<void>(
          builder: (_) => const Scaffold(body: Center(child: Text('覆盖页'))),
        ),
      ),
    );
    await tester.pumpAndSettle();
    final whileCovered = client.throughputRequests.length;
    await tester.pump(const Duration(seconds: 3));
    expect(client.throughputRequests, hasLength(whileCovered));
    navigator.pop();
    await tester.pumpAndSettle();
    expect(client.throughputRequests, hasLength(whileCovered + 1));

    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    await tester.pump();
    final whilePaused = client.throughputRequests.length;
    await tester.pump(const Duration(seconds: 3));
    expect(client.throughputRequests, hasLength(whilePaused));
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pump();
    expect(client.throughputRequests, hasLength(whilePaused + 1));
    expect(tester.takeException(), isNull);
  });

  testWidgets('throughput gauges retain peak scale above the current needle', (
    tester,
  ) async {
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    tester.view.physicalSize = const Size(360, 780);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final client = _ReportClient(
      supportsThroughput: true,
      throughputSequence: const [
        RemoteTokenThroughput(
          sampledAt: 1798560000000,
          windowSeconds: 10,
          inputTokensPerSecond: 60000,
          outputTokensPerSecond: 900,
        ),
        RemoteTokenThroughput(
          sampledAt: 1798560001000,
          windowSeconds: 10,
          inputTokensPerSecond: 20000,
          outputTokensPerSecond: 300,
        ),
      ],
    );
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(
          body: UnifiedUsagePage(
            app: _ReportApp(client, [_firstComputer]),
            active: true,
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump();
    expect(find.textContaining('60.0K tok/s'), findsOneWidget);
    await tester.pump(const Duration(seconds: 1));
    await tester.pump();
    expect(client.throughputRequests, hasLength(2));
    expect(find.textContaining('20.0K tok/s'), findsOneWidget);
    expect(find.textContaining('300 tok/s'), findsOneWidget);
    expect(find.text('近期峰值'), findsOneWidget);
    expect(find.text('100K'), findsOneWidget);
    expect(find.text('2K'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('legacy relay invalid_payload stops unsupported polling', (
    tester,
  ) async {
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    tester.view.physicalSize = const Size(360, 780);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _ReportClient(supportsThroughput: true)
      ..throughputError = const RemoteProtocolException(
        'invalid_payload',
        '旧 Relay 不认识吞吐报表。',
      );
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(
          body: UnifiedUsagePage(
            app: _ReportApp(client, [_firstComputer]),
            active: true,
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump();
    expect(client.throughputRequests, hasLength(1));
    expect(find.text('实时读数暂不可用'), findsOneWidget);
    await tester.pump(const Duration(seconds: 8));
    expect(client.throughputRequests, hasLength(1));
    expect(tester.takeException(), isNull);
  });

  testWidgets('top-level navigation suspends the live models gauges', (
    tester,
  ) async {
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    tester.view.physicalSize = const Size(360, 780);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _ReportClient(supportsThroughput: true);
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: HomeShell(app: _ReportApp(client, [_firstComputer])),
      ),
    );
    await tester.pumpAndSettle();
    expect(client.throughputRequests, isEmpty);

    await tester.tap(find.text('用量').last);
    await tester.pumpAndSettle();
    expect(client.throughputRequests, hasLength(1));
    await tester.tap(find.text('设置').last);
    await tester.pumpAndSettle();
    final afterLeavingUsage = client.throughputRequests.length;
    await tester.pump(const Duration(seconds: 3));
    expect(client.throughputRequests, hasLength(afterLeavingUsage));

    await tester.tap(find.text('用量').last);
    await tester.pumpAndSettle();
    expect(client.throughputRequests, hasLength(afterLeavingUsage + 1));
    expect(tester.takeException(), isNull);
  });

  testWidgets('throughput waits for an initially resumed app lifecycle', (
    tester,
  ) async {
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    final client = _ReportClient(supportsThroughput: true);
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(
          body: UnifiedUsagePage(
            app: _ReportApp(client, [_firstComputer]),
            active: true,
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump();
    expect(client.throughputRequests, isEmpty);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pump();
    await tester.pump();
    expect(client.throughputRequests, hasLength(1));
    expect(tester.takeException(), isNull);
  });

  testWidgets('throughput polling never overlaps a pending response', (
    tester,
  ) async {
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    tester.view.physicalSize = const Size(360, 780);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _ReportClient(supportsThroughput: true)
      ..pendingThroughput = Completer<RemoteTokenThroughput>();
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(
          body: UnifiedUsagePage(
            app: _ReportApp(client, [_firstComputer]),
            active: true,
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump();
    expect(client.throughputRequests, hasLength(1));
    await tester.pump(const Duration(seconds: 4));
    expect(client.throughputRequests, hasLength(1));
    expect(client.maxThroughputInFlight, 1);

    await _selectUsageTab(tester, '额度');
    await _selectUsageTab(tester, '模型');
    expect(client.throughputRequests, hasLength(1));
    client.pendingThroughput!.complete(client.throughput);
    await tester.pump();
    await tester.pump();
    expect(client.throughputRequests, hasLength(2));
    expect(client.maxThroughputInFlight, 1);
    expect(tester.takeException(), isNull);
  });

  testWidgets('range changes ignore a late response from the prior range', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(360, 780);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _ReportClient();
    final oldDay = Completer<RemoteDashboardReport>();
    client.pendingDashboards[RemoteDashboardRange.day] = oldDay;
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(
          body: UnifiedUsagePage(
            app: _ReportApp(client, [_firstComputer]),
            active: true,
          ),
        ),
      ),
    );
    await tester.pump();
    expect(client.dashboardRequests, [
      ('computer-a', 'omp-a', RemoteDashboardRange.day),
    ]);

    final month = find.text('30d');
    await tester.ensureVisible(month);
    await tester.tap(month);
    await tester.pumpAndSettle();
    expect(client.dashboardRequests.last.$3, RemoteDashboardRange.month);

    oldDay.complete(_dashboardReport);
    await tester.pumpAndSettle();
    await _selectUsageTab(tester, '总览');
    expect(find.textContaining('30 天 · 截至'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'usage provider checklist defaults to Codex, remembers none and restores all',
    (tester) async {
      tester.view.physicalSize = const Size(320, 720);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final client = _ReportClient(
        usage: _usageReport(
          providers: [_provider, _providerOption('anthropic', 'Anthropic')],
        ),
      );
      final app = _ReportApp(client, [_firstComputer]);

      Future<void> showUsage(String key) async {
        await tester.pumpWidget(
          MaterialApp(
            theme: buildRemoteTheme(),
            home: Scaffold(
              body: UnifiedUsagePage(
                key: ValueKey(key),
                app: app,
                active: true,
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();
        await _selectUsageTab(tester, '额度');
      }

      await showUsage('providers-first-use');
      expect(find.text('OpenAI Codex'), findsOneWidget);
      expect(find.text('Anthropic'), findsNothing);
      expect(find.text('过去一年活动'), findsNothing);

      await tester.tap(find.byTooltip('选择显示的提供商'));
      await tester.pumpAndSettle();
      expect(find.text('全不选'), findsOneWidget);
      await tester.tap(find.text('全不选'));
      await tester.pump();
      await tester.tap(find.text('完成'));
      await tester.pumpAndSettle();
      expect(find.text('未选择提供商配额。使用右侧筛选按钮重新选择。'), findsOneWidget);
      expect(find.text('OpenAI Codex'), findsNothing);
      expect(find.text('过去一年活动'), findsNothing);
      expect(tester.takeException(), isNull);

      await showUsage('providers-restored-none');
      expect(find.text('未选择提供商配额。使用右侧筛选按钮重新选择。'), findsOneWidget);
      await tester.tap(find.byTooltip('选择显示的提供商'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('全选'));
      await tester.pump();
      await tester.tap(find.text('完成'));
      await tester.pumpAndSettle();

      expect(find.text('OpenAI Codex'), findsOneWidget);
      expect(find.text('Anthropic'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('usage first use selects every provider when Codex is absent', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(320, 720);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final app = _ReportApp(
      _ReportClient(
        usage: _usageReport(
          providers: [
            _providerOption('anthropic', 'Anthropic'),
            _providerOption('google', 'Google Gemini'),
          ],
        ),
      ),
      [_firstComputer],
    );
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(body: UnifiedUsagePage(app: app, active: true)),
      ),
    );
    await tester.pumpAndSettle();
    await _selectUsageTab(tester, '额度');

    expect(find.text('Anthropic'), findsOneWidget);
    expect(find.text('Google Gemini'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'usage keeps selected provider IDs while temporarily unavailable',
    (tester) async {
      tester.view.physicalSize = const Size(320, 720);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final appWithProviders = _ReportApp(
        _ReportClient(
          usage: _usageReport(
            providers: [_provider, _providerOption('anthropic', 'Anthropic')],
          ),
        ),
        [_firstComputer],
      );

      Future<void> showUsage(String key, _ReportApp app) async {
        await tester.pumpWidget(
          MaterialApp(
            theme: buildRemoteTheme(),
            home: Scaffold(
              body: UnifiedUsagePage(
                key: ValueKey(key),
                app: app,
                active: true,
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();
        await _selectUsageTab(tester, '额度');
      }

      await showUsage('provider-selection-edit', appWithProviders);
      await tester.tap(find.byTooltip('选择显示的提供商'));
      await tester.pumpAndSettle();
      final codexOption = find.descendant(
        of: find.byType(AlertDialog),
        matching: find.text('OpenAI Codex'),
      );
      await tester.tap(codexOption);
      await tester.tap(
        find.descendant(
          of: find.byType(AlertDialog),
          matching: find.text('Anthropic'),
        ),
      );
      await tester.tap(find.text('完成'));
      await tester.pumpAndSettle();
      expect(find.text('Anthropic'), findsOneWidget);
      expect(find.text('OpenAI Codex'), findsNothing);

      await tester.tap(find.byTooltip('刷新用量'));
      await tester.pumpAndSettle();
      expect(find.text('Anthropic'), findsOneWidget);
      expect(find.text('OpenAI Codex'), findsNothing);

      final appWithoutAnthropic = _ReportApp(
        _ReportClient(usage: _usageReport(providers: [_provider])),
        [_firstComputer],
      );
      await showUsage('provider-selection-unavailable', appWithoutAnthropic);
      expect(find.text('未选择提供商配额。使用右侧筛选按钮重新选择。'), findsOneWidget);

      await showUsage('provider-selection-returned', appWithProviders);
      expect(find.text('Anthropic'), findsOneWidget);
      expect(find.text('OpenAI Codex'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'provider checklist keeps draft through app rebuild and applies only on Done',
    (tester) async {
      tester.view.physicalSize = const Size(360, 800);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final app = _ReportApp(
        _ReportClient(
          usage: _usageReport(
            providers: [
              _provider,
              _providerOption('opencode-go', 'OpenCode Go'),
              _providerOption(
                'minimax-token-plan-international',
                'MiniMax Token Plan (International)',
              ),
            ],
          ),
        ),
        [_firstComputer],
      );
      void Function() recreateUsagePage = app.notifyListeners;

      await tester.pumpWidget(
        AnimatedBuilder(
          animation: app,
          builder: (context, _) => MaterialApp(
            theme: buildRemoteTheme(),
            home: Scaffold(body: UnifiedUsagePage(app: app, active: true)),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await _selectUsageTab(tester, '额度');

      final openCodeRow = find.widgetWithText(CheckboxListTile, 'OpenCode Go');
      final miniMaxRow = find.widgetWithText(
        CheckboxListTile,
        'MiniMax Token Plan (International)',
      );
      bool isChecked(Finder row) => tester.widget<CheckboxListTile>(row).value!;

      await tester.tap(find.byTooltip('选择显示的提供商'));
      await tester.pumpAndSettle();
      await tester.tap(
        find.descendant(of: openCodeRow, matching: find.byType(Checkbox)),
      );
      await tester.pump();
      expect(isChecked(openCodeRow), isTrue);
      await tester.tap(find.text('MiniMax Token Plan (International)'));
      await tester.pump();
      expect(isChecked(miniMaxRow), isTrue);

      app.notifyListeners();
      await tester.pumpAndSettle();
      expect(isChecked(openCodeRow), isTrue);
      expect(isChecked(miniMaxRow), isTrue);

      await tester.tap(find.text('取消'));
      await tester.pumpAndSettle();
      expect(find.text('OpenCode Go'), findsNothing);
      expect(find.text('MiniMax Token Plan (International)'), findsNothing);

      await tester.tap(find.byTooltip('选择显示的提供商'));
      await tester.pumpAndSettle();
      expect(isChecked(openCodeRow), isFalse);
      expect(isChecked(miniMaxRow), isFalse);
      await tester.tap(
        find.descendant(of: openCodeRow, matching: find.byType(Checkbox)),
      );
      await tester.tap(find.text('MiniMax Token Plan (International)'));
      await tester.pumpAndSettle();
      app.notifyListeners();
      await tester.pumpAndSettle();
      expect(isChecked(openCodeRow), isTrue);
      expect(isChecked(miniMaxRow), isTrue);

      await tester.tap(find.text('完成'));
      await tester.pumpAndSettle();
      expect(find.text('OpenCode Go'), findsOneWidget);
      expect(find.text('MiniMax Token Plan (International)'), findsOneWidget);

      recreateUsagePage();
      await tester.pumpAndSettle();
      expect(find.text('OpenCode Go'), findsOneWidget);
      expect(find.text('MiniMax Token Plan (International)'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'usage shows provider quota resets and estimates without account details',
    (tester) async {
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final client = _ReportClient();
      final app = _ReportApp(client, [_firstComputer]);
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: Scaffold(
            body: UnifiedUsagePage(
              key: const ValueKey('quota-details'),
              app: app,
              active: true,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await _selectUsageTab(tester, '额度');

      expect(find.text('OpenAI Codex'), findsOneWidget);
      expect(find.textContaining('重置倒计时 '), findsNWidgets(2));
      expect(find.textContaining('最早到期倒计时 '), findsOneWidget);
      expect(find.textContaining(reportDateTime(_quotaReset)), findsNothing);
      expect(find.textContaining('历史额度快照'), findsOneWidget);
      expect(find.textContaining('已用 42% · 剩余 58%'), findsWidgets);
      expect(find.textContaining('已过重置时间'), findsNWidgets(2));
      expect(find.textContaining('快照额度可能已变化'), findsOneWidget);
      expect(find.textContaining('已累积 2 · 可兑换 1'), findsOneWidget);
      expect(find.text('各账户额度 · 2'), findsNothing);
      expect(find.text('账户 1 · 可用'), findsNothing);
      expect(find.text('账户 2 · 可用'), findsNothing);
      expect(find.byType(ExpansionTile), findsNothing);
      expect(find.byType(Divider), findsNothing);
      expect(find.byType(LinearProgressIndicator), findsNWidgets(2));
      expect(find.text('API 等价成本，不代表账单金额'), findsNothing);
      expect(find.text('账户 1'), findsNothing);
      expect(find.text('短时窗口'), findsOneWidget);
      expect(find.text('5 小时'), findsNothing);
      expect(find.text('过去一年活动'), findsNothing);

      expect(
        find.text(
          '周额度 · 近 30 天 · 3 期估算：日均消耗 18% 周额度/天 · 利用率 126% · 刷新时累计未用 12%',
        ),
        findsOneWidget,
      );
      expect(find.text('7天'), findsOneWidget);
      expect(find.text('1个月'), findsOneWidget);
      expect(find.text('3个月'), findsOneWidget);
      expect(find.text('1年'), findsOneWidget);
      expect(find.text('全部'), findsOneWidget);

      await tester.ensureVisible(find.text('7天'));
      await tester.tap(find.text('7天'));
      await tester.pumpAndSettle();
      expect(
        find.text(
          '周额度 · 近 7 天 · 4 期估算：日均消耗 25% 周额度/天 · 利用率 175% · 刷新时累计未用 20%',
        ),
        findsOneWidget,
      );
      expect(
        find.text('近 30 天 · 3 期估算：日均消耗 18% 周额度/天 · 利用率 126% · 刷新时累计未用 12%'),
        findsNothing,
      );
      expect(find.text('各账户额度 · 2'), findsNothing);

      await tester.ensureVisible(find.text('全部'));
      await tester.tap(find.text('全部'));
      await tester.pumpAndSettle();
      expect(
        find.text(
          '周额度 · 全部 · 120.75 天 · 16 期估算：日均消耗 18% 周额度/天 · 利用率 126% · 刷新时累计未用 142%',
        ),
        findsOneWidget,
      );
      expect(find.text('各账户额度 · 2'), findsNothing);

      await _selectUsageTab(tester, '总览');
      expect(find.text('过去一年活动'), findsOneWidget);
      expect(find.text('过去一年请求'), findsOneWidget);
      expect(find.text('1.23M tokens'), findsOneWidget);
      expect(client.usageRequests, hasLength(1));
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'usage quota countdown ticks and transitions to expired locally',
    (tester) async {
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final resetAt = DateTime.now()
          .add(const Duration(seconds: 2))
          .millisecondsSinceEpoch;
      final provider = RemoteUsageProvider(
        provider: 'openai-codex',
        name: 'OpenAI Codex',
        status: 'warning',
        accountCount: 1,
        windows: [
          RemoteQuotaWindow(label: '短窗口', status: 'warning', resetsAt: resetAt),
        ],
        accounts: const [],
      );
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: Scaffold(
            body: UnifiedUsagePage(
              app: _ReportApp(
                _ReportClient(usage: _usageReport(providers: [provider])),
                [_firstComputer],
              ),
              active: true,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await _selectUsageTab(tester, '额度');
      expect(find.textContaining('重置倒计时 '), findsOneWidget);
      await tester.pump(const Duration(seconds: 3));
      expect(find.textContaining('已过重置时间'), findsNWidgets(2));
      expect(find.textContaining('快照额度可能已变化'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('owners need redeemable credits to see the quota reset button', (
    tester,
  ) async {
    for (final credits in const [
      null,
      RemoteResetCredits(bankedCount: 1, redeemableCount: 0),
      RemoteResetCredits(bankedCount: 2, redeemableCount: 1),
    ]) {
      final provider = RemoteUsageProvider(
        provider: 'openai-codex',
        name: 'OpenAI Codex',
        status: 'ok',
        accountCount: 1,
        windows: const [RemoteQuotaWindow(label: '周额度', status: 'ok')],
        accounts: const [],
        resetCredits: credits,
      );
      final client = _ReportClient(usage: _usageReport(providers: [provider]));
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: Scaffold(
            body: UnifiedUsagePage(
              key: ValueKey(credits),
              app: _ReportApp(client, [_firstComputer]),
              active: true,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await _selectUsageTab(tester, '额度');
      expect(find.text('周额度'), findsOneWidget);
      expect(
        find.text('重置额度'),
        (credits?.redeemableCount ?? 0) > 0 ? findsOneWidget : findsNothing,
      );
    }
  });

  testWidgets('only the owner can manually reset an on-device provider quota', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(360, 780);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    const option = RemoteQuotaResetOption(
      selectionId: 'opaque-selection',
      provider: 'openai-codex',
      providerLabel: 'OpenAI Codex',
      label: 'active account',
      availableCount: 2,
      redeemableCount: 1,
      active: true,
    );
    final client = _ReportClient(quotaResetOptions: const [option]);
    final app = _ReportApp(client, [_firstComputer]);
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(body: UnifiedUsagePage(app: app, active: true)),
      ),
    );
    await tester.pumpAndSettle();
    await _selectUsageTab(tester, '额度');

    final resetButton = find.text('重置额度');
    await tester.ensureVisible(resetButton);
    await tester.pumpAndSettle();
    await tester.tap(resetButton);
    await tester.pumpAndSettle();
    expect(find.text('重置额度 · OpenAI Codex'), findsOneWidget);
    expect(find.text('active account · 当前账户'), findsOneWidget);
    expect(client.quotaResetOptionRequests, [('computer-a', 'omp-a')]);

    await tester.tap(find.text('选择'));
    await tester.pumpAndSettle();
    expect(find.text('确认重置配额？'), findsOneWidget);
    expect(find.textContaining('将在「工作站 A」上的 active account'), findsOneWidget);
    expect(find.textContaining('使用 1 个 OpenAI Codex 已保存重置额度'), findsOneWidget);
    await tester.tap(find.text('确认重置'));
    await tester.pumpAndSettle();

    expect(client.quotaResetRequests, [
      ('computer-a', 'omp-a', 'opaque-selection'),
    ]);
    expect(client.usageRequests, hasLength(2));
    expect(client.usageRefreshes.last, isTrue);

    final otherClient = _ReportClient(quotaResetOptions: const [option]);
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(
          body: UnifiedUsagePage(
            app: _ReportApp(otherClient, [_otherOwner]),
            active: true,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    await _selectUsageTab(tester, '额度');
    expect(find.text('OpenAI Codex'), findsOneWidget);
    expect(find.text('重置额度'), findsNothing);
    expect(otherClient.quotaResetOptionRequests, isEmpty);
    expect(otherClient.quotaResetRequests, isEmpty);
  });

  testWidgets(
    'reset options keep counting down and disable an expired selection',
    (tester) async {
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final client = _ReportClient(
        quotaResetOptions: [
          RemoteQuotaResetOption(
            selectionId: 'expiring-selection',
            provider: 'openai-codex',
            providerLabel: 'OpenAI Codex',
            label: 'active account',
            availableCount: 1,
            redeemableCount: 1,
            active: true,
            expiresAt: DateTime.now()
                .add(const Duration(seconds: 3))
                .millisecondsSinceEpoch,
          ),
        ],
      );
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: Scaffold(
            body: UnifiedUsagePage(
              app: _ReportApp(client, [_firstComputer]),
              active: true,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await _selectUsageTab(tester, '额度');
      final resetButton = find.text('重置额度');
      await tester.ensureVisible(resetButton);
      await tester.pumpAndSettle();
      await tester.tap(resetButton);
      await tester.pumpAndSettle();

      final expiryLabel = find.textContaining('最早到期 ');
      final initialLabel = tester.widget<Text>(expiryLabel).data;
      await tester.pump(const Duration(seconds: 1));
      expect(tester.widget<Text>(expiryLabel).data, isNot(initialLabel));

      await tester.pump(const Duration(seconds: 4));
      final expiredButton = find.widgetWithText(TextButton, '已过期');
      expect(expiredButton, findsOneWidget);
      expect(tester.widget<TextButton>(expiredButton).onPressed, isNull);
      expect(client.quotaResetRequests, isEmpty);
    },
  );

  testWidgets('switching source while reset options load cancels old source', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(360, 780);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    const option = RemoteQuotaResetOption(
      selectionId: 'opaque-selection',
      provider: 'openai-codex',
      providerLabel: 'OpenAI Codex',
      label: 'active account',
      availableCount: 1,
      redeemableCount: 1,
      active: true,
    );
    final client = _ReportClient();
    final pendingOptions = Completer<List<RemoteQuotaResetOption>>();
    client.pendingQuotaResetOptions = pendingOptions;
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(
          body: UnifiedUsagePage(
            app: _ReportApp(client, [_firstComputer, _secondComputer]),
            active: true,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    await _selectUsageTab(tester, '额度');

    final resetButton = find.text('重置额度');
    await tester.ensureVisible(resetButton);
    await tester.pumpAndSettle();
    await tester.tap(resetButton);
    await tester.pump();
    expect(client.quotaResetOptionRequests, [('computer-a', 'omp-a')]);

    final sourceDropdown = find.byType(DropdownButtonFormField<String>);
    await _ensureBodyControlVisible(tester, sourceDropdown);
    await tester.tap(sourceDropdown);
    await tester.pumpAndSettle();
    await tester.tap(find.text('工作站 B'));
    await tester.pumpAndSettle();
    expect(client.usageRequests.last, ('computer-b', 'omp-b'));

    pendingOptions.complete(const [option]);
    await tester.pumpAndSettle();
    expect(find.text('确认重置配额？'), findsNothing);
    expect(find.text('重置额度 · OpenAI Codex'), findsNothing);
    expect(client.quotaResetRequests, isEmpty);
    expect(client.usageRequests.last, ('computer-b', 'omp-b'));
    expect(client.usageRefreshes.any((refresh) => refresh), isFalse);
    expect(find.textContaining('已切换，已取消这次重置操作'), findsOneWidget);
  });

  testWidgets(
    'switching source during redemption never refreshes the old source',
    (tester) async {
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      const option = RemoteQuotaResetOption(
        selectionId: 'opaque-selection',
        provider: 'openai-codex',
        providerLabel: 'OpenAI Codex',
        label: 'active account',
        availableCount: 1,
        redeemableCount: 1,
        active: true,
      );
      final client = _ReportClient(quotaResetOptions: const [option]);
      final pendingResult = Completer<RemoteQuotaResetResult>();
      client.pendingQuotaResetResult = pendingResult;
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: Scaffold(
            body: UnifiedUsagePage(
              app: _ReportApp(client, [_firstComputer, _secondComputer]),
              active: true,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await _selectUsageTab(tester, '额度');

      final resetButton = find.text('重置额度');
      await tester.ensureVisible(resetButton);
      await tester.pumpAndSettle();
      await tester.tap(resetButton);
      await tester.pumpAndSettle();
      await tester.tap(find.text('选择'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('确认重置'));
      await tester.pumpAndSettle();
      expect(client.quotaResetRequests, [
        ('computer-a', 'omp-a', 'opaque-selection'),
      ]);

      final sourceDropdown = find.byType(DropdownButtonFormField<String>);
      await _ensureBodyControlVisible(tester, sourceDropdown);
      await tester.tap(sourceDropdown);
      await tester.pumpAndSettle();
      await tester.tap(find.text('工作站 B'));
      await tester.pumpAndSettle();
      expect(client.usageRequests.last, ('computer-b', 'omp-b'));

      pendingResult.complete(
        const RemoteQuotaResetResult(ok: true, code: 'reset'),
      );
      await tester.pumpAndSettle();
      expect(client.usageRequests.last, ('computer-b', 'omp-b'));
      expect(
        client.usageRequests.where((request) => request.$1 == 'computer-a'),
        [('computer-a', 'omp-a')],
      );
      expect(client.usageRefreshes.any((refresh) => refresh), isFalse);
      expect(find.textContaining('「工作站 A」：'), findsOneWidget);
    },
  );

  testWidgets('an unconfirmed quota reset is not automatically retried', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(360, 780);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    const option = RemoteQuotaResetOption(
      selectionId: 'opaque-selection',
      provider: 'openai-codex',
      providerLabel: 'OpenAI Codex',
      label: 'active account',
      availableCount: 1,
      redeemableCount: 1,
      active: true,
    );
    final client = _ReportClient(
      quotaResetOptions: const [option],
      quotaResetResult: const RemoteQuotaResetResult(
        ok: false,
        code: 'request_unconfirmed',
      ),
    );
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(
          body: UnifiedUsagePage(
            app: _ReportApp(client, [_firstComputer]),
            active: true,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    await _selectUsageTab(tester, '额度');
    final resetButton = find.text('重置额度');
    await tester.ensureVisible(resetButton);
    await tester.pumpAndSettle();
    await tester.tap(resetButton);
    await tester.pumpAndSettle();
    await tester.tap(find.text('选择'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('确认重置'));
    await tester.pumpAndSettle();

    expect(client.quotaResetRequests, [
      ('computer-a', 'omp-a', 'opaque-selection'),
    ]);
    expect(client.usageRequests, hasLength(1));
    expect(find.textContaining('不会自动重试'), findsOneWidget);
  });

  testWidgets(
    'usage switches to another identity’s online computer without exposing IDs',
    (tester) async {
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final client = _ReportClient();
      final app = _ReportApp(client, [
        _otherOwner,
        _firstComputer,
        _secondComputer,
      ]);
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: Scaffold(body: UnifiedUsagePage(app: app, active: true)),
        ),
      );
      await tester.pumpAndSettle();
      await _selectUsageTab(tester, '额度');
      expect(client.usageRequests.single, ('computer-a', 'omp-a'));

      final sourceDropdown = find.byType(DropdownButtonFormField<String>);
      await _ensureBodyControlVisible(tester, sourceDropdown);
      await tester.tap(sourceDropdown);
      await tester.pumpAndSettle();
      expect(find.text('他人的电脑 · 其他用户'), findsOneWidget);
      expect(find.textContaining('computer-other'), findsNothing);
      await tester.tap(find.text('他人的电脑 · 其他用户'));
      await tester.pumpAndSettle();
      expect(client.usageRequests.last, ('computer-other', 'omp-other'));

      await _ensureBodyControlVisible(tester, sourceDropdown);
      await tester.tap(sourceDropdown);
      await tester.pumpAndSettle();
      await tester.tap(find.text('工作站 B'));
      await tester.pumpAndSettle();
      expect(client.usageRequests.last, ('computer-b', 'omp-b'));
      expect(client.usageRequests, hasLength(3));
    },
  );

  testWidgets(
    'usage shows one source per online computer and follows instance churn',
    (tester) async {
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final client = _ReportClient();
      final app = _ReportApp(client, [
        _otherOwner,
        _sameLabelOtherOwner,
        _firstComputer,
        _firstComputerSecondInstance,
        _sameNamedComputer,
      ]);
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: Scaffold(body: UnifiedUsagePage(app: app, active: true)),
        ),
      );
      await tester.pumpAndSettle();
      await _selectUsageTab(tester, '额度');
      expect(client.usageRequests, [('computer-a', 'omp-a')]);

      final sourceDropdown = find.byType(DropdownButtonFormField<String>);
      await _ensureBodyControlVisible(tester, sourceDropdown);
      await tester.tap(sourceDropdown);
      await tester.pumpAndSettle();
      expect(find.text('工作站 A'), findsWidgets);
      expect(find.text('工作站 A · 2'), findsOneWidget);
      expect(find.text('工作站 A · 其他用户'), findsOneWidget);
      expect(find.textContaining('computer-'), findsNothing);
      await tester.tap(find.text('工作站 A · 2'));
      await tester.pumpAndSettle();
      expect(client.usageRequests.last, ('computer-c', 'omp-c'));

      await _ensureBodyControlVisible(tester, sourceDropdown);
      await tester.tap(sourceDropdown);
      await tester.pumpAndSettle();
      await tester.tap(find.text('工作站 A'));
      await tester.pumpAndSettle();
      expect(client.usageRequests.last, ('computer-a', 'omp-a'));

      app.replaceInstances([
        _firstComputerSecondInstance,
        _sameNamedComputer,
        _secondComputer,
      ]);
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: Scaffold(body: UnifiedUsagePage(app: app, active: true)),
        ),
      );
      await tester.pumpAndSettle();
      expect(client.usageRequests, [
        ('computer-a', 'omp-a'),
        ('computer-c', 'omp-c'),
        ('computer-a', 'omp-a'),
        ('computer-a', 'omp-a2'),
      ]);

      await _ensureBodyControlVisible(tester, sourceDropdown);
      await tester.tap(sourceDropdown);
      await tester.pumpAndSettle();
      await tester.tap(find.text('工作站 B'));
      await tester.pumpAndSettle();
      expect(client.usageRequests.last, ('computer-b', 'omp-b'));

      app.replaceInstances([
        _firstComputerSecondInstance,
        _secondComputerSecondInstance,
        _sameNamedComputer,
      ]);
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: Scaffold(body: UnifiedUsagePage(app: app, active: true)),
        ),
      );
      await tester.pumpAndSettle();
      expect(client.usageRequests.last, ('computer-b', 'omp-b2'));
    },
  );

  testWidgets(
    'usage handles offline, loading, errors, refresh and empty activity',
    (tester) async {
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      const offline = RemoteInstance(
        instanceId: 'offline',
        computerId: 'offline-computer',
        computerLabel: '离线工作站',
        ownerId: 'owner-a',
        ownerName: '我',
        online: false,
        status: InstanceStatus(
          sessionId: 'unused',
          project: '',
          title: '',
          state: InstanceState.idle,
        ),
      );
      final offlineClient = _ReportClient();
      final offlineApp = _ReportApp(offlineClient, [offline]);
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: Scaffold(
            body: UnifiedUsagePage(
              key: const ValueKey('offline-usage'),
              app: offlineApp,
              active: true,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await _selectUsageTab(tester, '额度');
      expect(find.text('没有在线电脑'), findsOneWidget);
      expect(offlineClient.usageRequests, isEmpty);

      final noPriceApp = _ReportApp(
        _ReportClient(
          usage: _usageReport(
            costAvailable: false,
            totalCost: 0,
            daily: [
              const RemoteUsageDay(
                day: '2026-12-24',
                requests: 12,
                totalTokens: 2400,
                cost: 0,
              ),
            ],
          ),
        ),
        [_firstComputer],
      );
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: Scaffold(
            body: UnifiedUsagePage(
              key: const ValueKey('unpriced-usage'),
              app: noPriceApp,
              active: true,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await _selectUsageTab(tester, '额度');
      expect(find.text('暂无已定价成本，按请求数显示活动'), findsNothing);
      expect(find.text('过去一年 tokens'), findsNothing);
      expect(find.text('\$0.00'), findsNothing);
      await _selectUsageTab(tester, '总览');
      expect(find.text('暂无已定价成本，按请求数显示活动'), findsOneWidget);
      expect(find.text('过去一年 tokens'), findsOneWidget);

      final pending = Completer<RemoteUsageReport>();
      final loadingClient = _ReportClient()..pendingUsage = pending;
      final loadingApp = _ReportApp(loadingClient, [_firstComputer]);
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: Scaffold(
            body: UnifiedUsagePage(
              key: const ValueKey('loading-usage'),
              app: loadingApp,
              active: true,
            ),
          ),
        ),
      );
      await tester.pump();
      await tester.pump();
      await _selectUsageTab(tester, '额度', waitForSettled: false);
      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      pending.complete(
        _usageReport(
          providers: const [],
          daily: const [],
          snapshotAt: 0,
          snapshotSource: null,
          totalRequests: 0,
          totalTokens: 0,
          totalCost: 0,
          costAvailable: false,
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('所选电脑尚无本地活动记录。'), findsNothing);
      expect(find.text('此电脑没有可显示的配额快照。'), findsOneWidget);
      expect(find.text('本机尚无已保存额度快照'), findsOneWidget);
      await _selectUsageTab(tester, '总览');
      expect(find.text('所选电脑尚无本地活动记录。'), findsOneWidget);

      final errorClient = _ReportClient(
        usage: _usageReport(
          checkedAt: DateTime(2026, 12, 24, 10).millisecondsSinceEpoch,
        ),
      )..usageError = StateError('report_unavailable');
      final errorApp = _ReportApp(errorClient, [_firstComputer]);
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: Scaffold(
            body: UnifiedUsagePage(
              key: const ValueKey('error-usage'),
              app: errorApp,
              active: true,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await _selectUsageTab(tester, '额度');
      expect(find.text('报表暂时不可用'), findsOneWidget);
      await _selectUsageTab(tester, '总览');
      expect(find.text('请求活动'), findsOneWidget);
      expect(find.text('报表暂时不可用'), findsOneWidget);
      await _selectUsageTab(tester, '额度');
      errorClient.usageError = null;
      await tester.tap(find.text('重试'));
      await tester.pumpAndSettle();
      expect(find.text('过去一年活动'), findsNothing);
      expect(find.textContaining('最近检查'), findsOneWidget);
      await _selectUsageTab(tester, '总览');
      expect(find.text('过去一年活动'), findsOneWidget);

      await tester.tap(find.byTooltip('刷新用量'));
      await tester.pumpAndSettle();
      expect(errorApp.refreshCount, 1);
      expect(errorClient.usageRequests, hasLength(3));
      expect(errorClient.usageRefreshes, [false, true, true]);
    },
  );

  testWidgets('usage recent-30-days window ends today, including idle days', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1080, 2400);
    tester.view.devicePixelRatio = 3;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final staleActivityDay = DateTime.parse('2026-12-24')
        .subtract(const Duration(days: 45));
    final app = _ReportApp(
      _ReportClient(
        usage: _usageReport(
          daily: [
            RemoteUsageDay(
              day: _localDay(staleActivityDay),
              requests: 17,
              totalTokens: 4200,
              cost: .21,
            ),
          ],
          totalRequests: 17,
          totalTokens: 4200,
          totalCost: .21,
        ),
      ),
      [_firstComputer],
    );
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(
          body: SafeArea(child: UnifiedUsagePage(app: app, active: true)),
        ),
      ),
    );
    await tester.pumpAndSettle();
    await _selectUsageTab(tester, '总览');

    expect(find.textContaining('最近 30 天 0 次请求'), findsOneWidget);
  });

  testWidgets(
    'statistics metric cards align within each row at phone widths and text scales',
    (tester) async {
      const metricRows = [
        ('请求', '130', 'Tokens', '60.7K'),
        ('错误率', '0%', 'API 等价成本', '\$552.77'),
        ('Cache 命中率', '28%', '模型请求耗时', '68.93 小时'),
        ('首字时间 TTFT', '390 ms', '生成速度', '31.2 tok/s'),
      ];
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      for (final width in [320.0, 360.0, 412.0]) {
        tester.view.physicalSize = Size(width, 780);
        for (final textScale in [1.0, 1.3]) {
          final app = _ReportApp(
            _ReportClient(dashboard: _metricLayoutDashboardReport()),
            [_firstComputer],
          );
          await tester.pumpWidget(
            MaterialApp(
              theme: buildRemoteTheme(),
              home: Builder(
                builder: (context) => MediaQuery(
                  data: MediaQuery.of(context)
                      .copyWith(textScaler: TextScaler.linear(textScale)),
                  child: Scaffold(
                    body: UnifiedUsagePage(app: app, active: true),
                  ),
                ),
              ),
            ),
          );
          await tester.pumpAndSettle();
          await _selectUsageTab(tester, '总览');

          expect(find.text('4 次失败请求'), findsOneWidget);
          expect(find.text('平均请求 2.4 秒'), findsOneWidget);
          for (final (leftLabel, leftValue, rightLabel, rightValue)
              in metricRows) {
            final leftCard = find
                .ancestor(
                  of: find.text(leftLabel).first,
                  matching: find.byType(Card),
                )
                .first;
            final rightCard = find
                .ancestor(
                  of: find.text(rightLabel).first,
                  matching: find.byType(Card),
                )
                .first;
            final leftTitle = find.descendant(
              of: leftCard,
              matching: find.text(leftLabel),
            );
            final rightTitle = find.descendant(
              of: rightCard,
              matching: find.text(rightLabel),
            );
            final leftNumber = find.descendant(
              of: leftCard,
              matching: find.text(leftValue),
            );
            final rightNumber = find.descendant(
              of: rightCard,
              matching: find.text(rightValue),
            );
            final leftCardRect = tester.getRect(leftCard);
            final rightCardRect = tester.getRect(rightCard);

            expect(leftCardRect.top, closeTo(rightCardRect.top, .01));
            expect(leftCardRect.bottom, closeTo(rightCardRect.bottom, .01));
            expect(rightCardRect.left, greaterThan(leftCardRect.right));
            expect(rightCardRect.right, lessThanOrEqualTo(width));
            expect(
              tester.getRect(leftTitle).top,
              closeTo(tester.getRect(rightTitle).top, .01),
            );
            expect(
              tester.getRect(leftNumber).top,
              closeTo(tester.getRect(rightNumber).top, .01),
            );
          }

          final costCard = find
              .ancestor(of: find.text('\$552.77'), matching: find.byType(Card))
              .first;
          expect(
            find.descendant(of: costCard, matching: find.byType(Text)),
            findsNWidgets(2),
          );
          expect(tester.takeException(), isNull);
        }
      }
    },
  );

  testWidgets(
    'statistics filters ranges, draws charts and expands safe aggregates',
    (tester) async {
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final client = _ReportClient();
      final app = _ReportApp(client, [_firstComputer]);
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: Scaffold(body: UnifiedUsagePage(app: app, active: true)),
        ),
      );
      await tester.pumpAndSettle();
      await _selectUsageTab(tester, '总览');

      expect(find.text('API 等价成本'), findsWidgets);
      expect(find.textContaining('不是账单'), findsNothing);
      expect(find.textContaining('不是实际账单'), findsNothing);
      expect(find.textContaining('成本约节省 32%'), findsOneWidget);
      expect(reportCacheSavings(-.42), '成本约增加 42%');
      expect(find.byType(ReportTrendChart), findsNWidgets(3));
      expect(find.text('当前电脑未返回 Spotlight 统计，可能是旧版或数据暂不可用。'), findsOneWidget);
      expect(find.text('gpt-6-luna'), findsOneWidget);
      expect(find.textContaining('未定价'), findsWidgets);
      expect(client.dashboardRequests.single.$3, RemoteDashboardRange.day);

      final month = find.text('30d');
      await tester.ensureVisible(month);
      await tester.tap(month);
      await tester.pumpAndSettle();
      expect(client.dashboardRequests.last.$3, RemoteDashboardRange.month);
      expect(find.textContaining('截至 2026-12-24 · 源电脑本地日期'), findsOneWidget);

      final model = find.text('gpt-6-luna');
      for (var attempt = 0; attempt < 6; attempt++) {
        final center = tester.getCenter(model);
        if (center.dy >= 0 && center.dy < tester.view.physicalSize.height) {
          break;
        }
        await tester.drag(find.byType(CustomScrollView), const Offset(0, -500));
        await tester.pumpAndSettle();
      }
      await tester.tap(model);
      await tester.pumpAndSettle();
      expect(find.textContaining('平均耗时'), findsOneWidget);
      expect(find.textContaining('输入 tokens  38K'), findsOneWidget);
      expect(find.textContaining('输出 tokens  12K'), findsOneWidget);
      expect(find.textContaining('缓存读取  9K'), findsOneWidget);
      expect(find.textContaining('缓存写入  1.7K'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'Spotlight shows observed savings, scoring cost, latency and local filters',
    (tester) async {
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final client = _ReportClient(dashboard: _spotlightDashboardReport());
      final app = _ReportApp(client, [_firstComputer]);
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: Scaffold(body: UnifiedUsagePage(app: app, active: true)),
        ),
      );
      await tester.pumpAndSettle();
      await _selectUsageTab(tester, '总览');

      expect(find.text('节省的 Token'), findsOneWidget);
      expect(find.text('+5K'), findsOneWidget);
      expect(find.text('未扣除后续回读'), findsOneWidget);
      expect(find.text('未设对照组，只展示实际裁剪量和回读量。'), findsOneWidget);
      expect(find.text('评分成本'), findsOneWidget);
      expect(find.text('\$0.05'), findsOneWidget);
      expect(find.text('评分调用 P50'), findsOneWidget);
      expect(find.text('510 ms'), findsOneWidget);
      expect(find.text('评估结果活动'), findsOneWidget);
      expect(find.text('评估结果 10'), findsOneWidget);
      expect(find.textContaining('30 次评分查询'), findsOneWidget);
      expect(find.text('净节省 tokens'), findsNothing);
      expect(find.text('样本不足'), findsNothing);

      final subagent = find.widgetWithText(ChoiceChip, '子 Agent');
      for (var attempt = 0; attempt < 8; attempt++) {
        final rect = tester.getRect(subagent);
        if (rect.top >= 0 && rect.bottom <= tester.view.physicalSize.height) {
          break;
        }
        await tester.drag(find.byType(CustomScrollView), const Offset(0, -500));
        await tester.pumpAndSettle();
      }
      await tester.tap(subagent);
      await tester.pumpAndSettle();
      expect(client.dashboardRequests, hasLength(1));
      expect(find.text('+2K'), findsOneWidget);
      expect(find.textContaining('12 次评分查询'), findsOneWidget);
      await _selectUsageTab(tester, '额度');
      await _selectUsageTab(tester, '总览');
      expect(find.text('+2K'), findsOneWidget);
      expect(client.dashboardRequests, hasLength(1));
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('Spotlight preserves the empty activity state', (tester) async {
    tester.view.physicalSize = const Size(360, 780);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final app = _ReportApp(
      _ReportClient(dashboard: _spotlightDashboardReport(empty: true)),
      [_firstComputer],
    );
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(body: UnifiedUsagePage(app: app, active: true)),
      ),
    );
    await tester.pumpAndSettle();
    await _selectUsageTab(tester, '总览');

    expect(find.text('此时间范围暂无 Spotlight 活动。'), findsOneWidget);
    expect(find.text('节省的 Token'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'statistics keeps a computer selected when its live instance is replaced',
    (tester) async {
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final client = _ReportClient();
      final app = _ReportApp(client, [
        _firstComputer,
        _firstComputerSecondInstance,
        _sameNamedComputer,
      ]);
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: Scaffold(body: UnifiedUsagePage(app: app, active: true)),
        ),
      );
      await tester.pumpAndSettle();
      expect(client.dashboardRequests.map((request) => request.$1).toList(), [
        'computer-a',
      ]);
      expect(client.dashboardRequests.single.$2, 'omp-a');

      app.replaceInstances([_firstComputerSecondInstance, _sameNamedComputer]);
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: Scaffold(body: UnifiedUsagePage(app: app, active: true)),
        ),
      );
      await tester.pumpAndSettle();
      expect(client.dashboardRequests.map((request) => request.$1).toList(), [
        'computer-a',
        'computer-a',
      ]);
      expect(client.dashboardRequests.last.$2, 'omp-a2');
    },
  );

  testWidgets(
    'statistics can fetch another identity’s online computer without control',
    (tester) async {
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final client = _ReportClient();
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: Scaffold(
            body: UnifiedUsagePage(
              app: _ReportApp(client, [_firstComputer, _otherOwner]),
              active: true,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(client.dashboardRequests.single.$1, 'computer-a');

      final sourceDropdown = find.byType(DropdownButtonFormField<String>);
      await _ensureBodyControlVisible(tester, sourceDropdown);
      await tester.tap(sourceDropdown);
      await tester.pumpAndSettle();
      await tester.tap(find.text('他人的电脑 · 其他用户'));
      await tester.pumpAndSettle();

      expect(client.dashboardRequests.last.$1, 'computer-other');
      expect(client.dashboardRequests.last.$2, 'omp-other');
      expect(find.textContaining('computer-other'), findsNothing);
    },
  );

  testWidgets('statistics has empty/offline and error states', (tester) async {
    tester.view.physicalSize = const Size(360, 780);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    const offline = RemoteInstance(
      instanceId: 'offline',
      computerId: 'offline-computer',
      computerLabel: '离线工作站',
      ownerId: 'owner-a',
      ownerName: '我',
      online: false,
      status: InstanceStatus(
        sessionId: 'unused',
        project: '',
        title: '',
        state: InstanceState.idle,
      ),
    );
    final offlineClient = _ReportClient();
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(
          body: UnifiedUsagePage(
            app: _ReportApp(offlineClient, [offline]),
            active: true,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('没有在线电脑'), findsOneWidget);
    expect(offlineClient.dashboardRequests, isEmpty);

    final errorClient = _ReportClient()
      ..dashboardError = StateError('instance_offline');
    final errorApp = _ReportApp(errorClient, [_firstComputer]);
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(body: UnifiedUsagePage(app: errorApp, active: true)),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('报表暂时不可用'), findsOneWidget);
    expect(errorClient.dashboardRequests, hasLength(1));

    errorApp.notifyListeners();
    await tester.pumpAndSettle();
    expect(errorClient.dashboardRequests, hasLength(1));

    errorClient.dashboardError = null;
    await tester.tap(find.text('重试'));
    await tester.pumpAndSettle();
    expect(errorClient.dashboardRequests, hasLength(2));
  });

  testWidgets(
    'overview keeps annual activity when the dashboard report fails',
    (tester) async {
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final client = _ReportClient()
        ..dashboardError = StateError('dashboard_unavailable');
      await tester.pumpWidget(
        MaterialApp(
          theme: buildRemoteTheme(),
          home: Scaffold(
            body: UnifiedUsagePage(
              app: _ReportApp(client, [_firstComputer]),
              active: true,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(client.dashboardRequests, hasLength(1));
      expect(client.usageRequests, isEmpty);

      await _selectUsageTab(tester, '总览');

      expect(client.dashboardRequests, hasLength(1));
      expect(client.usageRequests, [('computer-a', 'omp-a')]);
      expect(find.text('报表暂时不可用'), findsOneWidget);
      expect(find.text('过去一年活动'), findsOneWidget);
      expect(find.text('1.23M tokens'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('overview keeps annual activity when dashboard refresh fails', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(360, 780);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _ReportClient();
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(
          body: UnifiedUsagePage(
            app: _ReportApp(client, [_firstComputer]),
            active: true,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    await _selectUsageTab(tester, '总览');
    expect(find.text('请求活动'), findsOneWidget);
    expect(find.text('过去一年活动'), findsOneWidget);
    expect(client.usageRequests, [('computer-a', 'omp-a')]);

    client.dashboardError = StateError('dashboard_unavailable');
    await tester.tap(find.byTooltip('刷新用量'));
    await tester.pumpAndSettle();

    expect(client.dashboardRequests, hasLength(2));
    expect(client.usageRequests, hasLength(2));
    expect(find.text('报表暂时不可用'), findsOneWidget);
    expect(find.text('过去一年活动'), findsOneWidget);
    expect(find.text('1.23M tokens'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('statistics does not treat unpriced requests as zero-cost', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(360, 780);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _ReportClient(dashboard: _unpricedDashboardReport);
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(
          body: UnifiedUsagePage(
            app: _ReportApp(client, [_firstComputer]),
            active: true,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    await _selectUsageTab(tester, '总览');

    expect(find.text('无定价'), findsOneWidget);
    expect(find.text('此范围内暂无已定价成本。'), findsOneWidget);
    expect(find.textContaining('40 次调用没有公开价格'), findsOneWidget);
    expect(find.text('\$0.00'), findsNothing);
  });

  testWidgets(
    'portrait report pages fit common Android densities and cutouts',
    (tester) async {
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
        tester.view.padding = const FakeViewPadding();
        tester.view.viewPadding = const FakeViewPadding();
      });
      final app = _ReportApp(_ReportClient(), [_firstComputer]);
      const cutout = FakeViewPadding(top: 120, bottom: 90);
      final devices = [
        (physical: const Size(1080, 2400), logical: const Size(360, 800)),
        (physical: const Size(1260, 2800), logical: const Size(420, 2800 / 3)),
      ];

      for (final device in devices) {
        tester.view.physicalSize = device.physical;
        tester.view.devicePixelRatio = 3;
        tester.view.padding = cutout;
        tester.view.viewPadding = cutout;
        expect(
          tester.view.physicalSize.width / tester.view.devicePixelRatio,
          device.logical.width,
        );
        expect(
          tester.view.physicalSize.height / tester.view.devicePixelRatio,
          device.logical.height,
        );

        await tester.pumpWidget(
          MaterialApp(
            theme: buildRemoteTheme(),
            home: Scaffold(
              body: SafeArea(child: UnifiedUsagePage(app: app, active: true)),
            ),
          ),
        );
        await tester.pumpAndSettle();
        expect(find.text('报表来源电脑'), findsOneWidget);
        expect(tester.takeException(), isNull);

        await _selectUsageTab(tester, '额度');
        expect(find.text('过去一年活动'), findsNothing);
        expect(tester.takeException(), isNull);

        await _selectUsageTab(tester, '总览');
        expect(find.text('过去一年活动'), findsOneWidget);
        expect(find.text('请求活动'), findsOneWidget);
        expect(find.text('报表来源电脑'), findsOneWidget);
        expect(tester.takeException(), isNull);
      }
    },
  );

  testWidgets('time-series chart uses timestamp spacing for idle gaps', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1080, 2400);
    tester.view.devicePixelRatio = 3;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final start = DateTime(2026, 1, 1);
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(
          body: Center(
            child: SizedBox(
              width: 320,
              child: ReportTrendChart(
                points: [
                  ReportTrendPoint(at: start, value: 1),
                  ReportTrendPoint(
                    at: start.add(const Duration(hours: 1)),
                    value: 2,
                  ),
                  ReportTrendPoint(
                    at: start.add(const Duration(hours: 10)),
                    value: 10,
                  ),
                ],
                currentDay: '2026-01-01',
                formatValue: (value) => reportCount(value),
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.textContaining('01/01 10:00'), findsOneWidget);
    expect(find.text('00:00'), findsOneWidget);
    expect(find.text('10:00'), findsOneWidget);
    final chart = find.byType(GestureDetector);
    final rect = tester.getRect(chart);
    await tester.tapAt(Offset(rect.left + rect.width * .2, rect.center.dy));
    await tester.pumpAndSettle();
    expect(find.textContaining('01/01 01:00'), findsOneWidget);

    await tester.tapAt(Offset(rect.left + rect.width * .58, rect.center.dy));
    await tester.pumpAndSettle();
    expect(find.textContaining('01/01 10:00'), findsOneWidget);
  });

  testWidgets('daily chart keeps source-date labels without invented hours', (
    tester,
  ) async {
    final start = DateTime(2026, 1, 1);
    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(
          body: Center(
            child: SizedBox(
              width: 320,
              child: ReportTrendChart(
                points: [
                  ReportTrendPoint(at: start, value: 1),
                  ReportTrendPoint(
                    at: start.add(const Duration(days: 1)),
                    value: 2,
                  ),
                ],
                currentDay: '2026-01-02',
                formatValue: reportCount,
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.textContaining('2026-01-02'), findsOneWidget);
    expect(find.text('01/01'), findsOneWidget);
    expect(find.text('01/02'), findsOneWidget);
    expect(find.textContaining('00:00'), findsNothing);
  });
}
