import 'package:material_ui/material_ui.dart';

import '../remote/models.dart';
import 'session_strip.dart';
import 'terminal_title.dart';
import 'theme.dart';

class SessionTodos extends StatelessWidget {
  const SessionTodos({
    required this.todos,
    required this.expanded,
    required this.maxBodyHeight,
    required this.onToggle,
    super.key,
  });

  final List<RemoteTodo> todos;
  final bool expanded;
  final double maxBodyHeight;
  final VoidCallback onToggle;

  @override
  Widget build(BuildContext context) {
    if (todos.isEmpty) return const SizedBox.shrink();
    final current =
        todos.where((t) => t.status == 'in_progress').firstOrNull ??
        todos.where((t) => t.status == 'pending').firstOrNull;
    return SessionStrip(
      icon: const Icon(Icons.checklist_rounded, size: 16, color: Mocha.teal),
      title: Row(
        spacing: 7,
        children: [
          Text(
            'TODO',
            style: terminalTypeface.copyWith(
              color: Mocha.mauve,
              fontWeight: FontWeight.bold,
              fontSize: 14,
            ),
          ),
          _Progress(todos),
          if (!expanded && current != null)
            Expanded(child: _Task(current, compact: true)),
        ],
      ),
      expanded: expanded,
      onToggle: onToggle,
      maxBodyHeight: maxBodyHeight,
      body: (_) => ListView(
        shrinkWrap: true,
        primary: false,
        padding: const EdgeInsets.fromLTRB(16, 0, 14, 6),
        children: todoRows(todos, compact: true),
      ),
    );
  }
}

class _Progress extends StatelessWidget {
  const _Progress(this.items);
  final List<RemoteTodo> items;

  @override
  Widget build(BuildContext context) => Text(
    '${items.where((t) => t.closed).length}/${items.length}',
    style: terminalTypeface.copyWith(fontSize: 13, color: Mocha.muted),
  );
}

List<Widget> todoRows(List<RemoteTodo> todos, {bool compact = false}) {
  final phases = <String, List<RemoteTodo>>{};
  for (final todo in todos) {
    (phases[todo.phase?.trim() ?? ''] ??= []).add(todo);
  }
  return [
    for (final phase in phases.entries) ...[
      if (phase.key.isNotEmpty)
        Row(
          spacing: 6,
          children: [
            Flexible(
              child: Text(
                phase.key,
                maxLines: compact ? 1 : null,
                overflow: compact ? TextOverflow.ellipsis : null,
                style: const TextStyle(
                  fontSize: 12,
                  height: 1.75,
                  color: Mocha.mauve,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
            _Progress(phase.value),
          ],
        ),
      for (final todo in phase.value)
        CustomPaint(
          painter: _Branch(todo == phase.value.last),
          child: Padding(
            padding: const EdgeInsets.only(left: 22),
            child: _Task(todo, compact: compact),
          ),
        ),
    ],
  ];
}

class _Branch extends CustomPainter {
  const _Branch(this.last);
  final bool last;

  @override
  void paint(Canvas canvas, Size size) {
    final line = Paint()
      ..color = Mocha.muted.withValues(alpha: .45)
      ..strokeWidth = 1;
    final middle = size.height / 2;
    canvas.drawLine(
      const Offset(6, 0),
      Offset(6, last ? middle : size.height),
      line,
    );
    canvas.drawLine(Offset(6, middle), Offset(18, middle), line);
  }

  @override
  bool shouldRepaint(_Branch oldDelegate) => last != oldDelegate.last;
}

class _Task extends StatelessWidget {
  const _Task(this.todo, {required this.compact});
  final RemoteTodo todo;
  final bool compact;

  @override
  Widget build(BuildContext context) {
    final (icon, color, label) = switch (todo.status) {
      'completed' => (Icons.check_rounded, Mocha.green, '已完成'),
      'abandoned' => (Icons.close_rounded, Mocha.red, '已放弃'),
      'in_progress' => (Icons.play_arrow_rounded, Mocha.mauve, '进行中'),
      _ => (Icons.check_box_outline_blank_rounded, Mocha.muted, '待办'),
    };
    return Row(
      spacing: 5,
      children: [
        Icon(icon, size: 14, color: color, semanticLabel: label),
        Expanded(
          child: Text(
            todo.text,
            maxLines: compact ? 1 : null,
            overflow: compact ? TextOverflow.ellipsis : null,
            style: TextStyle(
              fontSize: 12,
              height: 1.75,
              color: todo.closed ? Mocha.muted : Mocha.text,
              decoration: todo.closed ? TextDecoration.lineThrough : null,
            ),
          ),
        ),
      ],
    );
  }
}
