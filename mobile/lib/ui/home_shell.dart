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
    if (event.kind == 'launch_request') {
      if (widget.app.client?.isOpen != true) {
        widget.app.deferNotificationOpen(event);
        return;
      }
      if (!mounted) return;
      setState(() => _selectedIndex = 0);
      RemoteLaunchRequest? request;
      try {
        request = await widget.app.checkLaunchRequest(event);
      } catch (error) {
        if (mounted) {
          ScaffoldMessenger.of(context)
              .showSnackBar(SnackBar(content: Text('无法确认新建请求状态：$error')));
        }
        return;
      }
      if (!mounted) return;
      if (request == null || !request.canDecide(widget.app.identityId)) {
        await _openLaunchResult(event);
        return;
      }
      await showLaunchApprovalDialog(context, widget.app, request);
      return;
    }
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
    await _openSession(matches.first, event.sessionId);
  }

  Future<void> _openSession(RemoteInstance instance, String sessionId) async {
    if (!mounted || sessionId.isEmpty) return;
    final existingRoute = SessionPage.openRouteForInstance(
      widget.app,
      instance.instanceId,
    );
    if (existingRoute != null) {
      Navigator.of(context)
          .popUntil((route) => identical(route, existingRoute));
      return;
    }
    final route = MaterialPageRoute<void>(
      builder: (_) => SessionPage(
        app: widget.app,
        instance: instance,
        initialSessionId: sessionId,
      ),
    );
    SessionPage.registerOpenRoute(widget.app, instance.instanceId, route);
    unawaited(
      route.completed.then<void>(
        (_) => SessionPage.unregisterOpenRoute(
          widget.app,
          instance.instanceId,
          route,
        ),
      ),
    );
    unawaited(Navigator.of(context).push<void>(route).then<void>((_) {}));
  }

  Future<void> _openLaunchResult(RemoteNotification event) async {
    final request = widget.app.launchRequests
        .where((item) => item.requestId == event.requestId)
        .firstOrNull;
    if (request?.state == 'starting') {
      await widget.app.refreshInstances();
    }
    if (!mounted) return;
    final current = widget.app.launchRequests
        .where((item) => item.requestId == event.requestId)
        .firstOrNull;
    final instanceId = current?.instanceId;
    final instance = instanceId == null
        ? null
        : widget.app.instances
              .where((item) => item.instanceId == instanceId)
              .firstOrNull;
    if (current != null && current.state == 'started' && instance != null) {
      await _openSession(
        instance,
        current.sessionId ?? instance.status.sessionId,
      );
      return;
    }
    final message = switch (current?.state) {
      'denied' => '所有者已拒绝此新建请求',
      'expired' => '此新建请求已过期',
      'cancelled' => '此新建请求已取消',
      'starting' => '正在等待实例上线，请稍后从实例列表进入',
      'rejected' => current?.message ?? '实例创建失败',
      _ => '此新建请求已失效或已处理',
    };
    ScaffoldMessenger.of(context)
        .showSnackBar(SnackBar(content: Text(message)));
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
