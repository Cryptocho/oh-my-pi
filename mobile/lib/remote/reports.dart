import 'models.dart';

enum RemoteDashboardRange {
  hour('1h'),
  day('24h'),
  twoDays('2d'),
  threeDays('3d'),
  week('7d'),
  month('30d'),
  quarter('90d'),
  all('all');

  const RemoteDashboardRange(this.value);
  final String value;
}

enum RemoteSpotlightAgentScope {
  all('all', '全部'),
  main('main', 'Main'),
  subagent('subagent', '子 Agent');

  const RemoteSpotlightAgentScope(this.value, this.label);

  final String value;
  final String label;
}

enum RemoteResetUsageRange {
  week('7d', '7天'),
  month('30d', '1个月'),
  quarter('90d', '3个月'),
  year('365d', '1年'),
  all('all', '全部');

  const RemoteResetUsageRange(this.value, this.label);

  final String value;
  final String label;
}

String _text(JsonMap json, String key, [String fallback = '']) =>
    json[key] is String ? json[key]! as String : fallback;

double? _optionalDouble(JsonMap json, String key) {
  final value = json[key];
  return value is num && value.isFinite ? value.toDouble() : null;
}

double _double(JsonMap json, String key) => _optionalDouble(json, key) ?? 0;

int _int(JsonMap json, String key, [int fallback = 0]) {
  final value = json[key];
  return value is num && value.isFinite ? value.toInt() : fallback;
}

int? _optionalInt(JsonMap json, String key) {
  final value = json[key];
  return value is num && value.isFinite ? value.toInt() : null;
}

bool _bool(JsonMap json, String key) => json[key] == true;
bool? _optionalBool(JsonMap json, String key) =>
    json[key] is bool ? json[key]! as bool : null;

List<JsonMap> _maps(Object? value) =>
    value is List ? value.whereType<Map>().map(asJsonMap).toList() : const [];

RemoteResetUsage? _resetUsage(Object? value) {
  if (value is! Map) return null;
  final json = asJsonMap(value);
  final consumed = _optionalDouble(json, 'consumed');
  final perDay = _optionalDouble(json, 'perDay');
  final utilization = _optionalDouble(json, 'utilization');
  final unusedAtResets = _optionalDouble(json, 'unusedAtResets');
  final cycles = json['cycles'];
  final days = _optionalDouble(json, 'days');
  if (consumed == null ||
      consumed < 0 ||
      perDay == null ||
      perDay < 0 ||
      utilization == null ||
      utilization < 0 ||
      unusedAtResets == null ||
      unusedAtResets < 0 ||
      cycles is! num ||
      !cycles.isFinite ||
      cycles < 0 ||
      cycles != cycles.roundToDouble() ||
      days == null ||
      days <= 0 ||
      !days.isFinite) {
    return null;
  }
  return RemoteResetUsage(
    consumed: consumed,
    perDay: perDay,
    utilization: utilization,
    unusedAtResets: unusedAtResets,
    cycles: cycles.toInt(),
    days: days,
  );
}

Map<RemoteResetUsageRange, RemoteResetUsage> _resetUsageByRange(Object? value) {
  if (value is! Map) return const {};
  final json = asJsonMap(value);
  final usages = <RemoteResetUsageRange, RemoteResetUsage>{};
  for (final range in RemoteResetUsageRange.values) {
    final usage = _resetUsage(json[range.value]);
    if (usage != null) usages[range] = usage;
  }
  return usages;
}

class RemoteQuotaAmount {
  const RemoteQuotaAmount({
    required this.unit,
    this.used,
    this.limit,
    this.remaining,
  });

  final String unit;
  final double? used;
  final double? limit;
  final double? remaining;

  factory RemoteQuotaAmount.fromJson(JsonMap json) => RemoteQuotaAmount(
    unit: _text(json, 'unit', 'unknown'),
    used: _optionalDouble(json, 'used'),
    limit: _optionalDouble(json, 'limit'),
    remaining: _optionalDouble(json, 'remaining'),
  );
}

class RemoteQuotaWindow {
  const RemoteQuotaWindow({
    required this.label,
    required this.status,
    this.windowTag,
    this.weeklyQuota = false,
    this.fraction,
    this.resetsAt,
    this.remainingFraction,
    this.resetLabel,
    this.expired = false,
    this.amount,
    this.resetUsageByRange = const {},
  });

  final String label;
  final String status;
  final String? windowTag;
  final bool weeklyQuota;
  final double? fraction;
  final int? resetsAt;
  final double? remainingFraction;
  final String? resetLabel;
  final bool expired;
  final RemoteQuotaAmount? amount;
  final Map<RemoteResetUsageRange, RemoteResetUsage> resetUsageByRange;

