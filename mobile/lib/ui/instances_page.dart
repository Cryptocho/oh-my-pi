import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../remote/app_state.dart';
import '../remote/models.dart';
import 'remote_status.dart';
import 'session_page.dart';
import 'terminal_title.dart';
import 'theme.dart';

class InstancesPage extends StatefulWidget {
  const InstancesPage({required this.app, super.key});

  final RemoteAppState app;

  @override
  State<InstancesPage> createState() => _InstancesPageState();
}

class _InstancesPageState extends State<InstancesPage> {
  String _filter = '全部';
  final Map<String, List<String>> _instanceOrders = {};
  final Set<String> _loadingInstanceOrders = {};

  @override
  void didUpdateWidget(covariant InstancesPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.app != widget.app) {
      _instanceOrders.clear();
      _loadingInstanceOrders.clear();
    }
  }

  void _loadInstanceOrder(String computerId) {
    if (_instanceOrders.containsKey(computerId) ||
        !_loadingInstanceOrders.add(computerId)) {
      return;
    }
    final app = widget.app;
    unawaited(() async {
      try {
        final order = await app.loadInstanceOrder(computerId);
        if (!mounted || widget.app != app) return;
        setState(() => _instanceOrders[computerId] = order);
      } catch (_) {
        if (!mounted || widget.app != app) return;
        setState(() => _instanceOrders[computerId] = const []);
      } finally {
        if (mounted && widget.app == app) {
          _loadingInstanceOrders.remove(computerId);
        }
      }
    }());
  }

  List<RemoteInstance> _applyInstanceOrder(
    List<RemoteInstance> instances,
    List<String> order,
  ) {
    final byId = {
      for (final instance in instances) instance.instanceId: instance,
    };
    final ordered = <RemoteInstance>[];
    for (final instanceId in order) {
      final instance = byId.remove(instanceId);
      if (instance != null) ordered.add(instance);
    }
    for (final instance in instances) {
      final remaining = byId.remove(instance.instanceId);
      if (remaining != null) ordered.add(remaining);
    }
    return ordered;
  }

  void _reorderInstances(
    String computerId,
    List<RemoteInstance> instances,
    int oldIndex,
    int newIndex,
  ) {
    if (oldIndex == newIndex ||
        oldIndex < 0 ||
        oldIndex >= instances.length ||
        newIndex < 0 ||
        newIndex >= instances.length) {
      return;
    }
    final reordered = [...instances];
    final moved = reordered.removeAt(oldIndex);
    reordered.insert(newIndex, moved);
    final order = reordered
        .map((instance) => instance.instanceId)
        .toList(growable: false);
    setState(() => _instanceOrders[computerId] = order);
    unawaited(
      widget.app.saveInstanceOrder(computerId, order).catchError((_) {}),
    );
  }

  @override
  Widget build(BuildContext context) {
    final app = widget.app;
    final approvals = app.launchRequests
        .where((request) => request.canDecide(app.identityId))
        .toList();
    final requestStatus = app.launchRequests
        .where((request) => !request.canDecide(app.identityId))
        .take(3)
        .toList();
    final owners = app.instances.map((item) => item.ownerName).toSet().toList()
      ..sort();
    final filtered =
        app.instances
            .where(
              (instance) =>
                  _filter == '全部' ||
                  (_filter == '我的'
                      ? instance.ownerId == app.identityId
                      : instance.ownerName == _filter),
            )
            .toList()
          ..sort((a, b) {
            final wait = (b.status.state == InstanceState.waiting ? 1 : 0)
                .compareTo(a.status.state == InstanceState.waiting ? 1 : 0);
            if (wait != 0) return wait;
            return a.computerLabel.compareTo(b.computerLabel);
          });
    final grouped = <String, List<RemoteInstance>>{};
    for (final instance in filtered) {
      grouped
          .putIfAbsent(
            '${instance.ownerName}\u0000${instance.computerId}',
            () => [],
          )
          .add(instance);
    }

    return RefreshIndicator(
      onRefresh: () async {
        await Future.wait([app.refreshInstances(), app.refreshLaunchers()]);
      },
      child: CustomScrollView(
        physics: const AlwaysScrollableScrollPhysics(),
        slivers: [
          SliverAppBar(
            pinned: true,
            title: const Text('实例'),
            actions: [
              IconButton(
                tooltip: '新建实例',
                onPressed: () => _showCreateSession(context, app),
                icon: const Icon(Icons.add_rounded),
              ),
              IconButton(
                tooltip: '刷新实例与电脑',
                onPressed: () async {
                  await Future.wait([
                    app.refreshInstances(),
                    app.refreshLaunchers(),
                  ]);
                },
                icon: const Icon(Icons.refresh_rounded),
              ),
            ],
          ),
          SliverToBoxAdapter(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 10),
              child: SegmentedButton<String>(
                segments: [
                  const ButtonSegment(value: '全部', label: Text('全部')),
                  const ButtonSegment(value: '我的', label: Text('我的')),
                  ...owners
                      .where((owner) => owner != app.displayName)
                      .map(
                        (owner) => ButtonSegment(
                          value: owner,
                          label: Text(owner, overflow: TextOverflow.ellipsis),
                        ),
                      ),
                ],
                selected: {_filter},
                onSelectionChanged: (selected) =>
                    setState(() => _filter = selected.first),
                showSelectedIcon: false,
              ),
            ),
          ),
          if (approvals.isNotEmpty)
            SliverPadding(
              padding: const EdgeInsets.fromLTRB(16, 2, 16, 8),
              sliver: SliverList.separated(
                itemCount: approvals.length,
                itemBuilder: (context, index) =>
                    _LaunchApprovalCard(request: approvals[index], app: app),
                separatorBuilder: (_, _) => const SizedBox(height: 9),
              ),
            ),
          if (requestStatus.isNotEmpty)
            SliverPadding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 10),
              sliver: SliverList.separated(
                itemCount: requestStatus.length,
                itemBuilder: (context, index) =>
                    _LaunchStatusCard(request: requestStatus[index], app: app),
                separatorBuilder: (_, _) => const SizedBox(height: 8),
              ),
            ),
          if (filtered.isEmpty)
            SliverFillRemaining(
              hasScrollBody: false,
              child: _EmptyInstances(
                loading:
                    app.connecting ||
                    (app.client?.isOpen == true && !app.instancesLoaded),
                app: app,
                onCreate: () => _showCreateSession(context, app),
              ),
            )
          else
            ...grouped.entries.map((entry) {
              final groupInstances = entry.value;
              final first = groupInstances.first;
              _loadInstanceOrder(first.computerId);
              final storedOrder = _instanceOrders[first.computerId];
              final orderedInstances = storedOrder == null
                  ? groupInstances
                  : _applyInstanceOrder(groupInstances, storedOrder);
              return SliverPadding(
                padding: const EdgeInsets.fromLTRB(16, 6, 16, 10),
                sliver: SliverMainAxisGroup(
                  slivers: [
                    SliverToBoxAdapter(
                      child: _ComputerHeading(instance: first),
                    ),
                    SliverReorderableList(
                      itemCount: orderedInstances.length,
                      onReorderItem: (oldIndex, newIndex) => _reorderInstances(
                        first.computerId,
                        orderedInstances,
                        oldIndex,
                        newIndex,
                      ),
                      itemBuilder: (context, index) {
                        final instance = orderedInstances[index];
                        final card = _InstanceCard(
                          instance: instance,
                          connectionActive: app.client?.isOpen == true,
                          onTap: () => Navigator.of(context).push<void>(
                            MaterialPageRoute(
                              builder: (_) => SessionPage(
                                app: app,
                                instance: instance,
                                initialSessionId: instance.status.sessionId,
                              ),
                            ),
                          ),
                        );
                        return Padding(
                          key: ValueKey(instance.instanceId),
                          padding: EdgeInsets.only(
                            bottom: index == orderedInstances.length - 1
                                ? 0
                                : 10,
                          ),
                          child: storedOrder == null
                              ? card
                              : ReorderableDelayedDragStartListener(
                                  index: index,
                                  child: card,
                                ),
                        );
                      },
                    ),
                  ],
                ),
              );
            }),
        ],
      ),
    );
  }
}

