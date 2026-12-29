import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../remote/app_state.dart';
import '../remote/models.dart';
import '../remote/remote_client.dart';
import 'models_dashboard.dart';
import 'report_components.dart';
import 'report_source_selector.dart';
import 'statistics_page.dart';
import 'token_throughput_panel.dart';
import 'theme.dart';
import 'usage_page.dart';

class UnifiedUsagePage extends StatefulWidget {
  const UnifiedUsagePage({required this.app, required this.active, super.key});

  final RemoteAppState app;
  final bool active;

  @override
  State<UnifiedUsagePage> createState() => _UnifiedUsagePageState();
}

class _UnifiedUsagePageState extends State<UnifiedUsagePage> {
  int _tab = 0;
  String? _sourceComputerId;
  String? _sourceInstanceId;
  RemoteDashboardRange _range = RemoteDashboardRange.day;
  RemoteDashboardReport? _dashboard;
  String? _dashboardSourceComputerId;
  String? _dashboardSourceInstanceId;
  RemoteDashboardRange? _dashboardRange;
  String? _loadingSourceComputerId;
  String? _loadingSourceInstanceId;
  RemoteDashboardRange? _loadingRange;
  String? _dashboardError;
  String? _dashboardErrorSourceComputerId;
  String? _dashboardErrorSourceInstanceId;
  RemoteDashboardRange? _dashboardErrorRange;
  bool _dashboardLoading = false;
  int _dashboardRequestVersion = 0;
  RemoteUsageReport? _usageReport;
  String? _usageSourceComputerId;
  String? _usageSourceInstanceId;
  String? _usageLoadingSourceComputerId;
  String? _usageLoadingSourceInstanceId;
  String? _usageError;
  String? _usageErrorSourceComputerId;
  String? _usageErrorSourceInstanceId;
  bool _usageLoading = false;
  int _usageRequestVersion = 0;
  RemoteSpotlightAgentScope _spotlightAgent = RemoteSpotlightAgentScope.all;
  RemoteClient? _observedClient;
  RemoteClient? _throughputCapabilityClient;
  String? _throughputCapabilityComputerId;
  String? _throughputCapabilityInstanceId;
  bool _throughputSupported = false;
  final Set<(RemoteClient, String, String)> _throughputBlockedHosts = {};

  @override
  void initState() {
    super.initState();
    widget.app.addListener(_onAppChanged);
    _observedClient = widget.app.client;
    if (widget.active) _scheduleSourceReconciliation();
  }