  factory RemoteQuotaWindow.fromJson(JsonMap json) => RemoteQuotaWindow(
    label: _text(json, 'label'),
    status: _text(json, 'status', 'unknown'),
    windowTag: json['windowTag'] is String
        ? json['windowTag']! as String
        : null,
    weeklyQuota: _bool(json, 'weeklyQuota'),
    fraction: _optionalDouble(json, 'fraction'),
    resetsAt: _optionalInt(json, 'resetsAt'),
    remainingFraction: _optionalDouble(json, 'remainingFraction'),
    resetLabel: json['resetLabel'] is String
        ? json['resetLabel']! as String
        : null,
    expired: _bool(json, 'expired'),
    amount: json['amount'] is Map
        ? RemoteQuotaAmount.fromJson(asJsonMap(json['amount']))
        : null,
    resetUsageByRange: _resetUsageByRange(json['resetUsageByRange']),
  );
}

class RemoteResetUsage {
  const RemoteResetUsage({
    required this.consumed,
    required this.perDay,
    required this.utilization,
    required this.unusedAtResets,
    required this.cycles,
    required this.days,
  });

  final double consumed;
  final double perDay;
  final double utilization;
  final double unusedAtResets;
  final int cycles;
  final double days;
}

class RemoteUsageAccount {
  const RemoteUsageAccount({
    required this.key,
    required this.status,
    required this.windows,
  });

  final String key;
  final String status;
  final List<RemoteQuotaWindow> windows;

  factory RemoteUsageAccount.fromJson(JsonMap json) => RemoteUsageAccount(
    key: _text(json, 'key'),
    status: _text(json, 'status', 'unavailable'),
    windows: _maps(json['windows']).map(RemoteQuotaWindow.fromJson).toList(),
  );
}

class RemoteUsageProvider {
  const RemoteUsageProvider({
    required this.provider,
    required this.name,
    required this.status,
    required this.accountCount,
    required this.windows,
    required this.accounts,
    this.unavailableCount,
    this.unlimited,
    this.idle,
    this.resetCredits,
  });

  final String provider;
  final String name;
  final String status;
  final int accountCount;
  final int? unavailableCount;
  final bool? unlimited;
  final bool? idle;
  final List<RemoteQuotaWindow> windows;
  final List<RemoteUsageAccount> accounts;
  final RemoteResetCredits? resetCredits;

  factory RemoteUsageProvider.fromJson(JsonMap json) => RemoteUsageProvider(
    provider: _text(json, 'provider'),
    name: _text(json, 'name'),
    status: _text(json, 'status', 'unknown'),
    accountCount: _int(json, 'accountCount'),
    unavailableCount: _optionalInt(json, 'unavailableCount'),
    unlimited: _optionalBool(json, 'unlimited'),
    idle: _optionalBool(json, 'idle'),
    windows: _maps(json['windows']).map(RemoteQuotaWindow.fromJson).toList(),
    accounts: _maps(json['accounts']).map(RemoteUsageAccount.fromJson).toList(),
    resetCredits: json['resetCredits'] is Map
        ? RemoteResetCredits.fromJson(asJsonMap(json['resetCredits']))
        : null,
  );
}

class RemoteResetCredits {
  const RemoteResetCredits({
    required this.bankedCount,
    required this.redeemableCount,
    this.soonestExpiryAt,
  });

  final int bankedCount;
  final int redeemableCount;
  final int? soonestExpiryAt;

  factory RemoteResetCredits.fromJson(JsonMap json) => RemoteResetCredits(
    bankedCount: _int(json, 'bankedCount'),
    redeemableCount: _int(json, 'redeemableCount'),
    soonestExpiryAt: _optionalInt(json, 'soonestExpiryAt'),
  );
}

class RemoteQuotaResetOption {
  const RemoteQuotaResetOption({
    this.selectionId,
    required this.provider,
    required this.providerLabel,
    required this.label,
    required this.availableCount,
    required this.redeemableCount,
    required this.active,
    this.expiresAt,
    this.error,
    this.unavailableReason,
  });

  final String? selectionId;
  final String provider;
  final String providerLabel;
  final String label;
  final int availableCount;
  final int redeemableCount;
  final bool active;
  final int? expiresAt;
  final String? error;
  final String? unavailableReason;

  factory RemoteQuotaResetOption.fromJson(JsonMap json) =>
      RemoteQuotaResetOption(
        selectionId: json['selectionId'] is String
            ? json['selectionId']! as String
            : null,
        provider: _text(json, 'provider'),
        providerLabel: _text(json, 'providerLabel'),
        label: _text(json, 'label'),
        availableCount: _int(json, 'availableCount'),
        redeemableCount: _int(json, 'redeemableCount'),
        active: _bool(json, 'active'),
        expiresAt: _optionalInt(json, 'expiresAt'),
        error: json['error'] is String ? json['error']! as String : null,
        unavailableReason: json['unavailableReason'] is String
            ? json['unavailableReason']! as String
            : null,
      );
}

