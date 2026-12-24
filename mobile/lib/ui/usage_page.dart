import 'dart:async';
import 'dart:convert';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:material_ui/material_ui.dart';

import '../remote/app_state.dart';
import '../remote/models.dart';
import '../remote/remote_client.dart';
import 'report_activity_heatmap.dart';
import 'report_components.dart';
import 'report_source_selector.dart';
import 'theme.dart';

class UsagePage extends StatefulWidget {
  const UsagePage({required this.app, required this.active, super.key});

  final RemoteAppState app;
  final bool active;

  @override
  State<UsagePage> createState() => _UsagePageState();
}

class _UsagePageState extends State<UsagePage> {
  static const _providerSelectionKey = 'omp.remote.usage.providers.selected.v1';

  final FlutterSecureStorage _storage = const FlutterSecureStorage();
  Future<void> _providerSelectionWrites = Future<void>.value();
  String? _sourceComputerId;
  String? _sourceInstanceId;
  String? _reportSourceInstanceId;
  RemoteUsageReport? _report;
  String? _error;
  bool _loading = false;
  bool _providerSelectionLoaded = false;
  Set<String>? _selectedProviderIds;
  int _requestVersion = 0;

  @override
  void initState() {
    super.initState();
    unawaited(_loadProviderSelection());
    if (widget.active) _scheduleSourceReconciliation();
  }

  Future<void> _loadProviderSelection() async {
    String? stored;
    try {
      stored = await _storage.read(key: _providerSelectionKey);
    } catch (_) {
      // Keep a usable in-memory default if secure storage is unavailable.
    }
    if (!mounted) return;
    setState(() {
      _providerSelectionLoaded = true;
      _selectedProviderIds = _decodeProviderSelection(stored);
    });
    _initializeProviderSelectionIfNeeded();
  }

  Set<String>? _decodeProviderSelection(String? value) {
    if (value == null) return null;
    try {
      final decoded = jsonDecode(value);
      if (decoded is! List) return null;
      return decoded
          .whereType<String>()
          .where((provider) => provider.isNotEmpty)
          .toSet();
    } catch (_) {
      return null;
    }
  }

  void _initializeProviderSelectionIfNeeded() {
    final report = _report;
    if (!_providerSelectionLoaded ||
        _selectedProviderIds != null ||
        report == null ||
        report.providers.isEmpty) {
      return;
    }
    final available = report.providers
        .map((item) => item.provider)
        .where((provider) => provider.isNotEmpty)
        .toSet();
    if (available.isEmpty) return;
    final selected = available.contains('openai-codex')
        ? {'openai-codex'}
        : available;
    setState(() => _selectedProviderIds = selected);
    _persistProviderSelection(selected);
  }

  void _setProviderSelection(Set<String> providers) {
    setState(() => _selectedProviderIds = providers);
    _persistProviderSelection(providers);
  }

  void _persistProviderSelection(Set<String> providers) {
    final value = jsonEncode(providers.toList()..sort());
    _providerSelectionWrites = _providerSelectionWrites.then((_) async {
      try {
        await _storage.write(key: _providerSelectionKey, value: value);
      } catch (_) {
        // The current selection still works for this page if storage fails.
      }
    });
  }

