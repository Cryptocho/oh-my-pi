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
  int _nowMs = DateTime.now().millisecondsSinceEpoch;
  RemoteResetUsageRange _resetUsageRange = RemoteResetUsageRange.month;
  bool _quotaResetBusy = false;
  Timer? _countdownTimer;

  @override
  void initState() {
    super.initState();
    _syncCountdownTimer();
    unawaited(_loadProviderSelection());
    if (widget.active) _scheduleSourceReconciliation();
  }

  void _syncCountdownTimer() {
    if (!widget.active) {
      _countdownTimer?.cancel();
      _countdownTimer = null;
      return;
    }
    _nowMs = DateTime.now().millisecondsSinceEpoch;
    if (_countdownTimer != null) return;
    _countdownTimer = Timer.periodic(const Duration(seconds: 1), (_) {
      if (!mounted) return;
      setState(() {
        final wallClock = DateTime.now().millisecondsSinceEpoch;
        _nowMs = wallClock > _nowMs + 500 ? wallClock : _nowMs + 1000;
      });
    });
  }

  @override
  void dispose() {
    _countdownTimer?.cancel();
    super.dispose();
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
    var selected = {...initial};
    final result = await showDialog<Set<String>>(
      context: context,
      builder: (context) {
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
    if (oldWidget.active != widget.active) _syncCountdownTimer();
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

  Future<void> _load(RemoteInstance source, {bool refresh = false}) async {
    if (!source.online) return;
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
    await _load(source, refresh: true);
  }

  Future<void> _resetQuota(RemoteUsageProvider provider) async {
    final source = _selectedSource;
    final client = widget.app.client;
    final ownerIdentityId = widget.app.identityId;
    if (source == null ||
        source.ownerId != ownerIdentityId ||
        client?.isOpen != true ||
        _quotaResetBusy) {
      return;
    }
    setState(() => _quotaResetBusy = true);
    try {
      final options = await client!.listQuotaResetOptions(
        source.computerId,
        source.instanceId,
      );
      if (!mounted) return;
      if (!_isCurrentQuotaSource(source, ownerIdentityId)) {
        _showQuotaSourceChanged(source);
        return;
      }
      final providerOptions = options
          .where((option) => option.provider == provider.provider)
          .toList(growable: false);
      final selected = await showDialog<RemoteQuotaResetOption>(
        context: context,
        builder: (context) => _QuotaResetOptionsDialog(
          providerName: provider.name.isEmpty
              ? provider.provider
              : provider.name,
          options: providerOptions,
        ),
      );
      if (selected?.selectionId == null || !mounted) return;
      if (!_isCurrentQuotaSource(source, ownerIdentityId)) {
        _showQuotaSourceChanged(source);
        return;
      }
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          title: const Text('确认重置配额？'),
          content: Text(
            '将在「${source.computerLabel}」上的 ${selected!.label} 使用 1 个 ${selected.providerLabel} 已保存重置额度。此操作不能撤销。',
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(context).pop(false),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () => Navigator.of(context).pop(true),
              child: const Text('确认重置'),
            ),
          ],
        ),
      );
      if (confirmed != true || !mounted) return;
      if (!_isCurrentQuotaSource(source, ownerIdentityId)) {
        _showQuotaSourceChanged(source);
        return;
      }
      final result = await client.redeemQuotaReset(
        source.computerId,
        source.instanceId,
        selected!.selectionId!,
      );
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            '「${source.computerLabel}」：${_quotaResetResultMessage(result, selected)}',
          ),
        ),
      );
      if (result.ok && _isCurrentQuotaSource(source, ownerIdentityId)) {
        await _load(source, refresh: true);
      }
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(_quotaResetErrorMessage(error))));
    } finally {
      if (mounted) setState(() => _quotaResetBusy = false);
    }
  }

  bool _isCurrentQuotaSource(RemoteInstance source, String identityId) {
    if (!mounted || widget.app.identityId != identityId) return false;
    final current = _selectedSource;
    return current != null &&
        current.computerId == source.computerId &&
        current.instanceId == source.instanceId &&
        current.ownerId == source.ownerId;
  }

  void _showQuotaSourceChanged(RemoteInstance source) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text('来源电脑「${source.computerLabel}」已切换，已取消这次重置操作。')),
    );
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
                    identityId: widget.app.identityId,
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
                  else if (report == null && _onlineReportSources.isNotEmpty)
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
                      nowMs: _nowMs,
                      resetUsageRange: _resetUsageRange,
                      canResetQuota: source?.ownerId == widget.app.identityId,
                      resetBusy: _quotaResetBusy,
                      onResetUsageRangeChanged: (range) =>
                          setState(() => _resetUsageRange = range),
                      onResetQuota: (provider) =>
                          unawaited(_resetQuota(provider)),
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