Future<void> _showCreateSession(
  BuildContext context,
  RemoteAppState app,
) async {
  final submitted = await showModalBottomSheet<({bool owner, String computer})>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    showDragHandle: true,
    builder: (_) => _CreateSessionSheet(app: app),
  );
  if (!context.mounted || submitted == null) return;
  ScaffoldMessenger.of(context).showSnackBar(
    SnackBar(
      content: Text(
        submitted.owner
            ? '已向 ${submitted.computer} 发送新建实例请求'
            : '已请求 ${submitted.computer} 的所有者批准',
      ),
    ),
  );
}

class _ComputerHeading extends StatelessWidget {
  const _ComputerHeading({required this.instance});
  final RemoteInstance instance;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.fromLTRB(2, 6, 2, 9),
    child: Row(
      children: [
        Icon(
          Icons.computer_rounded,
          size: 18,
          color: instance.online ? Mocha.blue : Mocha.muted,
        ),
        const SizedBox(width: 9),
        Expanded(
          child: Text(
            instance.computerLabel,
            style: Theme.of(context).textTheme.titleSmall,
          ),
        ),
        Text(
          instance.ownerName,
          style: const TextStyle(color: Mocha.muted, fontSize: 12),
        ),
      ],
    ),
  );
}

class _InstanceCard extends StatelessWidget {
  const _InstanceCard({
    required this.instance,
    required this.connectionActive,
    required this.onTap,
  });

