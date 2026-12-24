import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../remote/app_state.dart';
import '../remote/remote_client.dart';
import 'pair_computer_dialog.dart';
import 'theme.dart';

class SettingsPage extends StatefulWidget {
  const SettingsPage({required this.app, super.key});
  final RemoteAppState app;

  @override
  State<SettingsPage> createState() => _SettingsPageState();
}

class _SettingsPageState extends State<SettingsPage> {
  String? _selectedDistributor;
  bool _working = false;

  Future<void> _enablePush() async {
    final app = widget.app;
    final selected =
        _selectedDistributor ??
        (app.notifications.distributors.length == 1
            ? app.notifications.distributors.single
            : null);
    if (selected == null) {
      _toast('未发现可用 UnifiedPush distributor。安装并启用 ntfy 后再试。');
      return;
    }
    setState(() => _working = true);
    try {
      final enabled = await app.notifications.enable(selected);
      if (enabled) {
        _toast('正在通过 ${_shortName(selected)} 注册后台通知');
      } else {
        _toast(app.notifications.status);
      }
    } catch (error) {
      _toast('无法启用后台通知：$error');
    } finally {
      if (mounted) setState(() => _working = false);
    }
  }

  Future<void> _disablePush() async {
    setState(() => _working = true);
    try {
      await widget.app.notifications.disable();
    } catch (error) {
      _toast('关闭后台通知失败：$error');
    } finally {
      if (mounted) setState(() => _working = false);
    }
  }

  Future<void> _setLocalNotifications(bool value) async {
    if (value) {
      final permission = await widget.app.notifications.requestPermission();
      if (!permission) {
        _toast('请在 Android 设置中允许 OMP Remote 通知');
        return;
      }
    }
    await widget.app.setNotificationsEnabled(value);
  }

  Future<void> _setForeground(bool value) async {
    if (value) {
      setState(() => _working = true);
      final started = await widget.app.startForegroundNotifications();
      if (!started) _toast(widget.app.foreground.status);
      if (mounted) setState(() => _working = false);
    } else {
      await widget.app.stopForegroundNotifications();
    }
  }

