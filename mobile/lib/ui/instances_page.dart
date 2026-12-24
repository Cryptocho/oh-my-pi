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

  @override
  Widget build(BuildContext context) {
    final app = widget.app;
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
      onRefresh: app.refreshInstances,
      child: CustomScrollView(
        physics: const AlwaysScrollableScrollPhysics(),
        slivers: [
          SliverAppBar(
            pinned: true,
            title: const Text('实例'),
            actions: [
              IconButton(
                tooltip: '刷新在线实例',
                onPressed: app.refreshInstances,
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
          if (filtered.isEmpty)
            SliverFillRemaining(
              hasScrollBody: false,
              child: _EmptyInstances(loading: app.connecting),
            )
          else
            ...grouped.entries.map((entry) {
              final groupInstances = entry.value;
              final first = groupInstances.first;
              return SliverPadding(
                padding: const EdgeInsets.fromLTRB(16, 6, 16, 10),
                sliver: SliverMainAxisGroup(
                  slivers: [
                    SliverToBoxAdapter(
                      child: _ComputerHeading(instance: first),
                    ),
                    SliverList.separated(
                      itemCount: groupInstances.length,
                      itemBuilder: (context, index) => _InstanceCard(
                        instance: groupInstances[index],
                        connectionActive: app.client?.isOpen == true,
                        onTap: () => Navigator.of(context).push<void>(
                          MaterialPageRoute(
                            builder: (_) => SessionPage(
                              app: app,
                              instance: groupInstances[index],
                              initialSessionId:
                                  groupInstances[index].status.sessionId,
                            ),
                          ),
                        ),
                      ),
                      separatorBuilder: (_, _) => const SizedBox(height: 10),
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
  const _EmptyInstances({required this.loading});

  final bool loading;

  @override
  Widget build(BuildContext context) => Center(
    child: Padding(
      padding: const EdgeInsets.all(32),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(
            loading ? Icons.sync_rounded : Icons.laptop_chromebook_outlined,
            size: 44,
            color: Mocha.muted,
          ),
          const SizedBox(height: 14),
          Text(
            loading ? '正在同步实例…' : '还没有在线实例',
            style: Theme.of(context).textTheme.titleMedium,
          ),
          const SizedBox(height: 8),
          Text(
            loading
                ? '实例列表会在连接后自动更新'
                : '在电脑上的 OMP 启用 Remote 并配对后，运行中的会话会显示在这里。',
            textAlign: TextAlign.center,
            style: const TextStyle(color: Mocha.muted, height: 1.4),
          ),
        ],
      ),
    ),
  );
}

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