  final RemoteInstance instance;
  final bool connectionActive;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final status = instance.status;
    final color = !connectionActive
        ? Mocha.yellow
        : !instance.online
        ? Mocha.muted
        : switch (status.state) {
            InstanceState.working => Mocha.blue,
            InstanceState.waiting => Mocha.yellow,
            InstanceState.idle => Mocha.green,
          };
    final label = !connectionActive
        ? '连接中断'
        : !instance.online
        ? '离线'
        : switch (status.state) {
            InstanceState.working => '工作中',
            InstanceState.waiting => '等待回答',
            InstanceState.idle => '空闲',
          };
    final progress = status.contextLimit == null || status.contextLimit! <= 0
        ? null
        : (status.contextUsed ?? 0) / status.contextLimit!;

    return Card(
      child: InkWell(
        borderRadius: BorderRadius.circular(18),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 15, 12, 14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              TerminalTitle(
                status: status,
                live: connectionActive && instance.online,
              ),
              const SizedBox(height: 7),
              Row(
                children: [
                  Expanded(
                    child: Text(
                      status.project,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(color: Mocha.muted),
                    ),
                  ),
                  _StateBadge(text: label, color: color),
                  const SizedBox(width: 2),
                  const Icon(Icons.chevron_right_rounded, color: Mocha.muted),
                ],
              ),
              if (progress != null) ...[
                const SizedBox(height: 12),
                ClipRRect(
                  borderRadius: BorderRadius.circular(99),
                  child: LinearProgressIndicator(
                    minHeight: 4,
                    value: progress.clamp(0, 1),
                    backgroundColor: Mocha.overlay,
                    color: Mocha.mauve,
                  ),
                ),
              ],
              const SizedBox(height: 12),
              Wrap(
                spacing: 12,
                runSpacing: 7,
                children: [
                  if (status.model case final model?)
                    _Metadata(icon: RemoteGlyphs.model, text: model),
                  if (status.effort case final effort?)
                    _Metadata(icon: RemoteGlyphs.controls, text: effort),
                  if (status.elapsedMs case final elapsed?)
                    _Metadata(icon: RemoteGlyphs.time, text: _elapsed(elapsed)),
                  if (progress != null)
                    _Metadata(
                      icon: RemoteGlyphs.context,
                      text:
                          '${_compact(status.contextUsed ?? 0)} / ${_compact(status.contextLimit!)}',
                    ),
                  if (status.tokenRate case final rate?)
                    _Metadata(
                      icon: RemoteGlyphs.throughput,
                      text: '${rate.toStringAsFixed(1)} tok/s',
                    ),
                  if ((status.subagentCount ?? 0) > 0)
                    _Metadata(
                      icon: RemoteGlyphs.agents,
                      text: '${status.subagentCount} 个子 Agent',
                    ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _StateBadge extends StatelessWidget {
  const _StateBadge({required this.text, required this.color});
  final String text;
  final Color color;

  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 5),
    decoration: BoxDecoration(
      color: color.withValues(alpha: .13),
      borderRadius: BorderRadius.circular(100),
    ),
    child: Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Container(
          width: 6,
          height: 6,
          decoration: BoxDecoration(color: color, shape: BoxShape.circle),
        ),
        const SizedBox(width: 6),
        Text(text, style: TextStyle(color: color, fontSize: 11)),
      ],
    ),
  );
}

class _Metadata extends StatelessWidget {
  const _Metadata({required this.icon, required this.text});
  final IconData icon;
  final String text;

  @override
  Widget build(BuildContext context) => Row(
    mainAxisSize: MainAxisSize.min,
    children: [
      Icon(icon, size: 14, color: Mocha.muted),
      const SizedBox(width: 4),
      Flexible(
        child: Text(
          text,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: terminalTypeface.copyWith(color: Mocha.muted, fontSize: 12),
        ),
      ),
    ],
  );
}

class _EmptyInstances extends StatelessWidget {
  const _EmptyInstances({
    required this.loading,
    required this.app,
    required this.onCreate,
  });

  final bool loading;
  final RemoteAppState app;
  final VoidCallback onCreate;

  @override
  Widget build(BuildContext context) {
    final connected = app.client?.isOpen == true;
    final foundLauncher = app.launchers.isNotEmpty;
    final heading = loading
        ? '正在同步实例…'
        : foundLauncher
        ? '电脑已就绪，还没有会话'
        : connected
        ? '暂未发现可用电脑'
        : '电脑连接不可用';
    final detail = loading
        ? '会话和可新建会话的电脑正在同步。'
        : foundLauncher
        ? ''
        : connected
        ? '请在电脑运行 `omp privilege` 并保持 OMP Remote 在线。'
        : '连接恢复后可查看电脑状态并创建会话。';
    return Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              loading
                  ? Icons.sync_rounded
                  : foundLauncher
                  ? Icons.rocket_launch_outlined
                  : Icons.laptop_chromebook_outlined,
              size: 44,
              color: foundLauncher ? Mocha.blue : Mocha.muted,
            ),
            const SizedBox(height: 14),
            Text(heading, style: Theme.of(context).textTheme.titleMedium),
            if (detail.isNotEmpty) ...[
              const SizedBox(height: 8),
              Text(
                detail,
                textAlign: TextAlign.center,
                style: const TextStyle(color: Mocha.muted, height: 1.4),
              ),
            ],
            const SizedBox(height: 18),
            FilledButton.icon(
              onPressed: onCreate,
              icon: const Icon(Icons.add_rounded),
              label: const Text('新建实例'),
            ),
          ],
        ),
      ),
    );
  }
}

