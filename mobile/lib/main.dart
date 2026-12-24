import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:flutter_foreground_task/flutter_foreground_task.dart';

import 'remote/app_state.dart';
import 'ui/home_shell.dart';
import 'ui/theme.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  FlutterForegroundTask.initCommunicationPort();
  runApp(const RemoteAppRoot());
}

class RemoteAppRoot extends StatefulWidget {
  const RemoteAppRoot({super.key});

  @override
  State<RemoteAppRoot> createState() => _RemoteAppRootState();
}

class _RemoteAppRootState extends State<RemoteAppRoot>
    with WidgetsBindingObserver {
  late final RemoteAppState app;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    app = RemoteAppState();
    unawaited(app.initialize());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused) {
      unawaited(app.pauseConnection());
    } else if (state == AppLifecycleState.resumed) {
      unawaited(app.resumeConnection());
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    app.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
    animation: app,
    builder: (context, _) => MaterialApp(
      title: 'OMP Remote',
      debugShowCheckedModeBanner: false,
      theme: buildRemoteTheme(),
      locale: const Locale('zh', 'CN'),
      supportedLocales: const [Locale('zh', 'CN')],
      localizationsDelegates: GlobalMaterialLocalizations.delegates,
      home: !app.initialized
          ? const _LaunchingPage()
          : app.authenticated
          ? HomeShell(app: app)
          : EnrollmentPage(app: app),
    ),
  );
}

class _LaunchingPage extends StatelessWidget {
  const _LaunchingPage();

  @override
  Widget build(BuildContext context) => Scaffold(
    body: SafeArea(
      child: Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const _AppMark(size: 64),
            const SizedBox(height: 22),
            Text('OMP Remote', style: Theme.of(context).textTheme.titleLarge),
            const SizedBox(height: 20),
            const CircularProgressIndicator(),
          ],
        ),
      ),
    ),
  );
}

class _AppMark extends StatelessWidget {
  const _AppMark({this.size = 48});

  final double size;

  @override
  Widget build(BuildContext context) => Container(
    width: size,
    height: size,
    decoration: BoxDecoration(
      color: Mocha.surface,
      borderRadius: BorderRadius.circular(size * .3),
      border: Border.all(color: Mocha.overlay),
    ),
    child: Icon(Icons.hub_rounded, size: size * .53, color: Mocha.blue),
  );
}

class EnrollmentPage extends StatefulWidget {
  const EnrollmentPage({required this.app, super.key});

  final RemoteAppState app;

  @override
  State<EnrollmentPage> createState() => _EnrollmentPageState();
}

class _EnrollmentPageState extends State<EnrollmentPage> {
  late final TextEditingController _server;
  late final TextEditingController _code;
  late final TextEditingController _label;
  final _formKey = GlobalKey<FormState>();

  @override
  void initState() {
    super.initState();
    _server = TextEditingController(text: widget.app.server);
    _code = TextEditingController();
    _label = TextEditingController(text: '我的手机');
  }

  @override
  void dispose() {
    _server.dispose();
    _code.dispose();
    _label.dispose();
    super.dispose();
  }

  Future<void> _activate() async {
    if (!_formKey.currentState!.validate()) return;
    FocusScope.of(context).unfocus();
    await widget.app.activate(
      address: _server.text,
      code: _code.text,
      deviceLabel: _label.text,
      onNameRequired: _requestName,
    );
  }

  Future<String?> _requestName() async {
    return showDialog<String>(
      context: context,
      barrierDismissible: false,
      builder: (context) => const _CreateIdentityDialog(),
    );
  }

