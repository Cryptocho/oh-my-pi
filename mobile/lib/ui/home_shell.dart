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
      widget.app.deferNotificationOpen(event);
      return;
    }
    await widget.app.refreshInstances();
    if (!mounted) return;
    if (widget.app.client?.isOpen != true) {
      widget.app.deferNotificationOpen(event);
      return;
    }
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
            icon: Icon(Icons.settings_outlined),
            selectedIcon: Icon(Icons.settings),
            label: '设置',
          ),
        ],
      ),
    );
  }
}