class _CreateSessionSheet extends StatefulWidget {
  const _CreateSessionSheet({required this.app});

  final RemoteAppState app;

  @override
  State<_CreateSessionSheet> createState() => _CreateSessionSheetState();
}

class _CreateSessionSheetState extends State<_CreateSessionSheet> {
  String? _computerId;
  String? _projectId;
  String? _model;
  String? _effort;
  String? _error;
  bool _submitting = false;

  @override
  Widget build(BuildContext context) {
    final app = widget.app;
    final bottomInset = MediaQuery.viewInsetsOf(context).bottom;

    return AnimatedBuilder(
      animation: app,
      builder: (context, _) {
        final currentComputers = app.launchers;
        final currentComputer = currentComputers
            .where((item) => item.computerId == _computerId)
            .firstOrNull;
        final activeComputer = currentComputer ?? currentComputers.firstOrNull;
        final activeProjects = activeComputer?.projects ?? const [];
        final selectedProjectId =
            activeProjects.any((project) => project.projectId == _projectId)
            ? _projectId
            : activeProjects.firstOrNull?.projectId;
        final selectedProject = activeProjects
            .where((project) => project.projectId == selectedProjectId)
            .firstOrNull;
        final activeModels = selectedProject?.models ?? const <String>[];
        final selectedModel = activeModels.contains(_model) ? _model : null;
        final activeEfforts = selectedModel == null
            ? const <String>[]
            : selectedProject?.effortsByModel[selectedModel] ??
                  const <String>[];
        final selectedEffort = activeEfforts.contains(_effort) ? _effort : null;
        return Padding(
          padding: EdgeInsets.only(bottom: bottomInset),
          child: SafeArea(
            top: false,
            child: SingleChildScrollView(
              padding: const EdgeInsets.fromLTRB(20, 8, 20, 20),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text('新建实例', style: Theme.of(context).textTheme.titleLarge),
                  const SizedBox(height: 5),
                  const Text(
                    '在所选电脑后台运行 OMP。',
                    style: TextStyle(color: Mocha.muted, height: 1.35),
                  ),
                  const SizedBox(height: 18),
                  if (currentComputers.isEmpty) ...[
                    _LauncherUnavailable(
                      loading: !app.launchersLoaded,
                      connected: app.client?.isOpen == true,
                    ),
                    const SizedBox(height: 12),
                    OutlinedButton.icon(
                      onPressed: _submitting ? null : app.refreshLaunchers,
                      icon: const Icon(Icons.refresh_rounded),
                      label: const Text('重新查找电脑'),
                    ),
                  ] else ...[
                    DropdownButtonFormField<String>(
                      isExpanded: true,
                      initialValue: activeComputer?.computerId,
                      decoration: const InputDecoration(
                        labelText: '电脑',
                        prefixIcon: Icon(Icons.computer_rounded),
                      ),
                      items: currentComputers
                          .map(
                            (item) => DropdownMenuItem(
                              value: item.computerId,
                              child: Text(
                                item.ownerId == app.identityId
                                    ? item.label
                                    : '${item.label} · ${item.ownerName}',
                                overflow: TextOverflow.ellipsis,
                              ),
                            ),
                          )
                          .toList(),
                      onChanged: _submitting
                          ? null
                          : (value) => setState(() {
                              _computerId = value;
                              _projectId = null;
                              _model = null;
                              _effort = null;
                              _error = null;
                            }),
                    ),
                    const SizedBox(height: 13),
                    if (activeProjects.isEmpty)
                      const _LauncherUnavailable(
                        loading: false,
                        connected: true,
                        message: '这台电脑当前没有可选项目。',
                      )
                    else
                      DropdownButtonFormField<String>(
                        key: ValueKey(
                          'project-${activeComputer?.computerId}-$selectedProjectId',
                        ),
                        isExpanded: true,
                        initialValue: selectedProjectId,
                        decoration: const InputDecoration(
                          labelText: '项目目录',
                          prefixIcon: Icon(Icons.folder_open_rounded),
                        ),
                        items: activeProjects
                            .map(
                              (item) => DropdownMenuItem(
                                value: item.projectId,
                                child: Text(
                                  item.label,
                                  overflow: TextOverflow.ellipsis,
                                ),
                              ),
                            )
                            .toList(),
                        onChanged: _submitting
                            ? null
                            : (value) => setState(() {
                                _projectId = value;
                                _model = null;
                                _effort = null;
                                _error = null;
                              }),
                      ),
                    const SizedBox(height: 13),
                    DropdownButtonFormField<String>(
                      isExpanded: true,
                      initialValue: selectedModel ?? '',
                      decoration: const InputDecoration(
                        labelText: '模型',
                        prefixIcon: Icon(RemoteGlyphs.model),
                      ),
                      items: [
                        const DropdownMenuItem(
                          value: '',
                          child: Text('使用电脑默认模型'),
                        ),
                        ...activeModels.map(
                          (value) => DropdownMenuItem(
                            value: value,
                            child: Text(value, overflow: TextOverflow.ellipsis),
                          ),
                        ),
                      ],
                      onChanged: _submitting
                          ? null
                          : (value) => setState(() {
                              _model = value == null || value.isEmpty
                                  ? null
                                  : value;
                              _effort = null;
                              _error = null;
                            }),
                    ),
                    const SizedBox(height: 13),
                    DropdownButtonFormField<String>(
                      isExpanded: true,
                      initialValue: selectedEffort ?? '',
                      decoration: const InputDecoration(
                        labelText: '推理强度',
                        prefixIcon: Icon(RemoteGlyphs.controls),
                      ),
                      items: [
                        const DropdownMenuItem(
                          value: '',
                          child: Text('使用电脑默认强度'),
                        ),
                        ...activeEfforts.map(
                          (value) => DropdownMenuItem(
                            value: value,
                            child: Text(value),
                          ),
                        ),
                      ],
                      onChanged: _submitting || selectedModel == null
                          ? null
                          : (value) => setState(() {
                              _effort = value == null || value.isEmpty
                                  ? null
                                  : value;
                              _error = null;
                            }),
                    ),
                    if (_model == null) ...[
                      const SizedBox(height: 5),
                      const Text(
                        '先选模型，再选推理强度。',
                        style: TextStyle(color: Mocha.muted, fontSize: 12),
                      ),
                    ],
                    if (_error != null) ...[
                      const SizedBox(height: 12),
                      Text(_error!, style: const TextStyle(color: Mocha.red)),
                    ],
                    const SizedBox(height: 18),
                    SizedBox(
                      width: double.infinity,
                      child: FilledButton.icon(
                        onPressed:
                            _submitting ||
                                activeComputer == null ||
                                activeProjects.isEmpty ||
                                app.client?.isOpen != true
                            ? null
                            : () => _submit(
                                activeComputer,
                                selectedProjectId!,
                                model: selectedModel,
                                effort: selectedEffort,
                              ),
                        icon: const Icon(Icons.rocket_launch_rounded),
                        label: Text(
                          activeComputer?.ownerId == app.identityId
                              ? '创建实例'
                              : '请求所有者批准',
                        ),
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ),
        );
      },
    );
  }

  void _submit(
    LauncherPresence computer,
    String projectId, {
    required String? model,
    required String? effort,
  }) {
    setState(() {
      _submitting = true;
      _error = null;
    });
    try {
      widget.app.requestLaunch(
        computerId: computer.computerId,
        projectId: projectId,
        model: model,
        effort: effort,
      );
      Navigator.of(context).pop((
        owner: computer.ownerId == widget.app.identityId,
        computer: computer.label,
      ));
    } catch (error) {
      setState(() {
        _submitting = false;
        _error = '$error';
      });
    }
  }
}

class _LauncherUnavailable extends StatelessWidget {
  const _LauncherUnavailable({
    required this.loading,
    required this.connected,
    this.message,
  });

  final bool loading;
  final bool connected;
  final String? message;

  @override
  Widget build(BuildContext context) {
    final text =
        message ??
        (loading
            ? '正在查找可新建会话的电脑…'
            : connected
            ? '没有在线的 launcher。请在电脑执行 `omp privilege` 并保持 Remote 在线。'
            : '连接已断开，暂时无法请求新建会话。');
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: Mocha.surface,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: Mocha.overlay),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(
            loading ? Icons.sync_rounded : Icons.cloud_off_rounded,
            size: 19,
            color: loading ? Mocha.yellow : Mocha.muted,
          ),
          const SizedBox(width: 10),
          Expanded(child: Text(text, style: const TextStyle(height: 1.35))),
        ],
      ),
    );
  }
}