  Future<void> _editDisplayName() async {
    var name = widget.app.displayName;
    String? validationError;
    final value = await showDialog<String>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: const Text('修改用户名'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text('更改后会同步到此身份的其他在线设备。'),
              const SizedBox(height: 14),
              TextFormField(
                initialValue: name,
                autofocus: true,
                textInputAction: TextInputAction.done,
                decoration: InputDecoration(
                  labelText: '用户名',
                  prefixIcon: const Icon(Icons.person_outline),
                  errorText: validationError,
                ),
                onChanged: (value) {
                  name = value;
                  if (validationError != null) {
                    setDialogState(() => validationError = null);
                  }
                },
                onFieldSubmitted: (value) {
                  name = value;
                  if (value.trim().isEmpty) {
                    setDialogState(() => validationError = '请输入显示名称');
                  } else {
                    Navigator.pop(context, value.trim());
                  }
                },
              ),
            ],
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () {
                if (name.trim().isEmpty) {
                  setDialogState(() => validationError = '请输入显示名称');
                } else {
                  Navigator.pop(context, name.trim());
                }
              },
              child: const Text('保存'),
            ),
          ],
        ),
      ),
    );
    if (!mounted || value == null || value.trim() == widget.app.displayName) {
      return;
    }
    setState(() => _working = true);
    try {
      await widget.app.renameIdentity(value);
      await _toast('用户名已更新为「${widget.app.displayName}」');
    } catch (error) {
      await _toast('用户名修改失败：${_identityNameError(error)}');
    } finally {
      if (mounted) setState(() => _working = false);
    }
  }

  Future<void> _changeServer() async {
    var address = widget.app.server;
    final value = await showDialog<String>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('服务器地址'),
        content: TextFormField(
          initialValue: address,
          autofocus: true,
          keyboardType: TextInputType.url,
          autocorrect: false,
          onChanged: (value) => address = value,
          decoration: const InputDecoration(hintText: '203.0.113.20'),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, address),
            child: const Text('保存并连接'),
          ),
        ],
      ),
    );
    if (value == null || value.trim().isEmpty) return;
    await widget.app.connect(value, widget.app.credential!);
  }

  Future<void> _toast(String message) async {
    if (!mounted) return;
    ScaffoldMessenger.of(context)
        .showSnackBar(SnackBar(content: Text(message)));
  }

  @override
  Widget build(BuildContext context) {
    final app = widget.app;
    final deviceDescription = [
      if (app.deviceLabel.isNotEmpty) app.deviceLabel,
      if (app.deviceId.isNotEmpty) '设备 ID · ${_shortId(app.deviceId)}',
    ].join(' · ');
    return AnimatedBuilder(
      animation: Listenable.merge([app, app.notifications, app.foreground]),
      builder: (context, _) => CustomScrollView(
        slivers: [
          const SliverAppBar(title: Text('设置'), pinned: true),
          SliverPadding(
            padding: const EdgeInsets.fromLTRB(16, 5, 16, 24),
            sliver: SliverList.list(
              children: [
                _SectionHeading(title: '身份与连接'),
                Card(
                  child: Column(
                    children: [
                      ListTile(
                        leading: const CircleAvatar(
                          backgroundColor: Color(0xff3d4057),
                          child: Icon(Icons.person_outline, color: Mocha.blue),
                        ),
                        title: Text(app.displayName),
                        onTap: _working ? null : _editDisplayName,
                        subtitle: Text(
                          deviceDescription.isEmpty
                              ? '当前设备'
                              : deviceDescription,
                        ),
                        trailing: IconButton(
                          tooltip: '修改用户名',
                          onPressed: _working ? null : _editDisplayName,
                          icon: const Icon(Icons.edit_outlined),
                        ),
                      ),
                      const Divider(height: 1),
                      ListTile(
                        leading: Icon(
                          app.client?.isOpen == true
                              ? Icons.cloud_done_outlined
                              : Icons.cloud_off_outlined,
                          color: app.client?.isOpen == true
                              ? Mocha.green
                              : Mocha.yellow,
                        ),
                        title: Text(
                          app.client?.isOpen == true ? '连接正常' : '尚未连接',
                        ),
                        subtitle: Text(
                          app.server.isEmpty ? '尚未设置服务器' : app.server,
                        ),
                        trailing: IconButton(
                          tooltip: '更改服务器',
                          onPressed: app.credential == null
                              ? null
                              : _changeServer,
                          icon: const Icon(Icons.edit_outlined),
                        ),
                      ),
                      ListTile(
                        leading: const Icon(Icons.sync_rounded),
                        title: const Text('重新连接'),
                        onTap: app.connecting ? null : app.connectSaved,
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 18),
                _SectionHeading(title: '通知'),
                Card(
                  child: Column(
                    children: [
                      SwitchListTile(
                        secondary: const Icon(
                          Icons.notifications_active_outlined,
                        ),
                        title: const Text('显示通知'),
                        subtitle: const Text('仅显示事件类型，不显示会话正文'),
                        value: app.notifications.enabled,
                        onChanged: _working ? null : _setLocalNotifications,
                      ),
                      ExpansionTile(
                        title: const Text('通知类型'),
                        subtitle: const Text('选择哪些事件显示 Android 通知'),
                        leading: const Icon(Icons.tune_rounded),
                        children: [
                          for (final kind in app.notifications.categories.keys)
                            SwitchListTile(
                              dense: true,
                              title: Text(_notificationKindLabel(kind)),
                              value: app.notifications.categories[kind] ?? true,
                              onChanged: !app.notifications.enabled || _working
                                  ? null
                                  : (value) => app.notifications.setCategory(
                                      kind,
                                      value,
                                    ),
                            ),
                        ],
                      ),
                      const Divider(height: 1),
                      Padding(
                        padding: const EdgeInsets.fromLTRB(16, 14, 16, 15),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Row(
                              children: [
                                const Icon(
                                  Icons.notifications_outlined,
                                  color: Mocha.muted,
                                ),
                                const SizedBox(width: 14),
                                Expanded(
                                  child: Text(
                                    '后台通知 · UnifiedPush',
                                    style: Theme.of(context)
                                        .textTheme
                                        .titleSmall,
                                  ),
                                ),
                                if (app.notifications.distributor != null)
                                  IconButton(
                                    tooltip: '关闭后台通知',
                                    onPressed: _working ? null : _disablePush,
                                    icon: const Icon(
                                      Icons.stop_circle_outlined,
                                    ),
                                  ),
                              ],
                            ),
                            const SizedBox(height: 6),
                            Text(
                              app.notifications.status,
                              style: const TextStyle(
                                color: Mocha.muted,
                                height: 1.4,
                              ),
                            ),
                            if (app.notifications.distributors.isNotEmpty) ...[
                              const SizedBox(height: 12),
                              DropdownButtonFormField<String>(
                                initialValue:
                                    _selectedDistributor != null &&
                                        app.notifications.distributors.contains(
                                          _selectedDistributor,
                                        )
                                    ? _selectedDistributor
                                    : app.notifications.distributor != null &&
                                          app.notifications.distributors
                                              .contains(
                                                app.notifications.distributor,
                                              )
                                    ? app.notifications.distributor
                                    : app.notifications.distributors.first,
                                decoration: const InputDecoration(
                                  labelText: '选择 UnifiedPush distributor',
                                ),
                                items: app.notifications.distributors
                                    .map(
                                      (value) => DropdownMenuItem(
                                        value: value,
                                        child: Text(
                                          _shortName(value),
                                          overflow: TextOverflow.ellipsis,
                                        ),
                                      ),
                                    )
                                    .toList(),
                                onChanged: (value) => setState(
                                  () => _selectedDistributor = value,
                                ),
                              ),
                              const SizedBox(height: 9),
                              SizedBox(
                                width: double.infinity,
                                child: FilledButton.tonal(
                                  onPressed: _working ? null : _enablePush,
                                  child: Text(
                                    app.notifications.distributor == null
                                        ? '启用后台通知'
                                        : '重新注册',
                                  ),
                                ),
                              ),
                            ] else ...[
                              const SizedBox(height: 12),
                              const Text(
                                '需要安装支持 UnifiedPush 的 distributor（例如 ntfy）。本应用不会使用 Google 服务，也不会在后台保持 OMP WebSocket。',
                                style: TextStyle(
                                  color: Mocha.muted,
                                  fontSize: 12,
                                  height: 1.4,
                                ),
                              ),
                              TextButton.icon(
                                onPressed: () async {
                                  await app.notifications.refreshDistributors();
                                  if (mounted) setState(() {});
                                },
                                icon: const Icon(Icons.refresh_rounded),
                                label: const Text('重新检查 distributor'),
                              ),
                            ],
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 12),
                Card(
                  child: SwitchListTile(
                    secondary: const Icon(Icons.wifi_tethering_rounded),
                    title: const Text('前台连接替代方案'),
                    subtitle: Text(
                      app.foreground.enabled
                          ? '持续接收通知中；Android 会显示常驻通知并使用网络'
                          : '仅在你明确开启时建立后台 WSS；不适用于省电或隐私优先的场景',
                    ),
                    value: app.foreground.enabled,
                    onChanged: _working ? null : _setForeground,
                  ),
                ),
                const SizedBox(height: 5),
                const Padding(
                  padding: EdgeInsets.symmetric(horizontal: 4),
                  child: Text(
                    'UnifiedPush 不可用时，前台连接会持续使用网络并在系统通知栏显示。关闭开关即可断开，不会自动在开机后启动。',
                    style: TextStyle(
                      color: Mocha.muted,
                      fontSize: 12,
                      height: 1.4,
                    ),
                  ),
                ),
                const SizedBox(height: 18),
                _SectionHeading(title: '设备'),
                _PairingCard(app: app),
                const SizedBox(height: 12),
                _DevicesCard(app: app, toast: _toast),
                const SizedBox(height: 18),
                SizedBox(
                  height: 50,
                  child: OutlinedButton.icon(
                    onPressed: () async {
                      final confirm = await showDialog<bool>(
                        context: context,
                        builder: (context) => AlertDialog(
                          title: const Text('退出此设备？'),
                          content: const Text('本机设备凭证会从安全存储中删除。若要再次使用，需要重新激活。'),
                          actions: [
                            TextButton(
                              onPressed: () => Navigator.pop(context, false),
                              child: const Text('取消'),
                            ),
                            FilledButton(
                              onPressed: () => Navigator.pop(context, true),
                              child: const Text('退出'),
                            ),
                          ],
                        ),
                      );
                      if (confirm == true) await app.signOut();
                    },
                    icon: const Icon(Icons.logout_rounded),
                    label: const Text('退出此设备'),
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _PairingCard extends StatelessWidget {
  const _PairingCard({required this.app});
  final RemoteAppState app;

  Future<void> _pair(BuildContext context) async {
    final computer = await showDialog<PairedComputer>(
      context: context,
      barrierDismissible: false,
      builder: (context) => PairComputerDialog(onPair: app.pairComputer),
    );
    if (computer == null || !context.mounted) return;
    await showDialog<void>(
      context: context,
      builder: (context) => AlertDialog(
        icon: const Icon(Icons.verified_user_outlined, color: Mocha.green),
        title: const Text('电脑已配对'),
        content: Text(
          '${computer.label} · 所有者：${computer.ownerName}\n\n'
          '远程访问${computer.enabled ? '已启用' : '已关闭'}。你可以查看此电脑上的会话；控制仍需所有者批准。',
        ),
        actions: [
          FilledButton(
            onPressed: () => Navigator.pop(context),
            child: const Text('完成'),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) => Card(
    child: ListTile(
      leading: const Icon(Icons.add_link_rounded, color: Mocha.blue),
      title: const Text('输入 OMP 一次性配对码'),
      subtitle: const Text('也可在电脑上发起配对后使用此码'),
      trailing: const Icon(Icons.chevron_right_rounded),
      onTap: () => _pair(context),
    ),
  );
}

class _DevicesCard extends StatefulWidget {
  const _DevicesCard({required this.app, required this.toast});
  final RemoteAppState app;
  final Future<void> Function(String) toast;

  @override
  State<_DevicesCard> createState() => _DevicesCardState();
}

class _DevicesCardState extends State<_DevicesCard> {
  String? _revokingDeviceId;
  RemoteClient? _lastAuthenticatedClient;
  StreamSubscription<RemoteClient?>? _connectionSubscription;

  @override
  void initState() {
    super.initState();
    _lastAuthenticatedClient = widget.app.client;
    widget.app.addListener(_onAppChanged);
    _connectionSubscription = widget.app.connectionEvents.listen(
      _onConnectionChanged,
    );
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) unawaited(_refresh());
    });
  }

  void _onAppChanged() {
    if (mounted) setState(() {});
  }

  void _onConnectionChanged(RemoteClient? client) {
    if (!mounted || client == null || !widget.app.authenticated) return;
    if (identical(client, _lastAuthenticatedClient)) return;
    _lastAuthenticatedClient = client;
    unawaited(_refresh());
  }

  Future<void> _refresh() => widget.app.refreshDevices();

  @override
  void dispose() {
    widget.app.removeListener(_onAppChanged);
    unawaited(_connectionSubscription?.cancel());
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final app = widget.app;
    final devices = app.devices;
    return Card(
      child: app.devicesLoading
          ? const Padding(
              padding: EdgeInsets.all(20),
              child: Center(child: CircularProgressIndicator()),
            )
          : app.devicesError != null
          ? ListTile(
              title: const Text('无法载入设备列表'),
              subtitle: Text(_deviceListError(app.devicesError)),
              trailing: IconButton(
                tooltip: '重试',
                onPressed: app.devicesLoading ? null : _refresh,
                icon: const Icon(Icons.refresh_rounded),
              ),
            )
          : devices.isEmpty
          ? ListTile(
              title: const Text('没有已激活设备'),
              subtitle: const Text('设备将在激活或配对后显示在这里'),
              trailing: IconButton(
                tooltip: '刷新',
                onPressed: app.devicesLoading ? null : _refresh,
                icon: const Icon(Icons.refresh_rounded),
              ),
            )
          : Column(
              children: [
                for (final device in devices)
                  ListTile(
                    leading: Icon(
                      device.kind == 'desktop'
                          ? Icons.computer_outlined
                          : Icons.phone_android_outlined,
                    ),
                    title: Text(device.displayLabel),
                    subtitle: Text(_deviceStateLabel(device)),
                    trailing: device.deviceId == app.deviceId
                        ? const Chip(label: Text('本机'))
                        : _revokingDeviceId == device.deviceId
                        ? const SizedBox.square(
                            dimension: 24,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : IconButton(
                            tooltip: '撤销此设备',
                            onPressed: _revokingDeviceId == null
                                ? () => _revoke(device)
                                : null,
                            icon: const Icon(
                              Icons.remove_circle_outline,
                              color: Mocha.red,
                            ),
                          ),
                  ),
              ],
            ),
    );
  }

  String _deviceStateLabel(PairedDevice device) {
    if (device.kind != 'desktop') return '手机';
    if (!device.computerPaired) return '电脑 · 待配对';
    return device.computerEnabled ? '电脑 · 已配对 · 远程访问已启用' : '电脑 · 已配对 · 远程访问已关闭';
  }

  Future<void> _revoke(PairedDevice device) async {
    final accepted = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('撤销设备？'),
        content: Text('将立即关闭「${device.displayLabel}」的访问并阻止后续通知。已查看的内容无法收回。'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('取消'),
          ),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: Mocha.red),
            onPressed: () => Navigator.pop(context, true),
            child: const Text('撤销'),
          ),
        ],
      ),
    );
    if (!mounted || accepted != true) return;
    setState(() => _revokingDeviceId = device.deviceId);
    try {
      await widget.app.revokeDevice(device.deviceId);
    } catch (error) {
      await widget.toast('$error');
    } finally {
      if (mounted) setState(() => _revokingDeviceId = null);
    }
  }
}

class _SectionHeading extends StatelessWidget {
  const _SectionHeading({required this.title});
  final String title;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.fromLTRB(4, 1, 4, 9),
    child: Text(
      title,
      style: Theme.of(context).textTheme.titleSmall
          ?.copyWith(color: Mocha.muted),
    ),
  );
}

String _shortId(String value) => value.length <= 12
    ? value
    : '${value.substring(0, 6)}…${value.substring(value.length - 4)}';

String _deviceListError(Object? error) => switch (error) {
  TimeoutException() => '服务器响应超时，连接正在恢复；请稍后重试。',
  RemoteProtocolException(:final message) => message,
  _ => '$error',
};

String _identityNameError(Object error) => switch (error) {
  RemoteProtocolException(:final message) => message,
  FormatException(:final message) => message,
  StateError(:final message) => message,
  _ => '$error',
};

String _shortName(String value) =>
    value.startsWith('org.unifiedpush.android.distributor.')
    ? value.substring('org.unifiedpush.android.distributor.'.length)
    : value;

String _notificationKindLabel(String kind) => switch (kind) {
  'complete' => '任务完成',
  'ask' => '等待回答',
  'control_request' => '控制权申请',
  'control_decision' => '控制权决定',
  _ => kind,
};