  Future<void> _showProviderSelection(
    List<RemoteUsageProvider> providers,
  ) async {
    if (!_providerSelectionLoaded || providers.isEmpty) return;
    final available = {
      for (final provider in providers)
        if (provider.provider.isNotEmpty) provider.provider,
    };
    final initial = _selectedProviderIds ?? available;
    final result = await showDialog<Set<String>>(
      context: context,
      builder: (context) {
        var selected = {...initial};
        return StatefulBuilder(
          builder: (context, setDialogState) => AlertDialog(
            title: const Text('显示提供商配额'),
            content: SizedBox(
              width: double.maxFinite,
              child: SingleChildScrollView(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Wrap(
                      spacing: 4,
                      children: [
                        TextButton(
                          onPressed: () => setDialogState(
                            () => selected = {...selected, ...available},
                          ),
                          child: const Text('全选'),
                        ),
                        TextButton(
                          onPressed: () =>
                              setDialogState(() => selected = <String>{}),
                          child: const Text('全不选'),
                        ),
                      ],
                    ),
                    for (final provider in providers)
                      if (provider.provider.isNotEmpty)
                        CheckboxListTile(
                          contentPadding: EdgeInsets.zero,
                          controlAffinity: ListTileControlAffinity.leading,
                          value: selected.contains(provider.provider),
                          title: Text(
                            provider.name.isEmpty
                                ? provider.provider
                                : provider.name,
                          ),
                          onChanged: (checked) => setDialogState(() {
                            if (checked == true) {
                              selected.add(provider.provider);
                            } else {
                              selected.remove(provider.provider);
                            }
                          }),
                        ),
                  ],
                ),
              ),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(context).pop(),
                child: const Text('取消'),
              ),
              FilledButton(
                onPressed: () => Navigator.of(context).pop(selected),
                child: const Text('完成'),
              ),
            ],
          ),
        );
      },
    );
    if (result != null && mounted) _setProviderSelection(result);
  }

  @override
  void didUpdateWidget(covariant UsagePage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.active) _scheduleSourceReconciliation();
  }

  void _scheduleSourceReconciliation() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !widget.active) return;
      final source = _selectedSource ?? _onlineOwnedSources.firstOrNull;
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

  List<RemoteInstance> get _onlineOwnedSources => reportSourceComputers(
    widget.app.instances,
    widget.app.identityId,
    preferredComputerId: _sourceComputerId,
    preferredInstanceId: _sourceInstanceId,
  );

  RemoteInstance? get _selectedSource => _onlineOwnedSources
      .where((item) => item.computerId == _sourceComputerId)
      .firstOrNull;

  void _selectSource(RemoteInstance source) {
    if (!source.online || source.ownerId != widget.app.identityId) return;
    setState(() {
      _sourceComputerId = source.computerId;
      _sourceInstanceId = source.instanceId;
      _reportSourceInstanceId = null;
      _report = null;
      _error = null;
    });
    if (widget.active) unawaited(_load(source));
  }

  Future<void> _load(RemoteInstance source, {bool refresh = false}) async {
    if (!source.online || source.ownerId != widget.app.identityId) return;
    final version = ++_requestVersion;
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
      final report = await client!.fetchUsage(
        source.computerId,
        source.instanceId,
        refresh: refresh,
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
      _initializeProviderSelectionIfNeeded();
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
    final source = _selectedSource ?? _onlineOwnedSources.firstOrNull;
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
    await _load(source, refresh: true);
  }

  @override
  Widget build(BuildContext context) {
    final source = _selectedSource;
    final report = source?.instanceId == _reportSourceInstanceId
        ? _report
        : null;
    final activity = report?.activity;
    final dailyValues = {
      for (final day in activity?.daily ?? const <RemoteUsageDay>[])
        day.day: activity?.costAvailable == true
            ? day.cost
            : day.requests.toDouble(),
    };
    final activeDays = activity?.daily.where((day) => day.requests > 0).length;
    final busiestDay = activity == null || activity.daily.isEmpty
        ? null
        : activity.daily.reduce(
            (a, b) =>
                (activity.costAvailable ? a.cost : a.requests) >=
                    (activity.costAvailable ? b.cost : b.requests)
                ? a
                : b,
          );
    final recent30Requests = activity == null
        ? 0
        : _requestsInRecent30Days(activity.daily, through: activity.through);

    return RefreshIndicator(
      onRefresh: _refresh,
      child: CustomScrollView(
        physics: const AlwaysScrollableScrollPhysics(),
        slivers: [
          SliverAppBar(
            pinned: true,
            title: const Text('用量'),
            actions: [
              IconButton(
                tooltip: '刷新用量',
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
                    ownerId: widget.app.identityId,
                    selectedComputerId: _sourceComputerId,
                    preferredInstanceId: _sourceInstanceId,
                    onSelected: _selectSource,
                  ),
                  const SizedBox(height: 12),
                  if (_sourceComputerId != null && source == null)
                    const _SourceUnavailable()
                  else if (_error != null)
                    ReportErrorCard(
                      message: _error!,
                      onRetry: () {
                        if (source != null) {
                          unawaited(_load(source, refresh: true));
                        }
                      },
                    )
                  else if (_loading && report == null)
                    const _ReportLoading()
                  else if (report == null && _onlineOwnedSources.isNotEmpty)
                    const _ReportIdle()
                  else if (report != null) ...[
                    _SnapshotHeader(
                      at: report.snapshotAt,
                      source: report.snapshotSource,
                      checkedAt: report.checkedAt,
                      truncated: report.truncated,
                    ),
                    const SizedBox(height: 12),
                    _ActivitySection(
                      activity: activity!,
                      dailyValues: dailyValues,
                      activeDays: activeDays ?? 0,
                      busiestDay: busiestDay,
                      recent30Requests: recent30Requests,
                    ),
                    const SizedBox(height: 12),
                    _ProviderSection(
                      providers: report.providers,
                      selectedProviderIds: _selectedProviderIds,
                      selectionEnabled: _providerSelectionLoaded,
                      onSelect: () =>
                          unawaited(_showProviderSelection(report.providers)),
                    ),
                    if (_loading) ...[
                      const SizedBox(height: 12),
                      const LinearProgressIndicator(minHeight: 2),
                    ],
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

class _SnapshotHeader extends StatelessWidget {
  const _SnapshotHeader({
    required this.at,
    required this.source,
    required this.checkedAt,
    required this.truncated,
  });

  final int at;
  final String? source;
  final int? checkedAt;
  final bool truncated;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(horizontal: 3),
    child: Row(
      children: [
        const Icon(Icons.schedule_rounded, size: 15, color: Mocha.muted),
        const SizedBox(width: 6),
        Expanded(
          child: Text(
            [
              at == 0
                  ? '本机尚无已保存额度快照'
                  : '${_snapshotSourceLabel(source)} · ${reportDateTime(at)}',
              if (checkedAt != null) '最近检查 ${reportDateTime(checkedAt!)}',
            ].join(' · '),
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(color: Mocha.muted, fontSize: 12),
          ),
        ),
        if (truncated)
          const Tooltip(
            message: '已按安全上限省略部分条目',
            child: Icon(
              Icons.info_outline_rounded,
              size: 17,
              color: Mocha.peach,
            ),
          ),
      ],
    ),
  );
}

class _ActivitySection extends StatelessWidget {
  const _ActivitySection({
    required this.activity,
    required this.dailyValues,
    required this.activeDays,
    required this.busiestDay,
    required this.recent30Requests,
  });

  final RemoteUsageActivity activity;
  final Map<String, double> dailyValues;
  final int activeDays;
  final RemoteUsageDay? busiestDay;
  final int recent30Requests;

  @override
  Widget build(BuildContext context) {
    final costAvailable = activity.costAvailable;
    return ReportSection(
      title: '过去一年活动',
      subtitle: costAvailable ? 'API 等价成本，不代表账单金额' : '当前没有已定价成本，按请求数显示活动',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          LayoutBuilder(
            builder: (context, constraints) {
              final width = (constraints.maxWidth - 10) / 2;
              return Wrap(
                spacing: 10,
                runSpacing: 10,
                children: [
                  SizedBox(
                    width: width,
                    child: ReportMetricCard(
                      label: '过去一年请求',
                      value: reportCount(activity.totalRequests),
                      icon: Icons.forum_outlined,
                      color: Mocha.blue,
                    ),
                  ),
                  SizedBox(
                    width: width,
                    child: ReportMetricCard(
                      label: '活跃天数',
                      value: '$activeDays 天',
                      detail: '最近 30 天 ${reportCount(recent30Requests)} 次请求',
                      icon: Icons.calendar_month_outlined,
                      color: Mocha.green,
                    ),
                  ),
                  if (costAvailable)
                    SizedBox(
                      width: width,
                      child: ReportMetricCard(
                        label: 'API 等价成本',
                        value: reportCost(activity.totalCost),
                        detail: '${reportTokens(activity.totalTokens)} tokens',
                        icon: Icons.payments_outlined,
                        color: Mocha.peach,
                      ),
                    )
                  else
                    SizedBox(
                      width: width,
                      child: ReportMetricCard(
                        label: '过去一年 tokens',
                        value: reportTokens(activity.totalTokens),
                        icon: Icons.token_outlined,
                        color: Mocha.mauve,
                      ),
                    ),
                  if (busiestDay != null)
                    SizedBox(
                      width: width,
                      child: ReportMetricCard(
                        label: costAvailable ? '最高成本日' : '请求最多日',
                        value: costAvailable
                            ? reportCost(busiestDay!.cost)
                            : '${reportCount(busiestDay!.requests)} 次',
                        detail: busiestDay!.day,
                        icon: Icons.trending_up_rounded,
                        color: Mocha.teal,
                      ),
                    ),
                ],
              );
            },
          ),
          const SizedBox(height: 16),
          ReportActivityHeatmap(
            dailyValues: dailyValues,
            from: activity.from,
            through: activity.through,
            valueLabel: costAvailable ? 'API 等价成本' : '请求',
            formatValue: costAvailable
                ? (value) => reportCost(value)
                : (value) => reportCount(value),
            color: costAvailable ? Mocha.peach : Mocha.green,
          ),
          if (activity.daily.isEmpty) ...[
            const SizedBox(height: 10),
            const Text(
              '所选电脑尚无本地活动记录。',
              style: TextStyle(color: Mocha.muted, fontSize: 12),
            ),
          ],
        ],
      ),
    );
  }
}

class _ProviderSection extends StatelessWidget {
  const _ProviderSection({
    required this.providers,
    required this.selectedProviderIds,
    required this.selectionEnabled,
    required this.onSelect,
  });

  final List<RemoteUsageProvider> providers;
  final Set<String>? selectedProviderIds;
  final bool selectionEnabled;
  final VoidCallback onSelect;

  @override
  Widget build(BuildContext context) {
    if (providers.isEmpty) {
      return const ReportSection(
        title: '提供商配额',
        subtitle: '此电脑没有可显示的配额快照。',
        child: SizedBox.shrink(),
      );
    }
    final visibleProviders = _visibleProviders();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(3, 0, 0, 4),
          child: Row(
            children: [
              const Expanded(
                child: Text(
                  '提供商配额',
                  style: TextStyle(
                    color: Mocha.text,
                    fontSize: 16,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
              IconButton(
                tooltip: '选择显示的提供商',
                onPressed: selectionEnabled ? onSelect : null,
                visualDensity: VisualDensity.compact,
                icon: const Icon(Icons.filter_list_rounded),
              ),
            ],
          ),
        ),
        if (visibleProviders.isEmpty)
          const Padding(
            padding: EdgeInsets.fromLTRB(3, 4, 3, 10),
            child: Text(
              '未选择提供商配额。使用右侧筛选按钮重新选择。',
              style: TextStyle(color: Mocha.muted, fontSize: 12),
            ),
          ),
        for (final provider in visibleProviders) ...[
          _ProviderCard(provider: provider),
          const SizedBox(height: 10),
        ],
      ],
    );
  }

  List<RemoteUsageProvider> _visibleProviders() {
    final selected =
        selectedProviderIds ??
        (providers.any((provider) => provider.provider == 'openai-codex')
            ? const {'openai-codex'}
            : providers.map((provider) => provider.provider).toSet());
    return providers
        .where((provider) => selected.contains(provider.provider))
        .toList();
  }
}

class _ProviderCard extends StatelessWidget {
  const _ProviderCard({required this.provider});

  final RemoteUsageProvider provider;

  @override
  Widget build(BuildContext context) {
    final status = [
      _statusLabel(provider.status),
      if (provider.accountCount > 0) '${provider.accountCount} 个账户',
      if (provider.unavailableCount case final count? when count > 0)
        '$count 个不可用',
      if (provider.unlimited == true) '无限额',
      if (provider.idle == true) '最近无调用',
    ].join(' · ');
    return Card(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            ListTile(
              contentPadding: EdgeInsets.zero,
              leading: const Icon(Icons.cloud_outlined, color: Mocha.blue),
              title: Text(
                provider.name.isEmpty ? provider.provider : provider.name,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                  color: Mocha.text,
                  fontWeight: FontWeight.w600,
                ),
              ),
              subtitle: Text(
                status,
                style: TextStyle(color: _statusColor(provider.status)),
              ),
            ),
            if (provider.windows.isEmpty)
              const Padding(
                padding: EdgeInsets.only(bottom: 8),
                child: Text('当前没有配额窗口。', style: TextStyle(color: Mocha.muted)),
              )
            else
              for (final window in provider.windows) ...[
                _QuotaWindowRow(window: window),
                const SizedBox(height: 10),
              ],
            if (provider.resetCredits != null)
              _ResetCreditsRow(credits: provider.resetCredits!),
            if (provider.accounts.isNotEmpty) ...[
              const Divider(height: 18),
              ExpansionTile(
                tilePadding: EdgeInsets.zero,
                childrenPadding: const EdgeInsets.only(bottom: 8),
                title: Text(
                  '各账户额度 · ${provider.accounts.length}',
                  style: const TextStyle(color: Mocha.text, fontSize: 13),
                ),
                children: [
                  for (var index = 0; index < provider.accounts.length; index++)
                    _AccountDetail(
                      account: provider.accounts[index],
                      ordinal: index + 1,
                    ),
                ],
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _QuotaWindowRow extends StatelessWidget {
  const _QuotaWindowRow({required this.window});

  final RemoteQuotaWindow window;

  @override
  Widget build(BuildContext context) {
    final resetPassed = window.expired;
    final color = resetPassed ? Mocha.yellow : _statusColor(window.status);
    final fraction = resetPassed ? null : _usedFraction(window);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Expanded(
              child: Text(
                window.label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(color: Mocha.text, fontSize: 13),
              ),
            ),
            const SizedBox(width: 8),
            Text(
              resetPassed
                  ? '${_statusLabel(window.status)} · 已过重置时间'
                  : _statusLabel(window.status),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(color: color, fontSize: 11),
            ),
          ],
        ),
        if (resetPassed) ...[
          const SizedBox(height: 5),
          Text(
            '快照额度可能已变化 · ${_resetDescription(window)}',
            style: const TextStyle(color: Mocha.yellow, fontSize: 11),
          ),
        ] else if (fraction != null || window.amount != null) ...[
          const SizedBox(height: 6),
          if (fraction != null)
            ClipRRect(
              borderRadius: BorderRadius.circular(99),
              child: LinearProgressIndicator(
                value: fraction.clamp(0, 1).toDouble(),
                minHeight: 6,
                backgroundColor: Mocha.overlay,
                color: color,
              ),
            ),
          const SizedBox(height: 4),
          Row(
            children: [
              Expanded(
                child: Text(
                  _windowValue(window, fraction),
                  style: const TextStyle(color: Mocha.muted, fontSize: 11),
                ),
              ),
              if (window.resetsAt != null)
                Text(
                  '重置 ${_resetDescription(window)}',
                  style: const TextStyle(color: Mocha.muted, fontSize: 10),
                ),
            ],
          ),
        ] else if (window.resetsAt != null)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: Text(
              '重置 ${_resetDescription(window)}',
              style: const TextStyle(color: Mocha.muted, fontSize: 10),
            ),
          ),
      ],
    );
  }
}

class _AccountDetail extends StatelessWidget {
  const _AccountDetail({required this.account, required this.ordinal});

  final RemoteUsageAccount account;
  final int ordinal;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 6),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(
          '账户 $ordinal · ${account.status == 'available' ? '可用' : '不可用'}',
          style: TextStyle(
            color: account.status == 'available' ? Mocha.text : Mocha.muted,
            fontSize: 12,
            fontWeight: FontWeight.w600,
          ),
        ),
        const SizedBox(height: 6),
        if (account.windows.isEmpty)
          const Text(
            '没有可用额度信息',
            style: TextStyle(color: Mocha.muted, fontSize: 11),
          )
        else
          for (final window in account.windows) ...[
            _AccountQuotaWindow(window: window),
            if (window.resetsAt != null && !window.expired)
              Padding(
                padding: const EdgeInsets.only(top: 2, bottom: 4),
                child: Text(
                  '重置 ${_resetDescription(window)}',
                  style: const TextStyle(color: Mocha.muted, fontSize: 10),
                ),
              ),
          ],
      ],
    ),
  );
}