class RemoteQuotaResetResult {
  const RemoteQuotaResetResult({required this.ok, required this.code});

  final bool ok;
  final String code;
}

class RemoteUsageDay {
  const RemoteUsageDay({
    required this.day,
    required this.requests,
    required this.totalTokens,
    required this.cost,
  });

  final String day;
  final int requests;
  final int totalTokens;
  final double cost;

  factory RemoteUsageDay.fromJson(JsonMap json) => RemoteUsageDay(
    day: _text(json, 'day'),
    requests: _int(json, 'requests'),
    totalTokens: _int(json, 'totalTokens'),
    cost: _double(json, 'cost'),
  );
}

class RemoteUsageActivity {
  const RemoteUsageActivity({
    required this.from,
    required this.through,
    required this.costAvailable,
    required this.totalRequests,
    required this.totalTokens,
    required this.totalCost,
    required this.daily,
  });

  final String from;
  final String through;
  final bool costAvailable;
  final int totalRequests;
  final int totalTokens;
  final double totalCost;
  final List<RemoteUsageDay> daily;

  factory RemoteUsageActivity.fromJson(JsonMap json) => RemoteUsageActivity(
    from: _text(json, 'from'),
    through: _text(json, 'through'),
    costAvailable: _bool(json, 'costAvailable'),
    totalRequests: _int(json, 'totalRequests'),
    totalTokens: _int(json, 'totalTokens'),
    totalCost: _double(json, 'totalCost'),
    daily: _maps(json['daily']).map(RemoteUsageDay.fromJson).toList(),
  );
}

class RemoteUsageReport {
  const RemoteUsageReport({
    required this.snapshotAt,
    required this.snapshotSource,
    required this.providers,
    required this.activity,
    required this.truncated,
    this.checkedAt,
  });

  final int snapshotAt;
  final String? snapshotSource;
  final int? checkedAt;
  final List<RemoteUsageProvider> providers;
  final RemoteUsageActivity activity;
  final bool truncated;

  factory RemoteUsageReport.fromJson(JsonMap json) => RemoteUsageReport(
    snapshotAt: _int(json, 'snapshotAt'),
    snapshotSource: json['snapshotSource'] is String
        ? json['snapshotSource']! as String
        : null,
    checkedAt: _optionalInt(json, 'checkedAt'),
    providers: _maps(json['providers'])
        .map(RemoteUsageProvider.fromJson)
        .toList(),
    activity: RemoteUsageActivity.fromJson(asJsonMap(json['activity'])),
    truncated: _bool(json, 'truncated'),
  );
}

class RemoteDashboardBreakdown {
  const RemoteDashboardBreakdown({
    required this.requests,
    required this.successfulRequests,
    required this.failedRequests,
    required this.errorRate,
    required this.inputTokens,
    required this.outputTokens,
    required this.cacheReadTokens,
    required this.cacheWriteTokens,
    required this.apiEquivalentCost,
    required this.unpricedRequests,
  });

  final int requests;
  final int successfulRequests;
  final int failedRequests;
  final double errorRate;
  final int inputTokens;
  final int outputTokens;
  final int cacheReadTokens;
  final int cacheWriteTokens;
  final double apiEquivalentCost;
  final int unpricedRequests;

  factory RemoteDashboardBreakdown.fromJson(JsonMap json) =>
      RemoteDashboardBreakdown(
        requests: _int(json, 'requests'),
        successfulRequests: _int(json, 'successfulRequests'),
        failedRequests: _int(json, 'failedRequests'),
        errorRate: _double(json, 'errorRate'),
        inputTokens: _int(json, 'inputTokens'),
        outputTokens: _int(json, 'outputTokens'),
        cacheReadTokens: _int(json, 'cacheReadTokens'),
        cacheWriteTokens: _int(json, 'cacheWriteTokens'),
        apiEquivalentCost: _double(json, 'apiEquivalentCost'),
        unpricedRequests: _int(json, 'unpricedRequests'),
      );
}

class RemoteDashboardCostBreakdown {
  const RemoteDashboardCostBreakdown({
    required this.input,
    required this.output,
    required this.cacheRead,
    required this.cacheWrite,
  });

  final double input;
  final double output;
  final double cacheRead;
  final double cacheWrite;

  factory RemoteDashboardCostBreakdown.fromJson(JsonMap json) =>
      RemoteDashboardCostBreakdown(
        input: _double(json, 'input'),
        output: _double(json, 'output'),
        cacheRead: _double(json, 'cacheRead'),
        cacheWrite: _double(json, 'cacheWrite'),
      );
}

