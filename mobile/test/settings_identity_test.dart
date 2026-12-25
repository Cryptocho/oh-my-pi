import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:package_info_plus/package_info_plus.dart';
import 'package:omp_remote/main.dart' show EnrollmentPage;
import 'package:omp_remote/remote/app_state.dart';
import 'package:omp_remote/remote/remote_client.dart';
import 'package:omp_remote/ui/settings_page.dart';
import 'package:omp_remote/ui/theme.dart';

class _SettingsApp extends RemoteAppState {
  final List<PairedDevice> _devices = [
    const PairedDevice(
      deviceId: 'phone-a',
      kind: 'phone',
      label: '当前手机',
      createdAt: 1,
    ),
    const PairedDevice(
      deviceId: 'desktop-pending',
      kind: 'desktop',
      label: '等待配对的电脑',
      createdAt: 2,
    ),
    PairedDevice(
      deviceId: 'desktop-disabled',
      kind: 'desktop',
      label: '旧电脑名称',
      createdAt: 3,
      computerId: 'computer-disabled',
      computerLabel: '配对电脑名称',
      computerEnabled: false,
    ),
    const PairedDevice(
      deviceId: 'desktop-enabled',
      kind: 'desktop',
      label: '另一个旧名称',
      createdAt: 4,
      computerId: 'computer-enabled',
      computerLabel: '已启用电脑',
      computerEnabled: true,
    ),
  ];
  bool failNextRename = true;

  _SettingsApp() {
    displayName = '当前用户名';
    deviceId = 'phone-a';
    deviceLabel = '当前手机';
    authenticated = true;
  }

  @override
  List<PairedDevice> get devices => List.unmodifiable(_devices);

  @override
  Future<List<PairedDevice>> getDevices() async => devices;

  @override
  Future<void> refreshDevices() async {
    devicesLoading = true;
    devicesError = null;
    notifyListeners();
    devicesLoading = false;
    notifyListeners();
  }

  @override
  Future<void> renameIdentity(String name) async {
    if (failNextRename) {
      failNextRename = false;
      throw const RemoteProtocolException('name_rejected', '服务器暂时无法保存此用户名。');
    }
    await Future<void>.delayed(Duration.zero);
    displayName = name;
    notifyListeners();
  }

  @override
  Future<void> setResidentNotificationsEnabled(bool value) async {
    residentNotificationsEnabled = value;
    notifyListeners();
  }
}

class _EnrollmentApp extends RemoteAppState {
  bool requestedName = false;

  @override
  Future<void> activate({
    required String address,
    required String code,
    String? name,
    required String deviceLabel,
    Future<String?> Function()? onNameRequired,
  }) async {
    expect(name, isNull);
    requestedName = true;
    final requested = await onNameRequired?.call();
    if (requested == null) return;
    displayName = '服务器规范名称';
    authenticated = true;
    notifyListeners();
  }
}

void main() {
  testWidgets('settings shows the installed app version and build number', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(900, 1800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    PackageInfo.setMockInitialValues(
      appName: 'OMP Remote',
      packageName: 'dev.ohmypi.omp_remote',
      version: '0.2.4',
      buildNumber: '7',
      buildSignature: '',
    );
    final app = _SettingsApp();
    addTearDown(app.dispose);

    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(body: SettingsPage(app: app)),
      ),
    );
    await tester.pumpAndSettle();
    await tester.scrollUntilVisible(
      find.text('版本'),
      300,
      scrollable: find.byType(Scrollable).first,
    );

    expect(find.text('版本'), findsOneWidget);
    expect(find.text('0.2.4 · 构建号 7'), findsOneWidget);
  });

  testWidgets('asks for an identity name only after the server requires it', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(900, 1800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final app = _EnrollmentApp();
    addTearDown(app.dispose);

    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: EnrollmentPage(app: app),
      ),
    );
    expect(find.text('用户名'), findsNothing);
    final formFields = find.byType(TextFormField);
    await tester.enterText(formFields.at(0), '127.0.0.1');
    await tester.enterText(formFields.at(1), 'validated-code');
    await tester.tap(find.text('激活设备'));
    await tester.pumpAndSettle();

    expect(app.requestedName, isTrue);
    expect(find.text('创建用户身份'), findsOneWidget);
    final nameField = find.byType(TextField).last;
    await tester.enterText(nameField, 'cryptocho');
    await tester.tap(find.text('创建并连接'));
    await tester.pumpAndSettle();

    expect(app.displayName, '服务器规范名称');
  });

  testWidgets('username edit is server-confirmed and failure keeps old value', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(900, 1800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final app = _SettingsApp();
    addTearDown(app.dispose);

    await tester.pumpWidget(
      MaterialApp(
        theme: buildRemoteTheme(),
        home: Scaffold(body: SettingsPage(app: app)),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('后台常驻接收'), findsOneWidget);
    expect(find.textContaining('UnifiedPush'), findsNothing);
    expect(widgetResidentSwitch(tester).value, isTrue);
    expect(app.foreground.enabled, isFalse);
    await tester.tap(find.text('后台常驻接收'));
    await tester.pumpAndSettle();
    expect(widgetResidentSwitch(tester).value, isFalse);
    expect(app.foreground.enabled, isFalse);

    await tester.tap(find.byTooltip('修改用户名'));
    await tester.pumpAndSettle();
    var field = find.byType(TextField);
    expect(tester.widget<TextField>(field).controller?.text, '当前用户名');
    await tester.enterText(field, '未保存的名称');
    await tester.tap(find.text('保存'));
    await tester.pumpAndSettle();

    expect(app.displayName, '当前用户名');
    expect(find.text('用户名修改失败：服务器暂时无法保存此用户名。'), findsOneWidget);
    ScaffoldMessenger.of(tester.element(find.byType(SettingsPage)))
        .hideCurrentSnackBar();
    await tester.pumpAndSettle();

    await tester.tap(find.byTooltip('修改用户名'));
    await tester.pumpAndSettle();
    field = find.byType(TextField);
    expect(tester.widget<TextField>(field).controller?.text, '当前用户名');
    await tester.enterText(field, 'cryptocho');
    await tester.tap(find.text('保存'));
    await tester.pumpAndSettle();

    expect(app.displayName, 'cryptocho');
    expect(find.text('用户名已更新为「cryptocho」'), findsOneWidget);
    expect(app.authenticated, isTrue);
    app
      ..displayName = '另一台手机更新的名称'
      ..notifyListeners();
    await tester.pump();
    expect(find.text('另一台手机更新的名称'), findsOneWidget);

    await tester.scrollUntilVisible(
      find.text('配对电脑名称'),
      300,
      scrollable: find.byType(Scrollable).first,
    );
    expect(find.text('旧电脑名称'), findsNothing);
    expect(find.text('电脑 · 待配对'), findsOneWidget);
    expect(find.text('电脑 · 已配对 · 远程访问已关闭'), findsOneWidget);
    expect(find.text('电脑 · 已配对 · 远程访问已启用'), findsOneWidget);
    expect(find.text('配对电脑名称'), findsOneWidget);
  });
}

SwitchListTile widgetResidentSwitch(WidgetTester tester) => tester
    .widget<SwitchListTile>(find.widgetWithText(SwitchListTile, '后台常驻接收'));
