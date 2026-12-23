import 'package:material_ui/material_ui.dart';

abstract final class Mocha {
  static const base = Color(0xff1e1e2e);
  static const mantle = Color(0xff181825);
  static const surface = Color(0xff313244);
  static const overlay = Color(0xff45475a);
  static const text = Color(0xffcdd6f4);
  static const muted = Color(0xffa6adc8);
  static const blue = Color(0xff89b4fa);
  static const green = Color(0xffa6e3a1);
  static const yellow = Color(0xfff9e2af);
  static const peach = Color(0xfffab387);
  static const red = Color(0xfff38ba8);
  static const mauve = Color(0xffcba6f7);
  static const teal = Color(0xff94e2d5);
}

ThemeData buildRemoteTheme() {
  final scheme =
      ColorScheme.fromSeed(
        seedColor: Mocha.blue,
        brightness: Brightness.dark,
      ).copyWith(
        primary: Mocha.blue,
        onPrimary: Mocha.mantle,
        secondary: Mocha.mauve,
        onSecondary: Mocha.mantle,
        surface: Mocha.base,
        onSurface: Mocha.text,
        error: Mocha.red,
        onError: Mocha.mantle,
      );
  return ThemeData(
    useMaterial3: true,
    colorScheme: scheme,
    scaffoldBackgroundColor: Mocha.base,
    canvasColor: Mocha.base,
    dividerColor: Mocha.overlay,
    appBarTheme: const AppBarTheme(
      backgroundColor: Mocha.base,
      foregroundColor: Mocha.text,
      centerTitle: false,
      elevation: 0,
    ),
    inputDecorationTheme: InputDecorationTheme(
      filled: true,
      fillColor: Mocha.surface,
      border: OutlineInputBorder(
        borderRadius: BorderRadius.circular(14),
        borderSide: BorderSide.none,
      ),
      enabledBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(14),
        borderSide: const BorderSide(color: Mocha.overlay),
      ),
      focusedBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(14),
        borderSide: const BorderSide(color: Mocha.blue, width: 1.4),
      ),
      contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 15),
    ),
    cardTheme: CardThemeData(
      color: Mocha.surface,
      elevation: 0,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(18)),
      margin: EdgeInsets.zero,
    ),
    listTileTheme: const ListTileThemeData(
      iconColor: Mocha.muted,
      textColor: Mocha.text,
      contentPadding: EdgeInsets.symmetric(horizontal: 16, vertical: 3),
    ),
  );
}