class RemoteDashboardSummary {
  const RemoteDashboardSummary({
    required this.breakdown,
    required this.cacheRate,
    required this.cacheSavings,
    required this.costAvailable,
    required this.activeTimeMs,
    required this.avgDurationMs,
    required this.avgTtftMs,
    required this.avgTokensPerSecond,
    required this.costBreakdown,
  });

  final RemoteDashboardBreakdown breakdown;
  final double cacheRate;
  final double cacheSavings;
  final bool costAvailable;
  final int activeTimeMs;
  final double? avgDurationMs;
  final double? avgTtftMs;
  final double? avgTokensPerSecond;
  final RemoteDashboardCostBreakdown costBreakdown;

  int get requests => breakdown.requests;
  int get successfulRequests => breakdown.successfulRequests;
  int get failedRequests => breakdown.failedRequests;
  double get errorRate => breakdown.errorRate;
  int get inputTokens => breakdown.inputTokens;
  int get outputTokens => breakdown.outputTokens;
  int get cacheReadTokens => breakdown.cacheReadTokens;
  int get cacheWriteTokens => breakdown.cacheWriteTokens;
  double get apiEquivalentCost => breakdown.apiEquivalentCost;
  int get unpricedRequests => breakdown.unpricedRequests;

  factory RemoteDashboardSummary.fromJson(JsonMap json) =>
      RemoteDashboardSummary(
        breakdown: RemoteDashboardBreakdown.fromJson(json),
        cacheRate: _double(json, 'cacheRate'),
        cacheSavings: _double(json, 'cacheSavings'),
        costAvailable: _bool(json, 'costAvailable'),
        activeTimeMs: _int(json, 'activeTimeMs'),
        avgDurationMs: _optionalDouble(json, 'avgDurationMs'),
        avgTtftMs: _optionalDouble(json, 'avgTtftMs'),
        avgTokensPerSecond: _optionalDouble(json, 'avgTokensPerSecond'),
        costBreakdown: RemoteDashboardCostBreakdown.fromJson(
          asJsonMap(json['costBreakdown']),
        ),
      );
}

class RemoteDashboardModelTotals extends RemoteDashboardBreakdown {
  const RemoteDashboardModelTotals({
    required super.requests,
    required super.successfulRequests,
    required super.failedRequests,
    required super.errorRate,
    required super.inputTokens,
    required super.outputTokens,
    required super.cacheReadTokens,
    required super.cacheWriteTokens,
    required super.apiEquivalentCost,
    required super.unpricedRequests,
    this.cacheRate,
    this.cacheSavings,
    this.totalPremiumRequests,
    this.totalAiuNano,
    this.firstTimestamp,
    this.lastTimestamp,
    required this.avgDurationMs,
    required this.avgTtftMs,
    required this.avgTokensPerSecond,
  });

  final double? cacheRate;
  final double? cacheSavings;
  final double? totalPremiumRequests;
  final int? totalAiuNano;
  final int? firstTimestamp;
  final int? lastTimestamp;
  final double? avgDurationMs;
  final double? avgTtftMs;
  final double? avgTokensPerSecond;

  factory RemoteDashboardModelTotals.fromJson(JsonMap json) {
    final base = RemoteDashboardBreakdown.fromJson(json);
    return RemoteDashboardModelTotals(
      requests: base.requests,
      successfulRequests: base.successfulRequests,
      failedRequests: base.failedRequests,
      errorRate: base.errorRate,
      inputTokens: base.inputTokens,
      outputTokens: base.outputTokens,
      cacheReadTokens: base.cacheReadTokens,
      cacheWriteTokens: base.cacheWriteTokens,
      apiEquivalentCost: base.apiEquivalentCost,
      unpricedRequests: base.unpricedRequests,
      cacheRate: _optionalDouble(json, 'cacheRate'),
      cacheSavings: _optionalDouble(json, 'cacheSavings'),
      totalPremiumRequests: _optionalDouble(json, 'totalPremiumRequests'),
      totalAiuNano: _optionalInt(json, 'totalAiuNano'),
      firstTimestamp: _optionalInt(json, 'firstTimestamp'),
      lastTimestamp: _optionalInt(json, 'lastTimestamp'),
      avgDurationMs: _optionalDouble(json, 'avgDurationMs'),
      avgTtftMs: _optionalDouble(json, 'avgTtftMs'),
      avgTokensPerSecond: _optionalDouble(json, 'avgTokensPerSecond'),
    );
  }
}

class RemoteDashboardSeriesPoint {
  const RemoteDashboardSeriesPoint({
    required this.timestamp,
    required this.requests,
    required this.errors,
    required this.tokens,
    required this.inputTokens,
    required this.outputTokens,
    required this.cacheReadTokens,
    required this.cacheWriteTokens,
    required this.cost,
    required this.activeTimeMs,
    this.day,
  });

