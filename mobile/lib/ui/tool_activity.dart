import 'package:material_ui/material_ui.dart';

import '../remote/models.dart';
import 'terminal_title.dart';
import 'theme.dart';

const _toolIcons = <String, IconData>{
  'read': IconData(0xf15b, fontFamily: 'OmpSymbols'),
  'write': IconData(0xea7f, fontFamily: 'OmpSymbols'),
  'writefile': IconData(0xea7f, fontFamily: 'OmpSymbols'),
  'env': IconData(0xeb51, fontFamily: 'OmpSymbols'),
  'grep': IconData(0xf002, fontFamily: 'OmpSymbols'),
  'glob': IconData(0xf002, fontFamily: 'OmpSymbols'),
  'find': IconData(0xf002, fontFamily: 'OmpSymbols'),
  'ast_grep': IconData(0xf002, fontFamily: 'OmpSymbols'),
  'search': IconData(0xf002, fontFamily: 'OmpSymbols'),
  'run': IconData(0xebca, fontFamily: 'OmpSymbols'),
  'bash': IconData(0xebca, fontFamily: 'OmpSymbols'),
  'todo': IconData(0xeab3, fontFamily: 'OmpSymbols'),
  'todowrite': IconData(0xeab3, fontFamily: 'OmpSymbols'),
  'todoread': IconData(0xeab3, fontFamily: 'OmpSymbols'),
  'tool_define': IconData(0xf0ad, fontFamily: 'OmpSymbols'),
  'log': IconData(0xf0eab, fontFamily: 'OmpSymbols'),
  'phase': IconData(0xf08d, fontFamily: 'OmpSymbols'),
  'output': IconData(0xf08b, fontFamily: 'OmpSymbols'),
  'pip': IconData(0xf487, fontFamily: 'OmpSymbols'),
  'cd': IconData(0xf115, fontFamily: 'OmpSymbols'),
  'pwd': IconData(0xf115, fontFamily: 'OmpSymbols'),
  'ls': IconData(0xf115, fontFamily: 'OmpSymbols'),
  'time': IconData(0xf017, fontFamily: 'OmpSymbols'),
  'timeit': IconData(0xf017, fontFamily: 'OmpSymbols'),
  'reset': IconData(0xf0709, fontFamily: 'OmpSymbols'),
  'workpool': IconData(0xf0c0, fontFamily: 'OmpSymbols'),
  'mcp_progress': IconData(0xeb2d, fontFamily: 'OmpSymbols'),
  'commit': IconData(0xf1d3, fontFamily: 'OmpSymbols'),
  'dsm': IconData(0xf0f1, fontFamily: 'OmpSymbols'),
  'browser': IconData(0xf0ac, fontFamily: 'OmpSymbols'),
  'computer': IconData(0xf108, fontFamily: 'OmpSymbols'),
  'archive': IconData(0xf02da, fontFamily: 'OmpSymbols'),
  'ratchet': IconData(0xf132, fontFamily: 'OmpSymbols'),
  'edit': IconData(0xea73, fontFamily: 'OmpSymbols'),
  'apply_patch': IconData(0xea73, fontFamily: 'OmpSymbols'),
  'ast_edit': IconData(0xea73, fontFamily: 'OmpSymbols'),
  'multiedit': IconData(0xea73, fontFamily: 'OmpSymbols'),
  'notebookedit': IconData(0xea73, fontFamily: 'OmpSymbols'),
  'ask': IconData(0xeac7, fontFamily: 'OmpSymbols'),
  'askuserquestion': IconData(0xeac7, fontFamily: 'OmpSymbols'),
  'task': IconData(0xf4a0, fontFamily: 'OmpSymbols'),
  'agent': IconData(0xf4a0, fontFamily: 'OmpSymbols'),
  'web_search': IconData(0xeb01, fontFamily: 'OmpSymbols'),
  'websearch': IconData(0xeb01, fontFamily: 'OmpSymbols'),
  'lsp': IconData(0xea61, fontFamily: 'OmpSymbols'),
  'debug': IconData(0xead8, fontFamily: 'OmpSymbols'),
  'github': IconData(0xea84, fontFamily: 'OmpSymbols'),
  'gitlab': IconData(0xf296, fontFamily: 'OmpSymbols'),
  'wait': IconData(0xeba2, fontFamily: 'OmpSymbols'),
  'goal': IconData(0xebf8, fontFamily: 'OmpSymbols'),
  'resolve': IconData(0xebb1, fontFamily: 'OmpSymbols'),
  'recall': IconData(0xeace, fontFamily: 'OmpSymbols'),
  'reflect': IconData(0xeace, fontFamily: 'OmpSymbols'),
  'retain': IconData(0xeace, fontFamily: 'OmpSymbols'),
  'learn': IconData(0xeace, fontFamily: 'OmpSymbols'),
  'memory': IconData(0xeace, fontFamily: 'OmpSymbols'),
  'eval': IconData(0xebaf, fontFamily: 'OmpSymbols'),
  'notebookread': IconData(0xf15b, fontFamily: 'OmpSymbols'),
  'webfetch': IconData(0xf15b, fontFamily: 'OmpSymbols'),
  'skill': IconData(0xf15b, fontFamily: 'OmpSymbols'),
};

const _defaultToolIcon = IconData(0xf0ad, fontFamily: 'OmpSymbols');
const _mcpToolIcon = IconData(0xeb2d, fontFamily: 'OmpSymbols');

(IconData, Color) _appearance(String title) {
  final name = title.toLowerCase();
  final icon =
      _toolIcons[name] ??
      (name.startsWith('mcp__') ? _mcpToolIcon : _defaultToolIcon);
  final color = switch (name) {
    'read' || 'notebookread' || 'webfetch' || 'skill' => Mocha.blue,
    'write' ||
    'writefile' ||
    'edit' ||
    'apply_patch' ||
    'ast_edit' ||
    'multiedit' ||
    'notebookedit' => Mocha.peach,
    'bash' || 'run' || 'eval' => Mocha.green,
    'task' || 'agent' => Mocha.mauve,
    'todo' || 'todowrite' || 'todoread' => Mocha.teal,
    'wait' => Mocha.yellow,
    'find' ||
    'glob' ||
    'grep' ||
    'ast_grep' ||
    'search' ||
    'web_search' => Mocha.blue,
    _ => Mocha.muted,
  };
  return (icon, color);
}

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
            SizedBox(width: 18, child: Icon(glyph, size: 15, color: color)),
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