  @override
  Widget build(BuildContext context) {
    final app = widget.app;
    return Scaffold(
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(24, 28, 24, 32),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 480),
              child: Form(
                key: _formKey,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const _AppMark(size: 56),
                    const SizedBox(height: 26),
                    Text(
                      'OMP Remote',
                      style: Theme.of(context).textTheme.headlineMedium,
                    ),
                    const SizedBox(height: 8),
                    Text(
                      '安全连接到 OMP 实例。你可以随时旁观；控制对方实例需要对方批准。',
                      style: Theme.of(context).textTheme.bodyLarge
                          ?.copyWith(color: Mocha.muted, height: 1.45),
                    ),
                    const SizedBox(height: 26),
                    TextFormField(
                      controller: _server,
                      keyboardType: TextInputType.url,
                      autocorrect: false,
                      textInputAction: TextInputAction.next,
                      decoration: const InputDecoration(
                        labelText: '服务器地址',
                        hintText: '203.0.113.20',
                        prefixIcon: Icon(Icons.dns_outlined),
                        helperText: '使用服务器公网 IP；连接会校验受信任 TLS 证书',
                      ),
                      validator: (value) {
                        if (value == null || value.trim().isEmpty) {
                          return '请输入服务器 IP';
                        }
                        try {
                          // Keep validation in the same security boundary as connect.
                          Uri.parse(
                            value.trim().contains('://')
                                ? value.trim()
                                : 'wss://${value.trim()}',
                          );
                        } catch (_) {
                          return '服务器地址无效';
                        }
                        return null;
                      },
                    ),
                    const SizedBox(height: 14),
                    TextFormField(
                      controller: _code,
                      obscureText: true,
                      autocorrect: false,
                      enableSuggestions: false,
                      textInputAction: TextInputAction.next,
                      decoration: const InputDecoration(
                        labelText: '激活码',
                        prefixIcon: Icon(Icons.key_outlined),
                      ),
                      validator: (value) =>
                          value == null || value.trim().isEmpty
                          ? '请输入个人激活码'
                          : null,
                    ),
                    const SizedBox(height: 14),
                    TextFormField(
                      controller: _label,
                      textInputAction: TextInputAction.done,
                      onFieldSubmitted: (_) => _activate(),
                      decoration: const InputDecoration(
                        labelText: '设备名称',
                        prefixIcon: Icon(Icons.smartphone_outlined),
                      ),
                      validator: (value) =>
                          value == null || value.trim().isEmpty
                          ? '请输入设备名称'
                          : null,
                    ),
                    if (app.error != null) ...[
                      const SizedBox(height: 16),
                      _MessageBanner(
                        message: app.error!,
                        icon: Icons.error_outline,
                        color: Mocha.red,
                      ),
                    ],
                    if (app.info != null) ...[
                      const SizedBox(height: 12),
                      _MessageBanner(
                        message: app.info!,
                        icon: Icons.check_circle_outline,
                        color: Mocha.green,
                      ),
                    ],
                    const SizedBox(height: 20),
                    SizedBox(
                      width: double.infinity,
                      height: 54,
                      child: FilledButton.icon(
                        onPressed: app.connecting ? null : _activate,
                        icon: app.connecting
                            ? const SizedBox.square(
                                dimension: 18,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : const Icon(Icons.lock_open_rounded),
                        label: Text(app.connecting ? '正在安全连接…' : '激活设备'),
                      ),
                    ),
                    if (app.credential != null && app.server.isNotEmpty) ...[
                      const SizedBox(height: 10),
                      SizedBox(
                        width: double.infinity,
                        height: 50,
                        child: OutlinedButton.icon(
                          onPressed: app.connecting
                              ? null
                              : () => app.connectSaved(),
                          icon: const Icon(Icons.sync_rounded),
                          label: const Text('使用已保存设备凭证重新连接'),
                        ),
                      ),
                    ],
                    const SizedBox(height: 22),
                    const _MessageBanner(
                      message:
                          '每部手机绑定独立设备凭证。服务器地址与设备凭证保存在 Android 安全存储中；激活码不会写入日志。',
                      icon: Icons.shield_outlined,
                      color: Mocha.blue,
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _CreateIdentityDialog extends StatefulWidget {
  const _CreateIdentityDialog();

  @override
  State<_CreateIdentityDialog> createState() => _CreateIdentityDialogState();
}

class _CreateIdentityDialogState extends State<_CreateIdentityDialog> {
  String _name = '';
  String? _error;

  void _submit() {
    final name = _name.trim();
    if (name.isEmpty) {
      setState(() => _error = '请输入显示名称');
    } else {
      Navigator.pop(context, name);
    }
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: const Text('创建用户身份'),
    content: TextField(
      autofocus: true,
      textInputAction: TextInputAction.done,
      decoration: InputDecoration(
        labelText: '用户名',
        prefixIcon: const Icon(Icons.person_outline),
        errorText: _error,
      ),
      onChanged: (value) => setState(() {
        _name = value;
        _error = null;
      }),
      onSubmitted: (_) => _submit(),
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('取消'),
      ),
      FilledButton(onPressed: _submit, child: const Text('创建并连接')),
    ],
  );
}

class _MessageBanner extends StatelessWidget {
  const _MessageBanner({
    required this.message,
    required this.icon,
    required this.color,
  });

  final String message;
  final IconData icon;
  final Color color;

  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.all(14),
    decoration: BoxDecoration(
      color: color.withValues(alpha: .09),
      borderRadius: BorderRadius.circular(14),
      border: Border.all(color: color.withValues(alpha: .25)),
    ),
    child: Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Icon(icon, size: 19, color: color),
        const SizedBox(width: 10),
        Expanded(
          child: Text(
            message,
            style: Theme.of(context).textTheme.bodySmall
                ?.copyWith(color: Mocha.text, height: 1.4),
          ),
        ),
      ],
    ),
  );
}