  final int timestamp;
  final String? day;
  final int requests;
  final int errors;
  final int tokens;
  final int inputTokens;
  final int outputTokens;
  final int cacheReadTokens;
  final int cacheWriteTokens;
  final double cost;
  final int activeTimeMs;

  factory RemoteDashboardSeriesPoint.fromJson(JsonMap json) =>
      RemoteDashboardSeriesPoint(
        timestamp: _int(json, 'timestamp'),
        day: json['day'] is String ? json['day']! as String : null,
        requests: _int(json, 'requests'),
        errors: _int(json, 'errors'),
        tokens: _int(json, 'tokens'),
        inputTokens: _int(json, 'inputTokens'),
        outputTokens: _int(json, 'outputTokens'),
        cacheReadTokens: _int(json, 'cacheReadTokens'),
        cacheWriteTokens: _int(json, 'cacheWriteTokens'),
        cost: _double(json, 'cost'),
        activeTimeMs: _int(json, 'activeTimeMs'),
      );
}

class RemoteDashboardModel {
  const RemoteDashboardModel({
    required this.model,
    required this.provider,
    required this.totals,
    this.rollingTokensPerDay,
  });

  final String model;
  final String provider;
  final RemoteDashboardModelTotals totals;
  final RemoteDashboardModelTokensPerDay? rollingTokensPerDay;

  factory RemoteDashboardModel.fromJson(JsonMap json) => RemoteDashboardModel(
    model: _text(json, 'model'),
    provider: _text(json, 'provider'),
    totals: RemoteDashboardModelTotals.fromJson(asJsonMap(json['totals'])),
    rollingTokensPerDay: json['rollingTokensPerDay'] is Map
        ? RemoteDashboardModelTokensPerDay.fromJson(
            asJsonMap(json['rollingTokensPerDay']),
          )
        : null,
  );
}

class RemoteDashboardModelTokensPerDay {
  const RemoteDashboardModelTokensPerDay({
    required this.inputTokens,
    required this.outputTokens,
    required this.cacheReadTokens,
    required this.cacheWriteTokens,
    required this.totalTokens,
  });

  final double inputTokens;
  final double outputTokens;
  final double cacheReadTokens;
  final double cacheWriteTokens;
  final double totalTokens;

  factory RemoteDashboardModelTokensPerDay.fromJson(JsonMap json) =>
      RemoteDashboardModelTokensPerDay(
        inputTokens: _double(json, 'inputTokens'),
        outputTokens: _double(json, 'outputTokens'),
        cacheReadTokens: _double(json, 'cacheReadTokens'),
        cacheWriteTokens: _double(json, 'cacheWriteTokens'),
        totalTokens: _double(json, 'totalTokens'),
      );
}

class RemoteDashboardModelSeriesPoint {
  const RemoteDashboardModelSeriesPoint({
    required this.timestamp,
    required this.model,
    required this.provider,
    required this.requests,
  });

  final int timestamp;
  final String model;
  final String provider;
  final int requests;

  factory RemoteDashboardModelSeriesPoint.fromJson(JsonMap json) =>
      RemoteDashboardModelSeriesPoint(
        timestamp: _int(json, 'timestamp'),
        model: _text(json, 'model'),
        provider: _text(json, 'provider'),
        requests: _int(json, 'requests'),
      );
}

class RemoteDashboardModelPerformancePoint {
  const RemoteDashboardModelPerformancePoint({
    required this.timestamp,
    required this.model,
    required this.provider,
    required this.requests,
    required this.avgTtftMs,
    required this.avgTokensPerSecond,
  });

  final int timestamp;
  final String model;
  final String provider;
  final int requests;
  final double? avgTtftMs;
  final double? avgTokensPerSecond;

  factory RemoteDashboardModelPerformancePoint.fromJson(JsonMap json) =>
      RemoteDashboardModelPerformancePoint(
        timestamp: _int(json, 'timestamp'),
        model: _text(json, 'model'),
        provider: _text(json, 'provider'),
        requests: _int(json, 'requests'),
        avgTtftMs: _optionalDouble(json, 'avgTtftMs'),
        avgTokensPerSecond: _optionalDouble(json, 'avgTokensPerSecond'),
      );
}

class RemoteDashboardProvider {
  const RemoteDashboardProvider({required this.provider, required this.totals});

  final String provider;
  final RemoteDashboardBreakdown totals;

  factory RemoteDashboardProvider.fromJson(JsonMap json) =>
      RemoteDashboardProvider(
        provider: _text(json, 'provider'),
        totals: RemoteDashboardBreakdown.fromJson(asJsonMap(json['totals'])),
      );
}

class RemoteDashboardAttribution {
  const RemoteDashboardAttribution({
    required this.kind,
    required this.totals,
    this.name,
    this.decision,
  });