class _QuotaResetOptionsDialog extends StatefulWidget {
  const _QuotaResetOptionsDialog({
    required this.providerName,
    required this.options,
  });

  final String providerName;
  final List<RemoteQuotaResetOption> options;

  @override
  State<_QuotaResetOptionsDialog> createState() =>
      _QuotaResetOptionsDialogState();
}

class _QuotaResetOptionsDialogState extends State<_QuotaResetOptionsDialog> {
  int _nowMs = DateTime.now().millisecondsSinceEpoch;
  Timer? _countdownTimer;

  @override
  void initState() {
    super.initState();
    _countdownTimer = Timer.periodic(const Duration(seconds: 1), (_) {
      if (!mounted) return;
      setState(() {
        final wallClock = DateTime.now().millisecondsSinceEpoch;
        _nowMs = wallClock > _nowMs + 500 ? wallClock : _nowMs + 1000;
      });
    });
  }

  @override
  void dispose() {
    _countdownTimer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: Text('重置额度 · ${widget.providerName}'),
    content: SizedBox(
      width: double.maxFinite,
      child: widget.options.isEmpty
          ? const Text(
              '此电脑当前没有该提供商的手动重置额度。',
              style: TextStyle(color: Mocha.muted),
            )
          : ListView(
              shrinkWrap: true,
              children: [
                for (final option in widget.options)
                  ListTile(
                    contentPadding: EdgeInsets.zero,
                    title: Text(
                      '${option.label}${option.active ? ' · 当前账户' : ''}',
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                    subtitle: Text(
                      _quotaResetOptionDescription(option, _nowMs),
                      style: const TextStyle(color: Mocha.muted, fontSize: 12),
                    ),
                    trailing: TextButton(
                      onPressed:
                          option.selectionId == null ||
                              option.redeemableCount <= 0 ||
                              (option.expiresAt != null &&
                                  option.expiresAt! <= _nowMs)
                          ? null
                          : () => Navigator.of(context).pop(option),
                      child: Text(
                        option.expiresAt != null && option.expiresAt! <= _nowMs
                            ? '已过期'
                            : '选择',
                      ),
                    ),
                  ),
              ],
            ),
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.of(context).pop(),
        child: const Text('取消'),
      ),
    ],
  );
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
      subtitle: costAvailable ? null : '暂无已定价成本，按请求数显示活动',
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
    required this.nowMs,
    required this.resetUsageRange,
    required this.canResetQuota,
    required this.resetBusy,
    required this.onResetUsageRangeChanged,
    required this.onResetQuota,
    required this.onSelect,
  });

  final List<RemoteUsageProvider> providers;
  final Set<String>? selectedProviderIds;
  final bool selectionEnabled;
  final int nowMs;
  final RemoteResetUsageRange resetUsageRange;
  final bool canResetQuota;
  final bool resetBusy;
  final ValueChanged<RemoteResetUsageRange> onResetUsageRangeChanged;
  final ValueChanged<RemoteUsageProvider> onResetQuota;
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
        Padding(
          padding: const EdgeInsets.only(bottom: 8),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text(
                '重置周期估算',
                style: TextStyle(color: Mocha.muted, fontSize: 11),
              ),
              const SizedBox(height: 4),
              Wrap(
                spacing: 6,
                runSpacing: 2,
                children: [
                  for (final range in RemoteResetUsageRange.values)
                    ChoiceChip(
                      label: Text(range.label),
                      selected: resetUsageRange == range,
                      onSelected: (selected) {
                        if (selected) onResetUsageRangeChanged(range);
                      },
                    ),
                ],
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
          _ProviderCard(
            provider: provider,
            nowMs: nowMs,
            resetUsageRange: resetUsageRange,
            canResetQuota: canResetQuota,
            resetBusy: resetBusy,
            onResetQuota: () => onResetQuota(provider),
          ),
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
  const _ProviderCard({
    required this.provider,
    required this.nowMs,
    required this.resetUsageRange,
    required this.canResetQuota,
    required this.resetBusy,
    required this.onResetQuota,
  });

  final RemoteUsageProvider provider;
  final int nowMs;
  final RemoteResetUsageRange resetUsageRange;
  final bool canResetQuota;
  final bool resetBusy;
  final VoidCallback onResetQuota;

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
                _QuotaWindowRow(window: window, nowMs: nowMs),
                const SizedBox(height: 10),
              ],
            if (provider.resetCredits != null)
              _ResetCreditsRow(credits: provider.resetCredits!, nowMs: nowMs),
            if (canResetQuota &&
                (provider.resetCredits?.redeemableCount ?? 0) > 0 &&
                const {
                  'openai-codex',
                  'anthropic',
                  'stencil',
                }.contains(provider.provider))
              Align(
                alignment: Alignment.centerRight,
                child: TextButton.icon(
                  onPressed: resetBusy ? null : onResetQuota,
                  icon: const Icon(Icons.restart_alt_rounded, size: 18),
                  label: const Text('重置额度'),
                ),
              ),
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
                      nowMs: nowMs,
                      resetUsageRange: resetUsageRange,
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
  const _QuotaWindowRow({required this.window, required this.nowMs});

  final RemoteQuotaWindow window;
  final int nowMs;

  @override
  Widget build(BuildContext context) {
    final resetPassed =
        window.expired ||
        (window.resetsAt != null && window.resetsAt! <= nowMs);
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
            '快照额度可能已变化 · ${_resetDescription(window, nowMs)}',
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
                  '重置倒计时 ${_resetDescription(window, nowMs)}',
                  style: const TextStyle(color: Mocha.muted, fontSize: 10),
                ),
            ],
          ),
        ] else if (window.resetsAt != null)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: Text(
              '重置倒计时 ${_resetDescription(window, nowMs)}',
              style: const TextStyle(color: Mocha.muted, fontSize: 10),
            ),
          ),
      ],
    );
  }
}

