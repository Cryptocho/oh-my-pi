import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/ui/terminal_title.dart';

void main() {
  const card = '\u{f048b} SERVER: 修复子 Agent 消息隐藏';
  TestWidgetsFlutterBinding.ensureInitialized();

  setUpAll(() async {
    final loader = FontLoader('OmpTitle')
      ..addFont(rootBundle.load('assets/fonts/OmpTitle.ttf'));
    await loader.load();
  });

  testWidgets('terminal state wraps the verbatim desktop label', (
    tester,
  ) async {
    Future<void> show(
      InstanceState state, {
      String title = card,
      bool live = true,
      bool reduceMotion = false,
    }) => tester.pumpWidget(
      MediaQuery(
        data: MediaQueryData(disableAnimations: reduceMotion),
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: TerminalTitle(
            status: InstanceStatus(
              sessionId: 'session',
              project: 'oh-my-pi',
              title: title,
              state: state,
            ),
            live: live,
          ),
        ),
      ),
    );

    await show(InstanceState.working);
    for (final frame in '⠙⠸⢰⣠⣄⡆⠇⠋⠙'.split('')) {
      expect(find.text('π $frame $card'), findsOneWidget);
      await tester.pump(const Duration(milliseconds: 250));
    }
    await show(InstanceState.working, reduceMotion: true);
    expect(find.text('π : $card'), findsOneWidget);
    await show(InstanceState.working, live: false);
    await tester.pump(const Duration(seconds: 1));
    expect(find.text('π : $card'), findsOneWidget);
    await show(InstanceState.waiting);
    expect(find.text('π ! $card'), findsOneWidget);
    const manual = 'π · SERVER: 原名  e\u0301 / 未重写';
    await show(InstanceState.idle, title: manual);
    expect(find.text('π > $manual'), findsOneWidget);
    await show(InstanceState.idle, title: '');
    expect(find.text('π > oh-my-pi'), findsOneWidget);
  });

  test('title font has both Nerd server glyphs and fixed spinner cells', () {
    final painter = TextPainter(textDirection: TextDirection.ltr);
    addTearDown(painter.dispose);
    double width(String glyph) {
      painter.text = TextSpan(
        text: glyph,
        style: terminalTypeface.copyWith(fontSize: 40),
      );
      painter.layout();
      return painter.width;
    }

    // Iosevka uses half-em text cells. Its two server icons have distinct
    // advances; either missing would produce the test fallback's full em.
    expect(width('π⠙⠸⢰⣠⣄⡆⠇⠋'), closeTo(9 * 20, 0.5));
    expect(width('\uf233'), closeTo(37, 0.5));
    expect(width('\u{f048b}'), closeTo(30, 0.5));
  });
}