class _ResetCreditsRow extends StatelessWidget {
  const _ResetCreditsRow({required this.credits});

  final RemoteResetCredits credits;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(top: 2, bottom: 8),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            const Icon(Icons.redeem_outlined, size: 16, color: Mocha.mauve),
            const SizedBox(width: 7),
            Expanded(
              child: Text(
                '重置额度 · 已累积 ${credits.bankedCount} · 可兑换 ${credits.redeemableCount}',
                style: const TextStyle(color: Mocha.muted, fontSize: 11),
              ),
            ),
          ],
        ),
        if (credits.soonestExpiryAt != null)
          Padding(
            padding: const EdgeInsets.only(left: 23, top: 3),
            child: Text(
              '最早到期 ${reportDateTime(credits.soonestExpiryAt!)}',
              style: const TextStyle(color: Mocha.muted, fontSize: 10),
            ),
          ),
      ],
    ),
  );
}

class _AccountQuotaWindow extends StatelessWidget {
  const _AccountQuotaWindow({required this.window});

  final RemoteQuotaWindow window;

  @override
  Widget build(BuildContext context) {
    final expired = window.expired;
    final fraction = expired ? null : _usedFraction(window);
    return Padding(
      padding: const EdgeInsets.only(bottom: 3),
      child: Row(
        children: [
          Expanded(
            child: Text(
              window.label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(color: Mocha.muted, fontSize: 11),
            ),
          ),
          const SizedBox(width: 6),
          Flexible(
            child: Text(
              expired
                  ? '${_statusLabel(window.status)} · 已过重置时间 · ${_resetDescription(window)}'
                  : fraction == null
                  ? _amountText(window.amount)
                  : _windowValue(window, fraction),
              maxLines: 2,
              textAlign: TextAlign.right,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                color: expired ? Mocha.yellow : Mocha.text,
                fontSize: 11,
              ),
            ),
          ),
        ],
      ),
    );
  }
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
          Text('正在读取此电脑的用量…', style: TextStyle(color: Mocha.muted)),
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
              '选择一台在线的自有电脑，按需读取用量报表。',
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

