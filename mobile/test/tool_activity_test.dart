import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/ui/tool_activity.dart';

void main() {
  testWidgets('tool activity icons use the CLI Nerd tool mapping', (
    tester,
  ) async {
    const expectedGlyphs = <String, int>{
      'read': 0xf15b,
      'write': 0xea7f,
      'writefile': 0xea7f,
      'env': 0xeb51,
      'grep': 0xf002,
      'glob': 0xf002,
      'find': 0xf002,
      'ast_grep': 0xf002,
      'run': 0xebca,
      'bash': 0xebca,
      'todo': 0xeab3,
      'tool_define': 0xf0ad,
      'log': 0xf0eab,
      'phase': 0xf08d,
      'output': 0xf08b,
      'pip': 0xf487,
      'cd': 0xf115,
      'pwd': 0xf115,
      'ls': 0xf115,
      'time': 0xf017,
      'timeit': 0xf017,
      'reset': 0xf0709,
      'workpool': 0xf0c0,
      'mcp_progress': 0xeb2d,
      'commit': 0xf1d3,
      'dsm': 0xf0f1,
      'browser': 0xf0ac,
      'computer': 0xf108,
      'archive': 0xf02da,
      'ratchet': 0xf132,
      'edit': 0xea73,
      'apply_patch': 0xea73,
      'ast_edit': 0xea73,
      'ask': 0xeac7,
      'task': 0xf4a0,
      'web_search': 0xeb01,
      'lsp': 0xea61,
      'debug': 0xead8,
      'github': 0xea84,
      'gitlab': 0xf296,
      'wait': 0xeba2,
      'goal': 0xebf8,
      'resolve': 0xebb1,
      'recall': 0xeace,
      'reflect': 0xeace,
      'retain': 0xeace,
      'learn': 0xeace,
      'eval': 0xebaf,
      'agent': 0xf4a0,
      'search': 0xf002,
      'todowrite': 0xeab3,
      'todoread': 0xeab3,
      'multiedit': 0xea73,
      'notebookedit': 0xea73,
      'askuserquestion': 0xeac7,
      'websearch': 0xeb01,
      'notebookread': 0xf15b,
      'webfetch': 0xf15b,
      'skill': 0xf15b,
      'memory': 0xeace,
    };

    for (final entry in expectedGlyphs.entries) {
      await tester.pumpWidget(_toolActivity(entry.key));
      final icon = tester.widget<Icon>(find.byType(Icon).first);
      expect(icon.icon!.codePoint, entry.value, reason: entry.key);
      expect(icon.icon!.fontFamily, 'OmpSymbols', reason: entry.key);
    }
  });

  testWidgets('MCP tools get their CLI icon and unknown tools get a wrench', (
    tester,
  ) async {
    for (final entry in const {
      'mcp__server__tool': 0xeb2d,
      'manage_skill': 0xf0ad,
      'checkpoint': 0xf0ad,
      'rewind': 0xf0ad,
      'context_notes': 0xf0ad,
      'new_context': 0xf0ad,
      'security_scan': 0xf0ad,
      'think': 0xf0ad,
      'yield': 0xf0ad,
      'video_read': 0xf0ad,
      'unknown_tool': 0xf0ad,
    }.entries) {
      await tester.pumpWidget(_toolActivity(entry.key));
      final icon = tester.widget<Icon>(find.byType(Icon).first);
      expect(icon.icon!.codePoint, entry.value, reason: entry.key);
      expect(icon.icon!.fontFamily, 'OmpSymbols', reason: entry.key);
    }
  });
}

Widget _toolActivity(String title) => MaterialApp(
  home: Scaffold(
    body: ToolActivity(
      block: RemoteBlock(blockId: 'test', kind: 'tool', text: '', title: title),
      first: true,
      last: true,
      fold: null,
      onLongPress: () {},
      attachments: const [],
    ),
  ),
);
