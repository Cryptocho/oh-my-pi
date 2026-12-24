import 'package:material_ui/material_ui.dart';

import '../remote/models.dart';
import 'terminal_title.dart';
import 'theme.dart';

/// Older desktops sent a history line followed by arbitrary tool output.
/// Only preview a relative file target or the output count, never the body,
/// serialized arguments or shell command.
String _summary(RemoteBlock block) {
  final summary = block.summary?.trim();
  if (summary != null && summary.isNotEmpty) return summary;
  final end = block.text.indexOf('\n');
  final head = end < 0 ? block.text : block.text.substring(0, end);
  final target = RegExp(
    r'^→ (?:read|write|edit)\(([\p{L}\w.~-][\p{L}\w./:~-]*)\) ⇒ ',
    unicode: true,
  ).firstMatch(head)?[1];
  if (target != null &&
      !RegExp(r'^[A-Za-z]:/').hasMatch(target) &&
      !target.contains('://') &&
      !target.split('/').contains('..')) {
    return target;
  }
  final lines = RegExp(r' ⇒ (?:ok|error) · (\d+) lines?\b')
      .firstMatch(head)?[1];
  if (lines != null) return '输出 $lines 行';
  if (block.attachments?.isNotEmpty ?? false) {
    return '${block.attachments!.length} 张图片';
  }
  return switch (block.state) {
    'running' => '运行中',
    'error' => '执行失败',
    _ => '查看详情',
  };
}

(String, Color) _appearance(String title) => switch (title) {
  'read' => ('\uf02d', Mocha.blue),
  'write' || 'edit' || 'apply_patch' => ('\uf040', Mocha.peach),
  'bash' || 'eval' => ('\uf120', Mocha.green),
  'task' => ('\uf0e8', Mocha.mauve),
  'todo' => ('\uf0ae', Mocha.teal),
  'wait' => ('\uf017', Mocha.yellow),
  'find' || 'glob' || 'grep' || 'web_search' => ('\uf002', Mocha.blue),
  _ => ('\uf0ad', Mocha.muted),
};

class ToolFold extends StatelessWidget {
  const ToolFold({
    super.key,
    required this.count,
    required this.hidden,
    required this.expanded,
    required this.onTap,
  });

  final int count;
  final int hidden;
  final bool expanded;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) => Semantics(
    button: true,
    expanded: expanded,
    child: InkWell(
      onTap: onTap,
      child: Container(
        constraints: const BoxConstraints(minHeight: 48),
        padding: const EdgeInsets.symmetric(horizontal: 12),
        decoration: const BoxDecoration(
          border: Border(bottom: BorderSide(color: Mocha.surface)),
        ),
        child: Row(
          children: [
            const Icon(Icons.layers_outlined, size: 17, color: Mocha.muted),
            const SizedBox(width: 8),
            Expanded(
              flex: 6,
              child: Text(
                '$count 次工具调用',
                style: const TextStyle(fontSize: 12, color: Mocha.muted),
              ),
            ),
            Expanded(
              flex: 5,
              child: Text(
                expanded ? '收起' : '再显示 $hidden 条',
                textAlign: TextAlign.end,
                style: const TextStyle(fontSize: 12, color: Mocha.blue),
              ),
            ),
            const SizedBox(width: 4),
            Icon(
              expanded ? Icons.expand_less : Icons.expand_more,
              size: 15,
              color: Mocha.blue,
            ),
          ],
        ),
      ),
    ),
  );
}

class ToolActivity extends StatelessWidget {
  const ToolActivity({
    super.key,
    required this.block,
    required this.first,
    required this.last,
    required this.fold,
    required this.expanded,
    required this.onTap,
    required this.onLongPress,
    required this.child,
  });

  final RemoteBlock block;
  final bool first;
  final bool last;
  final ToolFold? fold;
  final bool expanded;
  final VoidCallback onTap;
  final VoidCallback onLongPress;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final title = block.title ?? '工具';
    final (glyph, color) = _appearance(title);
    final summary = _summary(block);
    final (state, indicator) = switch (block.state) {
      'running' => (
        '运行中',
        const SizedBox.square(
          dimension: 11,
          child: CircularProgressIndicator(strokeWidth: 1.5),
        ),
      ),
      'done' => (
        '已完成',
        const Icon(Icons.check_rounded, size: 14, color: Mocha.green),
      ),
      'error' => (
        '失败',
        const Icon(Icons.error_outline, size: 15, color: Mocha.red),
      ),
      _ => (null, null),
    };
    final label = Row(
      children: [
        SizedBox(
          width: 18,
          child: Text(
            glyph,
            textScaler: TextScaler.noScaling,
            textAlign: TextAlign.center,
            style: terminalTypeface.copyWith(color: color, fontSize: 15),
          ),
        ),
        const SizedBox(width: 8),
        SizedBox(
          width:
              MediaQuery.textScalerOf(context).scale(13).clamp(13.0, 19.0) *
              4.1,
          child: Text(
            title,
            maxLines: expanded ? null : 1,
            overflow: expanded ? null : TextOverflow.ellipsis,
            style: terminalTypeface.copyWith(
              fontSize: 13,
              fontWeight: FontWeight.w600,
              color: color,
            ),
          ),
        ),
        const SizedBox(width: 5),
        Expanded(
          child: Text(
            summary,
            maxLines: expanded ? null : 1,
            overflow: expanded ? null : TextOverflow.ellipsis,
            style: terminalTypeface.copyWith(
              fontSize: 13,
              color: block.state == 'error' ? Mocha.red : Mocha.text,
            ),
          ),
        ),
        const SizedBox(width: 6),
        ?indicator,
        const SizedBox(width: 5),
        Icon(
          expanded ? Icons.keyboard_arrow_up : Icons.keyboard_arrow_right,
          size: 14,
          color: Mocha.muted,
        ),
      ],
    );
    const round = Radius.circular(14);
    return Padding(
      padding: EdgeInsets.fromLTRB(10, first ? 8 : 0, 10, last ? 8 : 0),
      child: Material(
        color: Mocha.base,
        borderRadius: BorderRadius.vertical(
          top: first ? round : Radius.zero,
          bottom: last ? round : Radius.zero,
        ),
        clipBehavior: Clip.antiAlias,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            ?fold,
            Semantics(
              button: true,
              expanded: expanded,
              label: [title, if (summary != state) ?state, summary].join('，'),
              onLongPressHint: '选择回退目标',
              child: InkWell(
                onTap: onTap,
                onLongPress: onLongPress,
                child: ExcludeSemantics(
                  child: Container(
                    constraints: const BoxConstraints(minHeight: 48),
                    padding: const EdgeInsets.symmetric(
                      horizontal: 11,
                      vertical: 6,
                    ),
                    child: label,
                  ),
                ),
              ),
            ),
            if (expanded)
              Padding(
                padding: const EdgeInsets.fromLTRB(10, 0, 10, 10),
                child: child,
              ),
          ],
        ),
      ),
    );
  }
}