class _LaunchApprovalCard extends StatelessWidget {
  const _LaunchApprovalCard({required this.request, required this.app});

  final RemoteLaunchRequest request;
  final RemoteAppState app;

  @override
  Widget build(BuildContext context) => Card(
    child: Padding(
      padding: const EdgeInsets.fromLTRB(15, 13, 15, 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              const Icon(
                Icons.verified_user_outlined,
                size: 19,
                color: Mocha.yellow,
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  '新建实例请求',
                  style: Theme.of(context).textTheme.titleSmall,
                ),
              ),
              Text(
                '待审批',
                style: const TextStyle(color: Mocha.yellow, fontSize: 12),
              ),
            ],
          ),
          const SizedBox(height: 8),
          Text(
            '${request.requesterName ?? '其他用户'} · ${request.computerLabel ?? request.computerId}',
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
          ),
          const SizedBox(height: 3),
          Text(
            request.projectLabel ?? request.projectId,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          const SizedBox(height: 3),
          Text(
            '${request.model ?? '电脑默认模型'} · ${request.effort ?? '默认强度'}',
            style: const TextStyle(color: Mocha.muted, fontSize: 12),
          ),
          const SizedBox(height: 6),
          const Text(
            '仅批准本次新建，不授予控制权。',
            style: TextStyle(color: Mocha.muted, fontSize: 12, height: 1.3),
          ),
          const SizedBox(height: 10),
          Row(
            mainAxisAlignment: MainAxisAlignment.end,
            children: [
              TextButton(
                onPressed: () => _decide(context, allow: false),
                child: const Text('拒绝'),
              ),
              const SizedBox(width: 8),
              FilledButton.tonal(
                onPressed: () => _decide(context, allow: true),
                child: const Text('允许一次'),
              ),
            ],
          ),
        ],
      ),
    ),
  );

  void _decide(BuildContext context, {required bool allow}) {
    try {
      app.decideLaunch(request.requestId, allow: allow);
    } catch (error) {
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text('无法提交审批：$error')));
    }
  }
}