String _errorMessage(Object error) {
  final text = error.toString();
  return text.startsWith('Exception: ') ? text.substring(11) : text;
}

String _snapshotSourceLabel(String? source) => switch (source) {
  'session' => '当前会话额度',
  'history' => '历史额度快照',
  _ => '本机额度快照',
};

int _requestsInRecent30Days(
  List<RemoteUsageDay> daily, {
  required String through,
}) {
  final sourceCurrentDay = DateTime.parse(through);
  final today = DateTime(
    sourceCurrentDay.year,
    sourceCurrentDay.month,
    sourceCurrentDay.day,
  );
  final firstDay = today.subtract(const Duration(days: 29));
  return daily
      .where((day) {
        final date = DateTime.parse(day.day);
        return !date.isBefore(firstDay) && !date.isAfter(today);
      })
      .fold<int>(0, (total, day) => total + day.requests);
}

String _statusLabel(String value) => switch (value) {
  'ok' => '正常',
  'warning' => '接近上限',
  'exhausted' => '已用完',
  _ => '状态未知',
};

Color _statusColor(String value) => switch (value) {
  'warning' => Mocha.yellow,
  'exhausted' => Mocha.red,
  'unknown' => Mocha.muted,
  _ => Mocha.green,
};

double? _usedFraction(RemoteQuotaWindow window) {
  final fraction = window.fraction;
  if (fraction != null) return fraction;
  final amount = window.amount;
  final used = amount?.used;
  final limit = amount?.limit;
  if (used == null || limit == null || limit <= 0) {
    return null;
  }
  return used / limit;
}