  final String kind;
  final String? name;
  final bool? decision;
  final RemoteDashboardAttributionTotals totals;

  factory RemoteDashboardAttribution.fromJson(JsonMap json) =>
      RemoteDashboardAttribution(
        kind: _text(json, 'kind'),
        name: json['name'] is String ? json['name']! as String : null,
        decision: _optionalBool(json, 'decision'),
        totals: RemoteDashboardAttributionTotals.fromJson(
          asJsonMap(json['totals']),
        ),
      );
}

class RemoteDashboardAttributionTotals {
  const RemoteDashboardAttributionTotals({
    required this.requests,
    required this.inputTokens,
    required this.outputTokens,
    required this.cacheReadTokens,
    required this.cacheWriteTokens,
    required this.apiEquivalentCost,
  });

  final int requests;
  final int inputTokens;
  final int outputTokens;
  final int cacheReadTokens;
  final int cacheWriteTokens;
  final double apiEquivalentCost;

  factory RemoteDashboardAttributionTotals.fromJson(JsonMap json) =>
      RemoteDashboardAttributionTotals(
        requests: _int(json, 'requests'),
        inputTokens: _int(json, 'inputTokens'),
        outputTokens: _int(json, 'outputTokens'),
        cacheReadTokens: _int(json, 'cacheReadTokens'),
        cacheWriteTokens: _int(json, 'cacheWriteTokens'),
        apiEquivalentCost: _double(json, 'apiEquivalentCost'),
      );
}

class RemoteDashboardCostPoint {
  const RemoteDashboardCostPoint({
    required this.timestamp,
    required this.input,
    required this.output,
    required this.cacheRead,
    required this.cacheWrite,
    required this.unpricedRequests,
    required this.costAvailable,
  });

  final int timestamp;
  final double input;
  final double output;
  final double cacheRead;
  final double cacheWrite;
  final int unpricedRequests;
  final bool costAvailable;

  factory RemoteDashboardCostPoint.fromJson(JsonMap json) =>
      RemoteDashboardCostPoint(
        timestamp: _int(json, 'timestamp'),
        input: _double(json, 'input'),
        output: _double(json, 'output'),
        cacheRead: _double(json, 'cacheRead'),
        cacheWrite: _double(json, 'cacheWrite'),
        unpricedRequests: _int(json, 'unpricedRequests'),
        costAvailable: _bool(json, 'costAvailable'),
      );
}

class RemoteSpotlightEstimate {
  const RemoteSpotlightEstimate({this.value, this.lo, this.hi});

  final double? value;
  final double? lo;
  final double? hi;

  factory RemoteSpotlightEstimate.fromJson(JsonMap json) =>
      RemoteSpotlightEstimate(
        value: _optionalDouble(json, 'value'),
        lo: _optionalDouble(json, 'lo'),
        hi: _optionalDouble(json, 'hi'),
      );
}

class RemoteSpotlightOverhead {
  const RemoteSpotlightOverhead({
    this.shapeMsP50,
    this.shapeMsP90,
    this.spotlightMsP50,
    this.spotlightMsP90,
    this.failureRate,
  });

  final double? shapeMsP50;
  final double? shapeMsP90;
  final double? spotlightMsP50;
  final double? spotlightMsP90;
  final double? failureRate;

  factory RemoteSpotlightOverhead.fromJson(JsonMap json) =>
      RemoteSpotlightOverhead(
        shapeMsP50: _optionalDouble(json, 'shapeMsP50'),
        shapeMsP90: _optionalDouble(json, 'shapeMsP90'),
        spotlightMsP50: _optionalDouble(json, 'spotlightMsP50'),
        spotlightMsP90: _optionalDouble(json, 'spotlightMsP90'),
        failureRate: _optionalDouble(json, 'failureRate'),
      );
}

class RemoteSpotlightActivity {
  const RemoteSpotlightActivity({
    required this.timestamp,
    required this.results,
  });

  final int timestamp;
  final int results;

  factory RemoteSpotlightActivity.fromJson(JsonMap json) =>
      RemoteSpotlightActivity(
        timestamp: _int(json, 'timestamp'),
        results: _int(json, 'results'),
      );
}

class RemoteDashboardSpotlight {
  const RemoteDashboardSpotlight({
    required this.agent,
    required this.sessions,
    required this.holdouts,
    required this.scoreFree,
    required this.results,
    required this.shaped,
    required this.savedTokens,
    required this.recoveredTokens,
    required this.netTokens,
    required this.netUsd,
    required this.spotlightUsd,
    required this.scoringQueries,
    required this.scoringPromptTokens,
    required this.shapeMs,
    required this.overhead,
    required this.activity,
  });