class _LaunchStatusCard extends StatelessWidget {
  const _LaunchStatusCard({required this.request, required this.app});

  final RemoteLaunchRequest request;
  final RemoteAppState app;

  @override
  Widget build(BuildContext context) {
    final (label, color) = switch (request.state) {
      'sending' => ('正在提交', Mocha.blue),
      'pending' =>
        request.requesterIdentityId == app.identityId
            ? ('等待电脑响应', Mocha.yellow)
            : ('等待所有者批准', Mocha.yellow),
      'checking' => ('正在确认请求状态', Mocha.blue),
      'deciding' => ('正在发送决定', Mocha.blue),
      'starting' => ('等待实例上线', Mocha.blue),
      'started' => ('实例已就绪', Mocha.green),
      'denied' => ('所有者已拒绝', Mocha.red),
      'expired' => ('请求已过期', Mocha.muted),
      'cancelled' => ('请求已取消', Mocha.muted),
      _ => ('创建失败', Mocha.red),
    };
    final instance = app.instances
        .where((item) => item.instanceId == request.instanceId)
        .firstOrNull;
    final canOpen = request.state == 'started' && instance != null;
    return Card(
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: canOpen
            ? () => Navigator.of(context).push<void>(
                MaterialPageRoute(
                  builder: (_) => SessionPage(
                    app: app,
                    instance: instance,
                    initialSessionId:
                        request.sessionId ?? instance.status.sessionId,
                  ),
                ),
              )
            : null,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
          child: Row(
            children: [
              Icon(
                request.state == 'started'
                    ? Icons.check_circle_outline_rounded
                    : request.state == 'rejected'
                    ? Icons.error_outline_rounded
                    : Icons.hourglass_top_rounded,
                size: 18,
                color: color,
              ),
              const SizedBox(width: 9),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '${request.computerLabel ?? request.computerId} · ${request.projectLabel ?? request.projectId} · $label',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    if (request.message case final message?)
                      Text(
                        message,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          color: Mocha.muted,
                          fontSize: 12,
                        ),
                      ),
                  ],
                ),
              ),
              if (canOpen)
                const Icon(
                  Icons.open_in_new_rounded,
                  size: 17,
                  color: Mocha.blue,
                ),
            ],
          ),
        ),
      ),
    );
  }
}