String _windowValue(RemoteQuotaWindow window, double? fraction) {
  if (fraction == null) return _amountText(window.amount);
  final remainingFraction =
      window.remainingFraction ?? (fraction < 1 ? 1 - fraction : 0);
  final remainingAmount = window.amount?.unit != 'percent'
      ? window.amount?.remaining
      : null;
  return [
    '已用 ${_usedPercent(fraction)}',
    '剩余 ${reportPercent(remainingFraction)}',
    if (remainingAmount != null)
      '剩余 ${_quotaNumber(remainingAmount, window.amount!.unit)}',
  ].join(' · ');
}

String _usedPercent(double fraction) =>
    '${(fraction.clamp(0, double.infinity) * 100).round()}%';

String _resetDescription(RemoteQuotaWindow window) {
  final label = window.resetLabel;
  if (label != null && label.trim().isNotEmpty) return label;
  final timestamp = window.resetsAt;
  return timestamp == null ? '时间未知' : reportDateTime(timestamp);
}

String _amountText(RemoteQuotaAmount? amount) {
  if (amount == null) return '额度详情不可用';
  final used = amount.used;
  final limit = amount.limit;
  final remaining = amount.remaining;
  if (used != null && limit != null) {
    return '已用 ${_quotaNumber(used, amount.unit)} / ${_quotaNumber(limit, amount.unit)}'
        '${remaining == null ? '' : ' · 剩余 ${_quotaNumber(remaining, amount.unit)}'}';
  }
  if (remaining != null) {
    return '剩余 ${_quotaNumber(remaining, amount.unit)}';
  }
  if (used != null) return '已用 ${_quotaNumber(used, amount.unit)}';
  if (limit != null) return '额度 ${_quotaNumber(limit, amount.unit)}';
  return '额度详情不可用';
}

String _quotaNumber(double value, String unit) => switch (unit) {
  'percent' => '${value.toStringAsFixed(0)}%',
  'tokens' => '${reportTokens(value)} tokens',
  'requests' => '${reportCount(value)} 次',
  'usd' => reportCost(value),
  'credits' => '${value.toStringAsFixed(value % 1 == 0 ? 0 : 1)} credits',
  'kwh' => '${value.toStringAsFixed(1)} kWh',
  'minutes' => '${value.toStringAsFixed(value % 1 == 0 ? 0 : 1)} 分钟',
  'bytes' => _byteText(value),
  _ => reportCount(value),
};

String _byteText(double value) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  var amount = value;
  var unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit++;
  }
  return '${amount.toStringAsFixed(unit == 0 ? 0 : 1)} ${units[unit]}';
}