class _AccountDetail extends StatelessWidget {
  const _AccountDetail({
    required this.account,
    required this.ordinal,
    required this.nowMs,
    required this.resetUsageRange,
  });

  final RemoteUsageAccount account;
  final int ordinal;
  final int nowMs;
  final RemoteResetUsageRange resetUsageRange;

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
            _AccountQuotaWindow(
              window: window,
              nowMs: nowMs,
              resetUsageRange: resetUsageRange,
            ),
            if (window.resetsAt != null &&
                !window.expired &&
                window.resetsAt! > nowMs)
              Padding(
                padding: const EdgeInsets.only(top: 2, bottom: 4),
                child: Text(
                  '重置倒计时 ${_resetDescription(window, nowMs)}',
                  style: const TextStyle(color: Mocha.muted, fontSize: 10),
                ),
              ),
          ],
      ],
    ),
  );
}

class _ResetCreditsRow extends StatelessWidget {
  const _ResetCreditsRow({required this.credits, required this.nowMs});

  final RemoteResetCredits credits;
  final int nowMs;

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
              '最早到期倒计时 ${_countdownDescription(credits.soonestExpiryAt!, nowMs)}',
              style: const TextStyle(color: Mocha.muted, fontSize: 10),
            ),
          ),
      ],
    ),
  );
}

class _AccountQuotaWindow extends StatelessWidget {
  const _AccountQuotaWindow({
    required this.window,
    required this.nowMs,
    required this.resetUsageRange,
  });

  final RemoteQuotaWindow window;
  final int nowMs;
  final RemoteResetUsageRange resetUsageRange;