  final RemoteSpotlightAgentScope agent;
  final int sessions;
  final int holdouts;
  final int scoreFree;
  final int results;
  final int shaped;
  final double savedTokens;
  final int recoveredTokens;
  final RemoteSpotlightEstimate netTokens;
  final RemoteSpotlightEstimate netUsd;
  final double spotlightUsd;
  final int scoringQueries;
  final int? scoringPromptTokens;
  final int shapeMs;
  final RemoteSpotlightOverhead overhead;
  final List<RemoteSpotlightActivity> activity;

  factory RemoteDashboardSpotlight.fromJson(JsonMap json) =>
      RemoteDashboardSpotlight(
        agent:
            RemoteSpotlightAgentScope.values
                .where((scope) => scope.value == json['agent'])
                .firstOrNull ??
            RemoteSpotlightAgentScope.all,
        sessions: _int(json, 'sessions'),
        holdouts: _int(json, 'holdouts'),
        scoreFree: _int(json, 'scoreFree'),
        results: _int(json, 'results'),
        shaped: _int(json, 'shaped'),
        savedTokens: _double(json, 'savedTokens'),
        recoveredTokens: _int(json, 'recoveredTokens'),
        netTokens: RemoteSpotlightEstimate.fromJson(
          asJsonMap(json['netTokens']),
        ),
        netUsd: RemoteSpotlightEstimate.fromJson(asJsonMap(json['netUsd'])),
        spotlightUsd: _double(json, 'spotlightUsd'),
        scoringQueries: _int(json, 'scoringQueries'),
        scoringPromptTokens: _optionalInt(json, 'scoringPromptTokens'),
        shapeMs: _int(json, 'shapeMs'),
        overhead: RemoteSpotlightOverhead.fromJson(asJsonMap(json['overhead'])),
        activity: _maps(json['activity'])
            .map(RemoteSpotlightActivity.fromJson)
            .toList(growable: false),
      );
}

class RemoteDashboardReport {
  const RemoteDashboardReport({
    required this.range,
    required this.period,
    required this.summary,
    required this.series,
    required this.models,
    required this.providers,
    required this.attribution,
    required this.costSeries,
    required this.truncated,
    this.supportsThroughput = false,
    this.spotlight,
    this.modelSeries,
    this.modelPerformanceSeries,
  });

  final String range;
  final RemoteDashboardPeriod period;
  final RemoteDashboardSummary summary;
  final List<RemoteDashboardSeriesPoint> series;
  final List<RemoteDashboardModel> models;
  final List<RemoteDashboardModelSeriesPoint>? modelSeries;
  final List<RemoteDashboardModelPerformancePoint>? modelPerformanceSeries;
  final List<RemoteDashboardProvider> providers;
  final List<RemoteDashboardAttribution> attribution;
  final List<RemoteDashboardCostPoint> costSeries;
  final List<RemoteDashboardSpotlight>? spotlight;
  final bool truncated;
  final bool supportsThroughput;

  factory RemoteDashboardReport.fromJson(JsonMap json) {
    final series = _maps(json['series'])
        .map(RemoteDashboardSeriesPoint.fromJson)
        .toList(growable: false);
    final modelSeries = _dashboardModelSeries(json['modelSeries'], series);
    return RemoteDashboardReport(
      range: _text(json, 'range', '24h'),
      period: RemoteDashboardPeriod.fromJson(asJsonMap(json['period'])),
      summary: RemoteDashboardSummary.fromJson(asJsonMap(json['summary'])),
      series: series,
      models: _maps(json['models']).map(RemoteDashboardModel.fromJson).toList(),
      modelSeries: modelSeries,
      modelPerformanceSeries: _dashboardModelPerformanceSeries(
        json['modelPerformanceSeries'],
        series,
        modelSeries,
      ),
      providers: _maps(json['providers'])
          .map(RemoteDashboardProvider.fromJson)
          .toList(),
      attribution: _maps(json['attribution'])
          .map(RemoteDashboardAttribution.fromJson)
          .toList(),
      costSeries: _maps(json['costSeries'])
          .map(RemoteDashboardCostPoint.fromJson)
          .toList(),
      spotlight: json['spotlight'] is List
          ? _maps(json['spotlight'])
                .map(RemoteDashboardSpotlight.fromJson)
                .toList(growable: false)
          : null,
      truncated: _bool(json, 'truncated'),
      supportsThroughput: _bool(json, 'supportsThroughput'),
    );
  }
}

class RemoteTokenThroughput {
  const RemoteTokenThroughput({
    required this.sampledAt,
    required this.windowSeconds,
    required this.inputTokensPerSecond,
    required this.outputTokensPerSecond,
  });

  final int sampledAt;
  final int windowSeconds;
  final double inputTokensPerSecond;
  final double outputTokensPerSecond;

