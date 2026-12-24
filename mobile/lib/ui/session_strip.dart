import 'package:material_ui/material_ui.dart';

import 'theme.dart';

class SessionStrip extends StatelessWidget {
  const SessionStrip({
    required this.icon,
    required this.title,
    required this.expanded,
    required this.onToggle,
    required this.maxBodyHeight,
    required this.body,
    super.key,
  });

  final Icon icon;
  final Widget title;
  final bool expanded;
  final VoidCallback onToggle;
  final double maxBodyHeight;
  final WidgetBuilder body;

  @override
  Widget build(BuildContext context) => Material(
    color: Mocha.base,
    shape: const Border(top: BorderSide(color: Mocha.surface)),
    child: Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        Semantics(
          button: true,
          expanded: expanded,
          child: InkWell(
            onTap: onToggle,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 7),
              child: Row(
                spacing: 7,
                children: [
                  icon,
                  Expanded(child: title),
                  Icon(
                    expanded
                        ? Icons.keyboard_arrow_down_rounded
                        : Icons.keyboard_arrow_up_rounded,
                    size: 18,
                    color: Mocha.muted,
                  ),
                ],
              ),
            ),
          ),
        ),
        if (expanded)
          ConstrainedBox(
            constraints: BoxConstraints(maxHeight: maxBodyHeight),
            child: body(context),
          ),
      ],
    ),
  );
}