  @override
  Widget build(BuildContext context) {
    final expired =
        window.expired ||
        (window.resetsAt != null && window.resetsAt! <= nowMs);
    final fraction = expired ? null : _usedFraction(window);
    return Padding(
      padding: const EdgeInsets.only(bottom: 3),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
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
                      ? '${_statusLabel(window.status)} · 已过重置时间'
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
          if (window.weeklyQuota)
            Padding(
              padding: const EdgeInsets.only(top: 3),
              child: Text(
                _resetUsageDescription(
                  window.resetUsageByRange[resetUsageRange],
                  resetUsageRange,
                ),
                style: const TextStyle(color: Mocha.muted, fontSize: 10),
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

String _resetUsageDescription(
  RemoteResetUsage? resetUsage,
  RemoteResetUsageRange range,
) {
  if (resetUsage == null) return '历史样本不足，暂无法估算';
  final rangeLabel = switch (range) {
    RemoteResetUsageRange.week => '近 7 天',
    RemoteResetUsageRange.month => '近 30 天',
    RemoteResetUsageRange.quarter => '近 3 个月',
    RemoteResetUsageRange.year => '近 1 年',
    RemoteResetUsageRange.all => '全部 · ${_usageDays(resetUsage.days)} 天',
  };
  final estimateLabel = resetUsage.cycles == 0
      ? '当前周期估算'
      : '${resetUsage.cycles} 期估算';
  return '$rangeLabel · $estimateLabel：'
      '日均消耗 ${_usagePercent(resetUsage.perDay)} 周额度/天 · '
      '利用率 ${_usagePercent(resetUsage.utilization)} · '
      '刷新时累计未用 ${_usagePercent(resetUsage.unusedAtResets)}';
}

String _usagePercent(double value) => '${(value * 100).round()}%';

String _usageDays(double value) {
  final decimals = value == value.roundToDouble()
      ? 0
      : value * 10 == (value * 10).roundToDouble()
      ? 1
      : 2;
  return value.toStringAsFixed(decimals);
}

String _resetDescription(RemoteQuotaWindow window, int nowMs) {
  final timestamp = window.resetsAt;
  if (timestamp != null) {
    return window.expired || timestamp <= nowMs
        ? '已过重置时间'
        : _countdownDescription(timestamp, nowMs);
  }
  return '时间未知';
}

String _countdownDescription(int deadlineMs, int nowMs) {
  final remainingSeconds = ((deadlineMs - nowMs + 999) ~/ 1000);
  if (remainingSeconds <= 0) return '已过期';
  final days = remainingSeconds ~/ Duration.secondsPerDay;
  final hours = (remainingSeconds ~/ Duration.secondsPerHour) % 24;
  final minutes = (remainingSeconds ~/ Duration.secondsPerMinute) % 60;
  final seconds = remainingSeconds % 60;
  if (days > 0) {
    return '$days天 ${hours.toString().padLeft(2, '0')}小时 '
        '${minutes.toString().padLeft(2, '0')}分 '
        '${seconds.toString().padLeft(2, '0')}秒';
  }
  if (remainingSeconds >= Duration.secondsPerHour) {
    return '${remainingSeconds ~/ Duration.secondsPerHour}小时 '
        '${minutes.toString().padLeft(2, '0')}分 '
        '${seconds.toString().padLeft(2, '0')}秒';
  }
  if (remainingSeconds >= Duration.secondsPerMinute) {
    return '${remainingSeconds ~/ Duration.secondsPerMinute}分 '
        '${seconds.toString().padLeft(2, '0')}秒';
  }
  return '$remainingSeconds秒';
}

String _quotaResetOptionDescription(RemoteQuotaResetOption option, int nowMs) {
  if (option.error != null) return '读取失败：${option.error}';
  if (option.redeemableCount > 0) {
    return [
      '可用 ${option.redeemableCount} 个 · 已保存 ${option.availableCount} 个',
      if (option.expiresAt != null)
        '最早到期 ${_countdownDescription(option.expiresAt!, nowMs)}',
    ].join(' · ');
  }
  return option.unavailableReason ?? '当前没有可用的重置额度';
}

String _quotaResetResultMessage(
  RemoteQuotaResetResult result,
  RemoteQuotaResetOption option,
) {
  if (result.ok) {
    return '已重置 ${option.label} 的配额，消耗 1 个重置额度。';
  }
  return switch (result.code) {
    'already_redeemed' => '该重置额度已被使用。',
    'no_credit' => '此账户已没有可用重置额度。',
    'nothing_to_reset' => '此账户当前没有受限配额，未消耗重置额度。',
    'plan_inactive' => '此账户的套餐当前未启用，未执行重置。',
    'reset_requires_login' => '此操作需要已登录的提供商账户。',
    'offer_changed' => '提供商的重置额度已变化，请刷新后重新确认。',
    'reset_in_progress' => '此账户已有重置请求正在处理。',
    'selection_expired' => '重置选项已过期，请刷新后重新选择。',
    'selection_unavailable' => '重置选项不可用，请重新读取用量。',
    'request_unconfirmed' ||
    'reset_unconfirmed' ||
    'network_error' ||
    'malformed_response' => '重置结果未确认；请刷新用量核对，不会自动重试。',
    _ => '重置未完成（${result.code}）。',
  };
}

String _quotaResetErrorMessage(Object error) {
  if (error is RemoteProtocolException) {
    return switch (error.code) {
      'owner_required' => '只有设备所有者可以重置本机配额。',
      'timeout' ||
      'request_timeout' ||
      'disconnected' => '未收到重置结果；请刷新用量核对，不会自动重试。',
      _ => '重置额度请求失败：${error.message}',
    };
  }
  return '重置额度请求失败；请刷新用量核对，不会自动重试。';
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