  factory RemoteTokenThroughput.fromJson(JsonMap json) {
    final sampledAt = _optionalInt(json, 'sampledAt');
    final windowSeconds = _optionalInt(json, 'windowSeconds');
    final inputTokensPerSecond = _optionalDouble(json, 'inputTokensPerSecond');
    final outputTokensPerSecond = _optionalDouble(
      json,
      'outputTokensPerSecond',
    );
    if (sampledAt == null ||
        sampledAt < 0 ||
        windowSeconds == null ||
        windowSeconds <= 0 ||
        inputTokensPerSecond == null ||
        inputTokensPerSecond < 0 ||
        outputTokensPerSecond == null ||
        outputTokensPerSecond < 0) {
      throw const FormatException('实时吞吐报表格式无效。');
    }
    return RemoteTokenThroughput(
      sampledAt: sampledAt,
      windowSeconds: windowSeconds,
      inputTokensPerSecond: inputTokensPerSecond,
      outputTokensPerSecond: outputTokensPerSecond,
    );
  }
}

List<RemoteDashboardModelSeriesPoint>? _dashboardModelSeries(
  Object? value,
  List<RemoteDashboardSeriesPoint> timeline,
) {
  if (value is! List) return null;
  final rows = _maps(value);
  if (rows.any((row) => row.containsKey('timestamp'))) {
    return rows
        .map(RemoteDashboardModelSeriesPoint.fromJson)
        .toList(growable: false);
  }
  final points = <RemoteDashboardModelSeriesPoint>[];
  for (final row in rows) {
    final requests = row['requests'];
    if (requests is! List) continue;
    final count = requests.length < timeline.length
        ? requests.length
        : timeline.length;
    for (var index = 0; index < count; index++) {
      final requestsAtBucket = requests[index];
      if (requestsAtBucket is! num || !requestsAtBucket.isFinite) continue;
      points.add(
        RemoteDashboardModelSeriesPoint(
          timestamp: timeline[index].timestamp,
          model: _text(row, 'model'),
          provider: _text(row, 'provider'),
          requests: requestsAtBucket.toInt(),
        ),
      );
    }
  }
  return points;
}

List<RemoteDashboardModelPerformancePoint>? _dashboardModelPerformanceSeries(
  Object? value,
  List<RemoteDashboardSeriesPoint> timeline,
  List<RemoteDashboardModelSeriesPoint>? modelSeries,
) {
  if (value is! List) return null;
  final rows = _maps(value);
  if (rows.any((row) => row.containsKey('timestamp'))) {
    return rows
        .map(RemoteDashboardModelPerformancePoint.fromJson)
        .toList(growable: false);
  }
  final requestsByBucket = <String, int>{};
  for (final point
      in modelSeries ?? const <RemoteDashboardModelSeriesPoint>[]) {
    requestsByBucket[_modelBucketKey(
          point.model,
          point.provider,
          point.timestamp,
        )] =
        point.requests;
  }
  final points = <RemoteDashboardModelPerformancePoint>[];
  for (final row in rows) {
    final ttftValues = row['avgTtftMs'];
    final tokenRates = row['avgTokensPerSecond'];
    if (ttftValues is! List || tokenRates is! List) continue;
    final model = _text(row, 'model');
    final provider = _text(row, 'provider');
    final length = [
      ttftValues.length,
      tokenRates.length,
      timeline.length,
    ].reduce((left, right) => left < right ? left : right);
    for (var index = 0; index < length; index++) {
      final timestamp = timeline[index].timestamp;
      final requests =
          requestsByBucket[_modelBucketKey(model, provider, timestamp)];
      if (requests == null) continue;
      final ttft = ttftValues[index];
      final tokensPerSecond = tokenRates[index];
      points.add(
        RemoteDashboardModelPerformancePoint(
          timestamp: timestamp,
          model: model,
          provider: provider,
          requests: requests,
          avgTtftMs: ttft is num && ttft.isFinite ? ttft.toDouble() : null,
          avgTokensPerSecond: tokensPerSecond is num && tokensPerSecond.isFinite
              ? tokensPerSecond.toDouble()
              : null,
        ),
      );
    }
  }
  return points;
}

String _modelBucketKey(String model, String provider, int timestamp) =>
    '$model\u0000$provider\u0000$timestamp';

class RemoteDashboardPeriod {
  const RemoteDashboardPeriod({
    required this.from,
    required this.through,
    this.currentDay,
    this.fromDay,
  });

  final int? from;
  final String? fromDay;
  final int through;
  final String? currentDay;

  factory RemoteDashboardPeriod.fromJson(JsonMap json) => RemoteDashboardPeriod(
    from: _optionalInt(json, 'from'),
    fromDay: json['fromDay'] is String ? json['fromDay']! as String : null,
    through: _int(json, 'through'),
    currentDay: json['currentDay'] is String
        ? json['currentDay']! as String
        : null,
  );
}
