import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../remote/app_state.dart';
import '../remote/models.dart';
import 'instances_page.dart';
import 'session_page.dart';
import 'settings_page.dart';
import 'statistics_page.dart';
import 'theme.dart';
import 'usage_page.dart';

class HomeShell extends StatefulWidget {
  const HomeShell({required this.app, super.key});

  final RemoteAppState app;

  @override
  State<HomeShell> createState() => _HomeShellState();
}

class _HomeShellState extends State<HomeShell> {
  int _selectedIndex = 0;
  StreamSubscription<RemoteNotification>? _openSubscription;

  @override
  void initState() {
    super.initState();
    _openSubscription = widget.app.openEvents.listen(_open);
    final pending = widget.app.takePendingOpen();
    if (pending != null) unawaited(_open(pending));
  }

  Future<void> _open(RemoteNotification event) async {
    widget.app.consumePendingOpen(event);
    if (widget.app.client?.isOpen != true) {
      widget.app.openNotification(event);
      return;
    }
    await widget.app.refreshInstances();
    if (!mounted) return;
    final matches = widget.app.instances.where(
      (instance) => instance.instanceId == event.instanceId,
    );
    if (matches.isEmpty) {
      ScaffoldMessenger.of(context)
          .showSnackBar(const SnackBar(content: Text('此实例当前不可用，可能已离线或已退出')));
      return;
    }
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => SessionPage(
          app: widget.app,
          instance: matches.first,
          initialSessionId: event.sessionId,
        ),
      ),
    );
  }

  @override
  void dispose() {
    unawaited(_openSubscription?.cancel());
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final pages = [
      InstancesPage(app: widget.app),
      UsagePage(app: widget.app, active: _selectedIndex == 1),
      StatisticsPage(app: widget.app, active: _selectedIndex == 2),
      NotificationsPage(app: widget.app, onOpen: _open),
      SettingsPage(app: widget.app),
    ];
    return Scaffold(
      body: SafeArea(
        bottom: false,
        child: Column(
          children: [
            if (widget.app.error != null)
              Material(
                color: Mocha.red.withValues(alpha: .12),
                child: ListTile(
                  dense: true,
                  leading: const Icon(Icons.cloud_off, color: Mocha.red),
                  title: Text(
                    widget.app.error!,
                    style: const TextStyle(color: Mocha.text),
                  ),
                  trailing: IconButton(
                    tooltip: '关闭',
                    onPressed: () {
                      widget.app.error = null;
                      setState(() {});
                    },
                    icon: const Icon(Icons.close),
                  ),
                ),
              ),
            Expanded(
              child: IndexedStack(index: _selectedIndex, children: pages),
            ),
          ],
        ),
      ),
      bottomNavigationBar: NavigationBar(
        selectedIndex: _selectedIndex,
        onDestinationSelected: (value) =>
            setState(() => _selectedIndex = value),
        destinations: const [
          NavigationDestination(
            icon: Icon(Icons.computer_outlined),
            selectedIcon: Icon(Icons.computer),
            label: '实例',
          ),
          NavigationDestination(
            icon: Icon(Icons.data_usage_outlined),
            selectedIcon: Icon(Icons.data_usage_rounded),
            label: '用量',
          ),
          NavigationDestination(
            icon: Icon(Icons.bar_chart_outlined),
            selectedIcon: Icon(Icons.bar_chart_rounded),
            label: '统计',
          ),
          NavigationDestination(
            icon: Icon(Icons.notifications_none_rounded),
            selectedIcon: Icon(Icons.notifications_active_rounded),
            label: '通知',
          ),
          NavigationDestination(
            icon: Icon(Icons.settings_outlined),
            selectedIcon: Icon(Icons.settings),
            label: '设置',
          ),
        ],
      ),
    );
  }
}

class NotificationsPage extends StatelessWidget {
  const NotificationsPage({required this.app, required this.onOpen, super.key});

  final RemoteAppState app;
  final Future<void> Function(RemoteNotification event) onOpen;

  @override
  Widget build(BuildContext context) {
    final events = app.recentNotifications;
    return CustomScrollView(
      slivers: [
        const SliverAppBar(title: Text('通知'), pinned: true),
        if (events.isEmpty)
          const SliverFillRemaining(
            hasScrollBody: false,
            child: _NoticeEmpty(
              icon: Icons.notifications_none_rounded,
              title: '暂无通知',
              detail: '任务完成、等待回答与控制权变化会显示在这里。',
            ),
          )
        else
          SliverPadding(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 20),
            sliver: SliverList.separated(
              itemCount: events.length,
              itemBuilder: (context, index) {
                final event = events[index];
                return Card(
                  child: ListTile(
                    minVerticalPadding: 12,
                    leading: CircleAvatar(
                      backgroundColor: Mocha.blue.withValues(alpha: .15),
                      child: Icon(
                        _notificationIcon(event.kind),
                        color: Mocha.blue,
                      ),
                    ),
                    title: Text(_notificationTitle(event.kind)),
                    subtitle: Text(
                      '${_time(event.at)} · 点击查看实时会话',
                      style: const TextStyle(color: Mocha.muted),
                    ),
                    trailing: const Icon(Icons.chevron_right_rounded),
                    onTap: () => onOpen(event),
                  ),
                );
              },
              separatorBuilder: (_, _) => const SizedBox(height: 10),
            ),
          ),
      ],
    );
  }
}

class _NoticeEmpty extends StatelessWidget {
  const _NoticeEmpty({
    required this.icon,
    required this.title,
    required this.detail,
  });
  final IconData icon;
  final String title;
  final String detail;

  @override
  Widget build(BuildContext context) => Center(
    child: Padding(
      padding: const EdgeInsets.all(32),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 42, color: Mocha.muted),
          const SizedBox(height: 16),
          Text(title, style: Theme.of(context).textTheme.titleMedium),
          const SizedBox(height: 8),
          Text(
            detail,
            textAlign: TextAlign.center,
            style: const TextStyle(color: Mocha.muted, height: 1.4),
          ),
        ],
      ),
    ),
  );
}

IconData _notificationIcon(String kind) => switch (kind) {
  'complete' => Icons.task_alt_rounded,
  'ask' => Icons.help_outline_rounded,
  'control_request' => Icons.lock_open_rounded,
  'control_decision' => Icons.verified_user_outlined,
  _ => Icons.notifications_outlined,
};

String _notificationTitle(String kind) => switch (kind) {
  'complete' => '任务已完成',
  'ask' => '正在等待回答',
  'control_request' => '收到控制权申请',
  'control_decision' => '控制权状态已更新',
  _ => 'OMP Remote 通知',
};

String _time(int value) {
  final time = DateTime.fromMillisecondsSinceEpoch(value).toLocal();
  final hour = time.hour.toString().padLeft(2, '0');
  final minute = time.minute.toString().padLeft(2, '0');
  return '$hour:$minute';
}
