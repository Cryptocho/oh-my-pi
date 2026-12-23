import 'package:flutter_test/flutter_test.dart';
import 'package:omp_remote/remote/reports.dart';

void main() {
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
        'period': {'from': 123, 'through': 456, 'currentDay': '2026-12-24'},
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
              'avgDurationMs': 300,
              'avgTtftMs': 50,
              'avgTokensPerSecond': 10,
            },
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
        'truncated': true,
      });

      expect(report.range, '7d');
      expect(report.period.from, 123);
      expect(report.period.through, 456);
      expect(report.period.currentDay, '2026-12-24');
      expect(report.summary.apiEquivalentCost, 0.03);
      expect(report.summary.unpricedRequests, 1);
      expect(report.summary.avgDurationMs, 300);
      expect(report.summary.costAvailable, isTrue);
      expect(report.summary.costBreakdown.output, 0.015);
      expect(report.series.single.tokens, 30);
      expect(report.series.single.cacheReadTokens, 2);
      expect(report.models.single.totals.avgTokensPerSecond, 10);
      expect(report.attribution.single.decision, isTrue);
      expect(report.costSeries.single.costAvailable, isTrue);
      expect(report.truncated, isTrue);
    },
  );

  test(
    'report timestamps and dashboard day remain optional on old payloads',
    () {
      final usage = RemoteUsageReport.fromJson({
        'snapshotAt': 42,
        'providers': [],
        'activity': {},
      });
      final period = RemoteDashboardPeriod.fromJson({'through': 42});

      expect(usage.snapshotAt, 42);
      expect(usage.checkedAt, isNull);
      expect(period.currentDay, isNull);
    },
  );
}