Future<void> showLaunchApprovalDialog(
  BuildContext context,
  RemoteAppState app,
  RemoteLaunchRequest request,
) => showDialog<void>(
  context: context,
  builder: (dialogContext) => AlertDialog(
    icon: const Icon(Icons.verified_user_outlined, color: Mocha.yellow),
    title: const Text('新建实例请求'),
    content: Text(
      '${request.requesterName ?? '其他用户'} 希望在 ${request.computerLabel ?? request.computerId} 的 ${request.projectLabel ?? request.projectId} 新建实例。\n\n'
      '模型：${request.model ?? '电脑默认模型'}\n'
      '推理强度：${request.effort ?? '默认强度'}\n\n'
      '仅批准本次新建，不授予控制权。',
    ),
    actions: [
      TextButton(
        onPressed: () {
          try {
            app.decideLaunch(request.requestId, allow: false);
            Navigator.pop(dialogContext);
          } catch (error) {
            ScaffoldMessenger.of(context)
                .showSnackBar(SnackBar(content: Text('无法提交审批：$error')));
          }
        },
        child: const Text('拒绝'),
      ),
      FilledButton(
        onPressed: () {
          try {
            app.decideLaunch(request.requestId, allow: true);
            Navigator.pop(dialogContext);
          } catch (error) {
            ScaffoldMessenger.of(context)
                .showSnackBar(SnackBar(content: Text('无法提交审批：$error')));
          }
        },
        child: const Text('允许一次'),
      ),
    ],
  ),
);

String _elapsed(int ms) {
  final seconds = (ms / 1000).floor();
  if (seconds < 60) return '${seconds}s';
  if (seconds < 3600) return '${seconds ~/ 60}m';
  return '${seconds ~/ 3600}h ${(seconds % 3600) ~/ 60}m';
}

String _compact(int count) {
  if (count >= 1000000) return '${(count / 1000000).toStringAsFixed(1)}M';
  if (count >= 1000) return '${(count / 1000).toStringAsFixed(1)}k';
  return '$count';
}
