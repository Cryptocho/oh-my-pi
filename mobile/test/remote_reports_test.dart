import 'package:flutter_test/flutter_test.dart';
import 'package:omp_remote/remote/reports.dart';

void main() {
  test('usage DTO decodes weekly reset analytics per account window', () {
    final report = RemoteUsageReport.fromJson({
      'providers': [
        {
          'provider': 'provider-a',
          'name': 'Provider A',
          'status': 'ok',
          'accountCount': 2,
          'windows': [
            {
              'label': '周额度',
              'status': 'ok',
              'weeklyQuota': true,
              'resetUsageByRange': {
                '30d': {
                  'consumed': 5.4,
                  'perDay': 0.18,
                  'utilization': 1.26,
                  'unusedAtResets': 0.12,
                  'cycles': 3,
                  'days': 30,
                },
                'all': {
                  'consumed': 21.69,
                  'perDay': 0.18,
                  'utilization': 1.26,
                  'unusedAtResets': 1.42,
                  'cycles': 16,
                  'days': 120.5,
                },
              },
            },
          ],
          'accounts': [
            {
              'key': 'account-a',
              'status': 'available',
              'windows': [
                {
                  'label': '周额度',
                  'status': 'ok',
                  'weeklyQuota': true,
                  'resetUsageByRange': {
                    '7d': {
                      'consumed': 1.75,
                      'perDay': 0.25,
                      'utilization': 1.75,
                      'unusedAtResets': 0.2,
                      'cycles': 4,
                      'days': 7,
                    },
                    '30d': {
                      'consumed': 5.4,
                      'perDay': 0.18,
                      'utilization': 1.26,
                      'unusedAtResets': 0.12,
                      'cycles': 3,
                      'days': 30,
                    },
                    'all': {
                      'consumed': 0.05,
                      'perDay': 0.2,
                      'utilization': 1.4,
                      'unusedAtResets': 0,
                      'cycles': 0,
                      'days': 0.25,
                    },
                  },
                },
                {'label': '5 小时', 'status': 'ok'},
              ],
            },
            {
              'key': 'account-b',
              'status': 'available',
              'windows': [
                {
                  'label': '周额度',
                  'status': 'ok',
                  'weeklyQuota': true,
                  'resetUsageByRange': {
                    '365d': {
                      'consumed': 73,
                      'perDay': 0.2,
                      'utilization': 1.4,
                      'unusedAtResets': 0.5,
                      'cycles': 36,
                      'days': 365,
                    },
                  },
                },
              ],
            },
          ],
        },
      ],
    });

    final provider = report.providers.single;
    expect(provider.windows.single.weeklyQuota, isTrue);
    expect(
      provider
          .windows
          .single
          .resetUsageByRange[RemoteResetUsageRange.month]
          ?.utilization,
      1.26,
    );
    expect(
      provider
          .windows
          .single
          .resetUsageByRange[RemoteResetUsageRange.all]
          ?.days,
      120.5,
    );
    expect(
      provider
          .windows
          .single
          .resetUsageByRange[RemoteResetUsageRange.all]
          ?.unusedAtResets,
      1.42,
    );
    expect(provider.accounts[0].windows[0].weeklyQuota, isTrue);
    expect(provider.accounts[0].windows[1].weeklyQuota, isFalse);
    expect(
      provider
          .accounts[0]
          .windows[0]
          .resetUsageByRange[RemoteResetUsageRange.week]
          ?.perDay,
      0.25,
    );
    expect(
      provider
          .accounts[0]
          .windows[0]
          .resetUsageByRange[RemoteResetUsageRange.month]
          ?.unusedAtResets,
      0.12,
    );
    expect(
      provider
          .accounts[0]
          .windows[0]
          .resetUsageByRange[RemoteResetUsageRange.all]
          ?.cycles,
      0,
    );
    expect(
      provider
          .accounts[0]
          .windows[0]
          .resetUsageByRange[RemoteResetUsageRange.all]
          ?.days,
      0.25,
    );
    expect(provider.accounts[0].windows[1].resetUsageByRange, isEmpty);
    expect(
      provider
          .accounts[1]
          .windows
          .single
          .resetUsageByRange[RemoteResetUsageRange.year]
          ?.consumed,
      73,
    );
    expect(
      provider
          .accounts[1]
          .windows
          .single
          .resetUsageByRange[RemoteResetUsageRange.month],
      isNull,
    );
  });

  test(
    'usage DTO keeps anonymous account quotas separate and cost availability',
    () {
      final report = RemoteUsageReport.fromJson({
        'snapshotAt': 1000,
        'snapshotSource': 'history',
        'checkedAt': 2000,
        'providers': [
          {
            'provider': 'provider-a',
            'name': 'Provider A',
            'status': 'warning',
            'accountCount': 2,
            'unavailableCount': 1,
            'unlimited': false,
            'idle': false,
            'windows': [
              {
                'label': '本月',
                'status': 'warning',
                'fraction': 0.8,
                'resetsAt': 2000,
                'remainingFraction': 0.2,
                'resetLabel': '明天 09:00',
                'expired': false,
                'amount': {'unit': 'requests', 'used': 80, 'limit': 100},
              },
            ],
            'accounts': [
              {
                'key': 'account-1',
                'status': 'available',
                'windows': [
                  {
                    'label': '本月',
                    'status': 'warning',
                    'amount': {'unit': 'requests', 'used': 80, 'limit': 100},
                  },
                ],
              },
              {'key': 'account-2', 'status': 'unavailable', 'windows': []},
            ],
            'resetCredits': {
              'bankedCount': 1,
              'redeemableCount': 2,
              'soonestExpiryAt': 3000,
            },
          },
        ],
        'activity': {
          'from': '2026-01-01',
          'through': '2026-12-31',
          'costAvailable': false,
          'totalRequests': 5,
          'totalTokens': 100,
          'totalCost': 0,
          'daily': [
            {'day': '2026-12-31', 'requests': 5, 'totalTokens': 100, 'cost': 0},
          ],
        },
        'truncated': true,
      });

      expect(report.providers.single.accounts.map((account) => account.key), [
        'account-1',
        'account-2',
      ]);
      expect(report.providers.single.accounts.last.status, 'unavailable');
      expect(report.providers.single.status, 'warning');
      expect(report.providers.single.unlimited, isFalse);
      expect(report.providers.single.windows.single.remainingFraction, 0.2);
      expect(report.providers.single.windows.single.resetLabel, '明天 09:00');
      expect(report.providers.single.windows.single.amount?.unit, 'requests');
      expect(report.providers.single.resetCredits?.bankedCount, 1);
      expect(report.providers.single.resetCredits?.redeemableCount, 2);
      expect(report.providers.single.resetCredits?.soonestExpiryAt, 3000);
      expect(report.snapshotSource, 'history');
      expect(report.checkedAt, 2000);
      expect(report.activity.costAvailable, isFalse);
      expect(report.activity.daily.single.requests, 5);
      expect(report.truncated, isTrue);
    },
  );

  test(
    'dashboard DTO distinguishes API-equivalent cost from unpriced requests',
    () {
      final report = RemoteDashboardReport.fromJson({
        'range': '7d',
        'period': {
          'from': 123,
          'fromDay': '2026-12-17',
          'through': 456,
          'currentDay': '2026-12-24',
        },
        'summary': {
          'requests': 4,
          'successfulRequests': 3,
          'failedRequests': 1,
          'errorRate': 0.25,
          'inputTokens': 20,
          'outputTokens': 10,
          'cacheReadTokens': 2,
          'cacheWriteTokens': 1,
          'cacheRate': 0.1,
          'cacheSavings': 0.02,
          'costAvailable': true,
          'apiEquivalentCost': 0.03,
          'unpricedRequests': 1,
          'activeTimeMs': 1200,
          'avgDurationMs': 300,
          'avgTtftMs': 50,
          'avgTokensPerSecond': 10,
          'costBreakdown': {
            'input': 0.01,
            'output': 0.015,
            'cacheRead': 0.002,
            'cacheWrite': 0.003,
          },
        },
        'series': [
          {
            'timestamp': 1234,
            'day': '2026-12-24',
            'requests': 4,
            'errors': 1,
            'tokens': 30,
            'inputTokens': 20,
            'outputTokens': 10,
            'cacheReadTokens': 2,
            'cacheWriteTokens': 1,
            'cost': 0.03,
            'activeTimeMs': 1200,
          },
        ],
        'models': [
          {
            'model': 'model-a',
            'provider': 'provider-a',
            'totals': {
              'requests': 4,
              'successfulRequests': 3,
              'failedRequests': 1,
              'errorRate': 0.25,
              'inputTokens': 20,
              'outputTokens': 10,
              'cacheReadTokens': 2,
              'cacheWriteTokens': 1,
              'apiEquivalentCost': 0.03,
              'unpricedRequests': 1,
              'cacheRate': 0.1,
              'cacheSavings': 0.02,
              'totalPremiumRequests': 1.25,
              'totalAiuNano': 900000000,
              'firstTimestamp': 1200,
              'lastTimestamp': 1400,
              'avgDurationMs': 300,
              'avgTtftMs': 50,
              'avgTokensPerSecond': 10,
            },
            'rollingTokensPerDay': {
              'inputTokens': 10,
              'outputTokens': 5,
              'cacheReadTokens': 2,
              'cacheWriteTokens': 1,
              'totalTokens': 18,
            },
          },
        ],
        'modelSeries': [
          {
            'model': 'model-a',
            'provider': 'provider-a',
            'requests': [4],
          },
        ],
        'modelPerformanceSeries': [
          {
            'model': 'model-a',
            'provider': 'provider-a',
            'avgTtftMs': [50],
            'avgTokensPerSecond': [10],
          },
        ],
        'providers': [
          {
            'provider': 'provider-a',
            'totals': {
              'requests': 4,
              'successfulRequests': 3,
              'failedRequests': 1,
              'errorRate': 0.25,
              'inputTokens': 20,
              'outputTokens': 10,
              'cacheReadTokens': 2,
              'cacheWriteTokens': 1,
              'apiEquivalentCost': 0.03,
              'unpricedRequests': 1,
            },
          },
        ],
        'attribution': [
          {
            'kind': 'subagent',
            'name': 'Coder',
            'decision': true,
            'totals': {
              'requests': 2,
              'successfulRequests': 2,
              'failedRequests': 0,
              'errorRate': 0,
              'inputTokens': 10,
              'outputTokens': 5,
              'cacheReadTokens': 0,
              'cacheWriteTokens': 0,
              'apiEquivalentCost': 0.01,
              'unpricedRequests': 0,
            },
          },
        ],
        'costSeries': [
          {
            'timestamp': 1234,
            'input': 0.01,
            'output': 0.015,
            'cacheRead': 0.002,
            'cacheWrite': 0.003,
            'unpricedRequests': 1,
            'costAvailable': true,
          },
        ],
        'spotlight': [
          {
            'agent': 'subagent',
            'sessions': 3,
            'holdouts': 0,
            'scoreFree': 0,
            'results': 18,
            'shaped': 12,
            'savedTokens': 7200,
            'recoveredTokens': 900,
            'netTokens': {'value': 5400, 'lo': 3800, 'hi': 6800},
            'netUsd': {'value': 0.19, 'lo': 0.11, 'hi': 0.27},
            'spotlightUsd': 0.04,
            'scoringQueries': 12,
            'scoringPromptTokens': 2400,
            'shapeMs': 430,
            'overhead': {
              'shapeMsP50': 38,
              'shapeMsP90': 82,
              'spotlightMsP50': 510,
              'spotlightMsP90': 900,
              'failureRate': 0.03,
            },
            'activity': [
              {'timestamp': 1234, 'results': 18},
            ],
          },
        ],
        'truncated': true,
      });

      expect(report.range, '7d');
      expect(report.period.from, 123);
      expect(report.period.fromDay, '2026-12-17');
      expect(report.period.through, 456);
      expect(report.period.currentDay, '2026-12-24');
      expect(report.summary.apiEquivalentCost, 0.03);
      expect(report.summary.unpricedRequests, 1);
      expect(report.summary.avgDurationMs, 300);
      expect(report.summary.costAvailable, isTrue);
      expect(report.summary.costBreakdown.output, 0.015);
      expect(report.series.single.tokens, 30);
      expect(report.series.single.day, '2026-12-24');
      expect(report.series.single.cacheReadTokens, 2);
      expect(report.models.single.totals.avgTokensPerSecond, 10);
      expect(report.models.single.totals.cacheSavings, 0.02);
      expect(report.models.single.totals.totalPremiumRequests, 1.25);
      expect(report.models.single.totals.totalAiuNano, 900000000);
      expect(report.models.single.totals.firstTimestamp, 1200);
      expect(report.models.single.rollingTokensPerDay?.totalTokens, 18);
      expect(report.modelSeries?.single.provider, 'provider-a');
      expect(report.modelPerformanceSeries?.single.avgTtftMs, 50);
      expect(report.modelPerformanceSeries?.single.requests, 4);
      expect(report.attribution.single.decision, isTrue);
      expect(report.costSeries.single.costAvailable, isTrue);
      expect(
        report.spotlight?.single.agent,
        RemoteSpotlightAgentScope.subagent,
      );
      expect(report.spotlight?.single.holdouts, 0);
      expect(report.spotlight?.single.scoreFree, 0);
      expect(report.spotlight?.single.netTokens.value, 5400);
      expect(report.spotlight?.single.netUsd.lo, 0.11);
      expect(report.spotlight?.single.scoringQueries, 12);
      expect(report.spotlight?.single.scoringPromptTokens, 2400);
      expect(report.spotlight?.single.overhead.spotlightMsP90, 900);
      expect(report.spotlight?.single.activity.single.results, 18);
      expect(report.truncated, isTrue);
    },
  );

  test('compact model series preserve missing buckets and null performance samples', () {
    final report = RemoteDashboardReport.fromJson({
      'series': [
        {'timestamp': 10},
        {'timestamp': 20},
        {'timestamp': 30},
      ],
      'modelSeries': [
        {
          'model': 'model-a',
          'provider': 'provider-a',
          'requests': [2, null, 3],
        },
      ],
      'modelPerformanceSeries': [
        {
          'model': 'model-a',
          'provider': 'provider-a',
          'avgTtftMs': [50, null, null],
          'avgTokensPerSecond': [10, 12, null],
        },
      ],
    });

    expect(
      report.modelSeries?.map((point) => [point.timestamp, point.requests]),
      [
        [10, 2],
        [30, 3],
      ],
    );
    expect(
      report.modelPerformanceSeries?.map(
        (point) => [
          point.timestamp,
          point.requests,
          point.avgTtftMs,
          point.avgTokensPerSecond,
        ],
      ),
      [
        [10, 2, 50, 10],
        [30, 3, null, null],
      ],
    );
  });

  test(
    'report timestamps and dashboard day remain optional on old payloads',
    () {
      final usage = RemoteUsageReport.fromJson({
        'snapshotAt': 42,
        'providers': [],
        'activity': {},
      });
      final period = RemoteDashboardPeriod.fromJson({'through': 42});
      final dashboard = RemoteDashboardReport.fromJson({
        'period': {'through': 42},
        'summary': {},
      });

      expect(usage.snapshotAt, 42);
      expect(usage.checkedAt, isNull);
      expect(period.currentDay, isNull);
      expect(period.fromDay, isNull);
      expect(dashboard.spotlight, isNull);
      expect(dashboard.modelSeries, isNull);
      expect(dashboard.modelPerformanceSeries, isNull);
      final legacyModel = RemoteDashboardReport.fromJson({
        'models': [
          {
            'model': 'legacy-model',
            'provider': 'legacy-provider',
            'totals': {},
          },
        ],
      }).models.single;
      expect(legacyModel.totals.cacheRate, isNull);
      expect(legacyModel.totals.cacheSavings, isNull);
      expect(legacyModel.totals.totalPremiumRequests, isNull);
      expect(legacyModel.totals.firstTimestamp, isNull);
      expect(legacyModel.rollingTokensPerDay, isNull);
    },
  );
}