  @override
  void didUpdateWidget(covariant UnifiedUsagePage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!identical(oldWidget.app, widget.app)) {
      oldWidget.app.removeListener(_onAppChanged);
      widget.app.addListener(_onAppChanged);
      _observedClient = widget.app.client;
      _throughputBlockedHosts.clear();
      _clearThroughputCapability();
      _clearDashboard();
      _clearUsage();
    }
    if (widget.active) _scheduleSourceReconciliation();
  }

  void _onAppChanged() {
    if (!mounted) return;
    final client = widget.app.client;
    if (!identical(client, _observedClient)) {
      _observedClient = client;
      _throughputBlockedHosts.clear();
      setState(() {
        _clearDashboard();
        _clearThroughputCapability();
      });
    }
    if (widget.active) _scheduleSourceReconciliation();
  }

  void _setThroughputCapability(
    RemoteInstance source,
    RemoteClient client,
    bool supported,
  ) {
    if (identical(_throughputCapabilityClient, client) &&
        _throughputCapabilityComputerId == source.computerId &&
        _throughputCapabilityInstanceId == source.instanceId &&
        _throughputSupported == supported) {
      return;
    }
    _throughputCapabilityClient = client;
    _throughputCapabilityComputerId = source.computerId;
    _throughputCapabilityInstanceId = source.instanceId;
    _throughputSupported = supported;
  }

  void _clearThroughputCapability() {
    _throughputCapabilityClient = null;
    _throughputCapabilityComputerId = null;
    _throughputCapabilityInstanceId = null;
    _throughputSupported = false;
  }

  @override
  void dispose() {
    widget.app.removeListener(_onAppChanged);
    super.dispose();
  }

  List<RemoteInstance> get _sources => reportSourceComputers(
    widget.app.instances,
    widget.app.identityId,
    preferredComputerId: _sourceComputerId,
    preferredInstanceId: _sourceInstanceId,
  );

  RemoteInstance? get _source {
    final choices = _sources;
    return choices
            .where((item) => item.computerId == _sourceComputerId)
            .firstOrNull ??
        choices.firstOrNull;
  }

  void _scheduleSourceReconciliation() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !widget.active) return;
      final source = _source;
      if (source == null) {
        if (_sourceComputerId != null ||
            _sourceInstanceId != null ||
            _dashboard != null ||
            _dashboardError != null ||
            _dashboardLoading ||
            _usageReport != null ||
            _usageError != null ||
            _usageLoading) {
          _clearDashboard();
          _clearUsage();
          setState(() {
            _sourceComputerId = null;
            _sourceInstanceId = null;
            _clearThroughputCapability();
          });
        }
        return;
      }
      if (_sourceComputerId != source.computerId ||
          _sourceInstanceId != source.instanceId) {
        setState(() {
          _sourceComputerId = source.computerId;
          _sourceInstanceId = source.instanceId;
        });
        _clearDashboard();
        _clearUsage();
        _clearThroughputCapability();
      }
      if (_tab != 1) _ensureDashboard(source);
      if (_tab != 0) _ensureUsage(source);
    });
  }

  void _clearDashboard() {
    _dashboardRequestVersion++;
    _dashboard = null;
    _dashboardSourceComputerId = null;
    _dashboardSourceInstanceId = null;
    _dashboardRange = null;
    _loadingSourceComputerId = null;
    _loadingSourceInstanceId = null;
    _loadingRange = null;
    _dashboardError = null;
    _dashboardErrorSourceComputerId = null;
    _dashboardErrorSourceInstanceId = null;
    _dashboardErrorRange = null;
    _dashboardLoading = false;
  }

  void _clearUsage() {
    _usageRequestVersion++;
    _usageReport = null;
    _usageSourceComputerId = null;
    _usageSourceInstanceId = null;
    _usageLoadingSourceComputerId = null;
    _usageLoadingSourceInstanceId = null;
    _usageError = null;
    _usageErrorSourceComputerId = null;
    _usageErrorSourceInstanceId = null;
    _usageLoading = false;
  }

  bool _hasDashboard(RemoteInstance source) =>
      _dashboard != null &&
      _dashboardSourceComputerId == source.computerId &&
      _dashboardSourceInstanceId == source.instanceId &&
      _dashboardRange == _range;

  bool _isLoadingDashboard(RemoteInstance source) =>
      _dashboardLoading &&
      _loadingSourceComputerId == source.computerId &&
      _loadingSourceInstanceId == source.instanceId &&
      _loadingRange == _range;

  bool _failedForDashboard(RemoteInstance source) =>
      _dashboardError != null &&
      _dashboardErrorSourceComputerId == source.computerId &&
      _dashboardErrorSourceInstanceId == source.instanceId &&
      _dashboardErrorRange == _range;

  bool _hasUsage(RemoteInstance source) =>
      _usageReport != null &&
      _usageSourceComputerId == source.computerId &&
      _usageSourceInstanceId == source.instanceId;

  bool _isLoadingUsage(RemoteInstance source) =>
      _usageLoading &&
      _usageLoadingSourceComputerId == source.computerId &&
      _usageLoadingSourceInstanceId == source.instanceId;

  bool _failedForUsage(RemoteInstance source) =>
      _usageError != null &&
      _usageErrorSourceComputerId == source.computerId &&
      _usageErrorSourceInstanceId == source.instanceId;

  void _ensureDashboard(RemoteInstance? source) {
    if (!widget.active || _tab == 1 || source == null || !source.online) {
      return;
    }
    if (_hasDashboard(source) ||
        _isLoadingDashboard(source) ||
        _failedForDashboard(source)) {
      return;
    }
    unawaited(_loadDashboard(source));
  }

  void _ensureUsage(RemoteInstance? source) {
    if (!widget.active || _tab == 0 || source == null || !source.online) {
      return;
    }
    if (_hasUsage(source) ||
        _isLoadingUsage(source) ||
        _failedForUsage(source)) {
      return;
    }
    unawaited(_loadUsage(source));
  }

  void _selectSource(RemoteInstance source) {
    if (!source.online ||
        (source.computerId == _sourceComputerId &&
            source.instanceId == _sourceInstanceId)) {
      return;
    }
    setState(() {
      _sourceComputerId = source.computerId;
      _sourceInstanceId = source.instanceId;
      _clearDashboard();
      _clearUsage();
      _clearThroughputCapability();
    });
    if (widget.active && _tab != 1) unawaited(_loadDashboard(source));
    if (widget.active && _tab != 0) unawaited(_loadUsage(source));
  }

  void _selectRange(RemoteDashboardRange range) {
    if (_range == range) return;
    setState(() {
      _range = range;
      _clearDashboard();
    });
    if (widget.active && _tab != 1) _ensureDashboard(_source);
  }

  void _selectTab(int tab) {
    if (_tab == tab) return;
    setState(() => _tab = tab);
    if (tab != 1) _ensureDashboard(_source);
    if (tab != 0) _ensureUsage(_source);
  }

  void _selectSpotlightAgent(RemoteSpotlightAgentScope agent) {
    if (_spotlightAgent == agent) return;
    setState(() => _spotlightAgent = agent);
  }

  Future<void> _loadDashboard(RemoteInstance source) async {
    if (!source.online) return;
    final version = ++_dashboardRequestVersion;
    final range = _range;
    final client = widget.app.client;
    if (client?.isOpen != true) {
      if (!mounted || version != _dashboardRequestVersion) return;
      setState(() {
        _dashboard = null;
        _dashboardError = '手机当前未连接到 Relay，请恢复连接后重试。';
        _dashboardErrorSourceComputerId = source.computerId;
        _dashboardErrorSourceInstanceId = source.instanceId;
        _dashboardErrorRange = range;
        _dashboardLoading = false;
      });
      return;
    }
    setState(() {
      _dashboardLoading = true;
      _dashboardError = null;
      _dashboardErrorSourceComputerId = null;
      _dashboardErrorSourceInstanceId = null;
      _dashboardErrorRange = null;
      _loadingSourceComputerId = source.computerId;
      _loadingSourceInstanceId = source.instanceId;
      _loadingRange = range;
    });
    try {
      final report = await client!.fetchDashboard(
        source.computerId,
        source.instanceId,
        range: range,
      );
      if (!mounted || version != _dashboardRequestVersion) return;
      if (!identical(widget.app.client, client)) {
        setState(() {
          _dashboardLoading = false;
          _dashboardError = '连接已变化，请刷新后重试。';
          _dashboardErrorSourceComputerId = source.computerId;
          _dashboardErrorSourceInstanceId = source.instanceId;
          _dashboardErrorRange = range;
        });
        return;
      }
      setState(() {
        _dashboard = report;
        _dashboardSourceComputerId = source.computerId;
        _dashboardSourceInstanceId = source.instanceId;
        _dashboardRange = range;
        _dashboardLoading = false;
        _dashboardError = null;
        _setThroughputCapability(source, client, report.supportsThroughput);
      });
    } catch (error) {
      if (!mounted || version != _dashboardRequestVersion) return;
      setState(() {
        _dashboardLoading = false;
        _dashboardError = _errorMessage(error);
        _dashboardErrorSourceComputerId = source.computerId;
        _dashboardErrorSourceInstanceId = source.instanceId;
        _dashboardErrorRange = range;
      });
    }
  }

  Future<void> _loadUsage(RemoteInstance source, {bool refresh = false}) async {
    if (!source.online) return;
    final version = ++_usageRequestVersion;
    final client = widget.app.client;
    if (client?.isOpen != true) {
      if (!mounted || version != _usageRequestVersion) return;
      setState(() {
        _usageReport = null;
        _usageError = '手机当前未连接到 Relay，请恢复连接后重试。';
        _usageErrorSourceComputerId = source.computerId;
        _usageErrorSourceInstanceId = source.instanceId;
        _usageLoading = false;
      });
      return;
    }
    setState(() {
      _usageLoading = true;
      _usageError = null;
      _usageErrorSourceComputerId = null;
      _usageErrorSourceInstanceId = null;
      _usageLoadingSourceComputerId = source.computerId;
      _usageLoadingSourceInstanceId = source.instanceId;
    });
    try {
      final report = await client!.fetchUsage(
        source.computerId,
        source.instanceId,
        refresh: refresh,
      );
      if (!mounted || version != _usageRequestVersion) return;
      if (!identical(widget.app.client, client)) {
        setState(() {
          _usageLoading = false;
          _usageError = '连接已变化，请刷新后重试。';
          _usageErrorSourceComputerId = source.computerId;
          _usageErrorSourceInstanceId = source.instanceId;
        });
        return;
      }
      setState(() {
        _usageReport = report;
        _usageSourceComputerId = source.computerId;
        _usageSourceInstanceId = source.instanceId;
        _usageLoading = false;
        _usageError = null;
      });
    } catch (error) {
      if (!mounted || version != _usageRequestVersion) return;
      setState(() {
        _usageLoading = false;
        _usageError = _errorMessage(error);
        _usageErrorSourceComputerId = source.computerId;
        _usageErrorSourceInstanceId = source.instanceId;
      });
    }
  }

  Future<void> _refreshUsage() async {
    final source = _source;
    if (source != null) await _loadUsage(source, refresh: true);
  }

  Future<void> _refresh() async {
    await widget.app.refreshInstances();
    if (!mounted) return;
    final source = _source;
    if (source == null) {
      setState(() {
        _sourceComputerId = null;
        _sourceInstanceId = null;
        _clearDashboard();
        _clearUsage();
        _clearThroughputCapability();
      });
      return;
    }
    if (source.computerId != _sourceComputerId ||
        source.instanceId != _sourceInstanceId) {
      setState(() {
        _sourceComputerId = source.computerId;
        _sourceInstanceId = source.instanceId;
        _clearDashboard();
        _clearUsage();
        _clearThroughputCapability();
      });
    }
    switch (_tab) {
      case 0:
        await _loadDashboard(source);
      case 1:
        await _loadUsage(source, refresh: true);
      case 2:
        await Future.wait([
          _loadDashboard(source),
          _loadUsage(source, refresh: true),
        ]);
    }
  }

  Widget _dashboardContent(Widget content) {
    final source = _source;
    final report = source != null && _hasDashboard(source) ? _dashboard : null;
    if (source == null) return const SizedBox.shrink();
    if (_dashboardError != null) {
      return ReportErrorCard(
        message: _dashboardError!,
        onRetry: () => unawaited(_loadDashboard(source)),
      );
    }
    if (_dashboardLoading && report == null) {
      return const Card(
        child: Padding(
          padding: EdgeInsets.all(22),
          child: Center(child: CircularProgressIndicator()),
        ),
      );
    }
    if (report == null) {
      return const Card(
        child: Padding(
          padding: EdgeInsets.all(16),
          child: Text('等待报表加载。', style: TextStyle(color: Mocha.muted)),
        ),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (_dashboardLoading) ...[
          const LinearProgressIndicator(minHeight: 2),
          const SizedBox(height: 10),
        ],
        if (report.truncated) ...[
          const Card(
            child: Padding(
              padding: EdgeInsets.symmetric(horizontal: 14, vertical: 11),
              child: Row(
                children: [
                  Icon(
                    Icons.info_outline_rounded,
                    color: Mocha.yellow,
                    size: 18,
                  ),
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
          ),
          const SizedBox(height: 10),
        ],
        content,
      ],
    );
  }

  Widget _usageActivityContent() {
    final source = _source;
    if (source == null) return const SizedBox.shrink();
    final report = _hasUsage(source) ? _usageReport : null;
    if (_failedForUsage(source)) {
      return ReportErrorCard(
        message: _usageError!,
        onRetry: () => unawaited(_loadUsage(source, refresh: true)),
      );
    }
    if (_usageLoading && report == null) {
      return const Card(
        child: Padding(
          padding: EdgeInsets.all(22),
          child: Center(child: CircularProgressIndicator()),
        ),
      );
    }
    if (report == null) {
      return const Card(
        child: Padding(
          padding: EdgeInsets.all(16),
          child: Text('等待活动报表加载。', style: TextStyle(color: Mocha.muted)),
        ),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (_usageLoading) ...[
          const LinearProgressIndicator(minHeight: 2),
          const SizedBox(height: 10),
        ],
        UsageActivityPanel(report: report),
      ],
    );
  }

  Widget _overviewContent(RemoteDashboardReport? dashboardReport) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _dashboardContent(
          dashboardReport == null
              ? const SizedBox.shrink()
              : StatisticsPage(
                  report: dashboardReport,
                  selectedAgent: _spotlightAgent,
                  onAgentChanged: _selectSpotlightAgent,
                ),
        ),
        const SizedBox(height: 12),
        _usageActivityContent(),
      ],
    );
  }

  Widget _throughputContent() {
    final source = _source;
    final client = widget.app.client;
    if (source == null ||
        client == null ||
        !identical(client, _throughputCapabilityClient) ||
        _throughputCapabilityComputerId != source.computerId ||
        _throughputCapabilityInstanceId != source.instanceId ||
        !_throughputSupported) {
      return const SizedBox.shrink();
    }
    return TokenThroughputPanel(
      key: ValueKey((client, source.computerId, source.instanceId)),
      client: client,
      source: source,
      active: widget.active && _tab == 0,
      blocked: _throughputBlockedHosts.contains((
        client,
        source.computerId,
        source.instanceId,
      )),
      onUnsupported: () {
        _throughputBlockedHosts.add((
          client,
          source.computerId,
          source.instanceId,
        ));
      },
    );
  }

  Widget _modelsContent(RemoteDashboardReport? dashboardReport) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _throughputContent(),
        if (_throughputSupported &&
            _throughputCapabilityComputerId == _source?.computerId &&
            _throughputCapabilityInstanceId == _source?.instanceId)
          const SizedBox(height: 12),
        _dashboardContent(
          dashboardReport == null
              ? const SizedBox.shrink()
              : ModelsDashboard(report: dashboardReport),
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final source = _source;
    final dashboardReport = source != null && _hasDashboard(source)
        ? _dashboard
        : null;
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
                onPressed: source?.online == true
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
                    selectedComputerId: source?.computerId,
                    preferredInstanceId: source?.instanceId,
                    onSelected: _selectSource,
                  ),
                  const SizedBox(height: 12),
                  SegmentedButton<int>(
                    segments: const [
                      ButtonSegment(
                        value: 0,
                        label: Text('模型'),
                        icon: Icon(Icons.auto_awesome_outlined),
                      ),
                      ButtonSegment(
                        value: 1,
                        label: Text('额度'),
                        icon: Icon(Icons.account_balance_wallet_outlined),
                      ),
                      ButtonSegment(
                        value: 2,
                        label: Text('总览'),
                        icon: Icon(Icons.bar_chart_rounded),
                      ),
                    ],
                    selected: {_tab},
                    onSelectionChanged: (value) => _selectTab(value.first),
                    style: ButtonStyle(
                      backgroundColor: WidgetStateProperty.resolveWith(
                        (states) => states.contains(WidgetState.selected)
                            ? Mocha.mauve.withValues(alpha: .2)
                            : Mocha.mantle,
                      ),
                      foregroundColor: WidgetStateProperty.resolveWith(
                        (states) => states.contains(WidgetState.selected)
                            ? Mocha.mauve
                            : Mocha.muted,
                      ),
                      side: WidgetStateProperty.all(
                        const BorderSide(color: Mocha.overlay),
                      ),
                    ),
                  ),
                  if (_tab != 1) ...[
                    const SizedBox(height: 10),
                    ReportRangePicker(value: _range, onChanged: _selectRange),
                  ],
                  const SizedBox(height: 12),
                  Stack(
                    children: [
                      Offstage(
                        offstage: _tab != 0,
                        child: TickerMode(
                          enabled: _tab == 0,
                          child: _modelsContent(dashboardReport),
                        ),
                      ),
                      Offstage(
                        offstage: _tab != 1,
                        child: TickerMode(
                          enabled: _tab == 1,
                          child: QuotaTab(
                            app: widget.app,
                            active: widget.active && _tab == 1,
                            source: source,
                            report: source != null && _hasUsage(source)
                                ? _usageReport
                                : null,
                            loading: _usageLoading,
                            error: source != null && _failedForUsage(source)
                                ? _usageError
                                : null,
                            onRefreshUsage: _refreshUsage,
                          ),
                        ),
                      ),
                      Offstage(
                        offstage: _tab != 2,
                        child: TickerMode(
                          enabled: _tab == 2,
                          child: _overviewContent(dashboardReport),
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

String _errorMessage(Object error) {
  final text = error.toString();
  return text.startsWith('Exception: ') ? text.substring(11) : text;
}
