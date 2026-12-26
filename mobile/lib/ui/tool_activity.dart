import 'package:material_ui/material_ui.dart';

import '../remote/models.dart';
import 'terminal_title.dart';
import 'theme.dart';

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
    required this.onLongPress,
    required this.attachments,
  });

  final RemoteBlock block;
  final bool first;
  final bool last;
  final ToolFold? fold;
  final VoidCallback onLongPress;
  final List<Widget> attachments;

  @override
  Widget build(BuildContext context) {
    final title = block.title ?? '工具';
    final (glyph, color) = _appearance(title);
    final intent = block.intent?.trim();
    final summary = block.summary?.trim();
    final description = intent != null && intent.isNotEmpty
        ? intent
        : summary != null && summary.isNotEmpty
        ? summary
        : null;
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
      'timeout' => (
        '已超时',
        const Icon(Icons.close_rounded, size: 14, color: Mocha.red),
      ),
      'error' => (
        '失败',
        const Icon(Icons.error_outline, size: 15, color: Mocha.red),
      ),
      _ => (null, null),
    };
    final label = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        Row(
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
            Expanded(
              child: Text(
                title,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: terminalTypeface.copyWith(
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                  color: color,
                ),
              ),
            ),
            const SizedBox(width: 6),
            ?indicator,
          ],
        ),
        if (description != null)
          Padding(
            padding: const EdgeInsets.only(left: 26, top: 3),
            child: Text(
              description,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: terminalTypeface.copyWith(fontSize: 12, color: Mocha.text),
            ),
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
              label: [title, ?state, ?description].join('，'),
              onLongPressHint: '选择回退目标',
              child: InkWell(
                onLongPress: onLongPress,
                child: ExcludeSemantics(
                  child: Container(
                    padding: const EdgeInsets.fromLTRB(11, 6, 11, 8),
                    constraints: const BoxConstraints(minHeight: 48),
                    child: label,
                  ),
                ),
              ),
            ),
            if (attachments.isNotEmpty)
              Padding(
                padding: const EdgeInsets.fromLTRB(10, 0, 10, 8),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: attachments,
                ),
              ),
          ],
        ),
      ),
    );
  }
}
