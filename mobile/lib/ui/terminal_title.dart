import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../remote/models.dart';
import 'theme.dart';

/// Iosevka Nerd Font for terminal text; Android supplies CJK and emoji.
const terminalTypeface = TextStyle(
  fontFamily: 'OmpTitle',
  fontFamilyFallback: ['monospace'],
  fontWeight: FontWeight.normal,
  letterSpacing: 0,
);

/// Mirror buildTerminalTitleWithState in coding-agent/src/utils/title-generator.ts.
/// The desktop already supplies the icon, code and body as one session name.
class TerminalTitle extends StatelessWidget {
  const TerminalTitle({required this.status, required this.live, super.key});

  final InstanceStatus status;
  final bool live;

  @override
  Widget build(BuildContext context) {
    final label = status.title.isEmpty ? status.project : status.title;
    final animate =
        live &&
        status.state == InstanceState.working &&
        TickerMode.valuesOf(context).enabled &&
        !MediaQuery.disableAnimationsOf(context);
    return LayoutBuilder(
      builder: (context, constraints) {
        // Two terminal cells per em. Keep 36 cells in view on compact app bars.
        final size = (constraints.maxWidth / 18).clamp(12.0, 14.0);
        Widget title(String separator) => Text(
          label.isEmpty ? 'π $separator' : 'π $separator $label',
          semanticsLabel: label,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: terminalTypeface.copyWith(
            fontSize: size,
            color: Mocha.text,
            height: 1.4,
          ),
        );
        if (animate) return _WorkingTitle(builder: title);
        return title(switch (status.state) {
          InstanceState.idle => '>',
          InstanceState.waiting => '!',
          InstanceState.working => ':',
        });
      },
    );
  }
}

class _WorkingTitle extends StatefulWidget {
  const _WorkingTitle({required this.builder});
  final Widget Function(String) builder;

  @override
  State<_WorkingTitle> createState() => _WorkingTitleState();
}

class _WorkingTitleState extends State<_WorkingTitle> {
  static const _frames = '⠙⠸⢰⣠⣄⡆⠇⠋';
  late final Timer _timer;

  @override
  void initState() {
    super.initState();
    _timer = Timer.periodic(
      const Duration(milliseconds: 250),
      (_) => setState(() {}),
    );
  }

  @override
  void dispose() {
    _timer.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) =>
      widget.builder(_frames[_timer.tick % _frames.length]);
}
