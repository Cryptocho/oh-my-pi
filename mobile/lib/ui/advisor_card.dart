import 'package:material_ui/material_ui.dart';

import 'theme.dart';

typedef _Note = ({String advisor, String? severity, String body});

// formatAdvisorBatchContent emits flat, escaped text elements. The optional
// aggregate review preamble and the guidance attribute are for the model only.
final _advisory = RegExp(
  r'<advisory\b([^>]*)>(.*?)(?:</advisory>|$)',
  dotAll: true,
);
final _advisor = RegExp(r'\badvisor="([^"]*)"');
final _severity = RegExp(r'\bseverity="([^"]*)"');

String _unescape(String value) => value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');

List<_Note> _notes(String text) {
  final notes = <_Note>[];
  for (final match in _advisory.allMatches(text)) {
    final attributes = match[1]!;
    final name = _advisor.firstMatch(attributes)?[1]?.trim();
    final body = match[2]!.trim();
    if (body.isEmpty) continue;
    notes.add((
      advisor: name == null || name.isEmpty ? 'Advisor' : _unescape(name),
      severity: _severity.firstMatch(attributes)?[1] ?? 'nit',
      body: _unescape(body),
    ));
  }
  if (notes.isNotEmpty) return notes;

  // Older hosts sometimes clipped the message before the first note.
  final content = text.trim();
  final incomplete =
      content.startsWith('The following is an aggregated review') ||
      content.startsWith('<advisory');
  return [
    (
      advisor: 'Advisor',
      severity: null,
      body: incomplete ? '电脑端未发来建议正文' : content,
    ),
  ];
}

class AdvisorCard extends StatelessWidget {
  const AdvisorCard({
    super.key,
    required this.text,
    required this.expanded,
    required this.onToggle,
    required this.onLongPress,
    required this.contextMenuBuilder,
  });

  final String text;
  final bool expanded;
  final VoidCallback onToggle;
  final VoidCallback onLongPress;
  final EditableTextContextMenuBuilder contextMenuBuilder;

  static const _previewLines = 4;

  @override
  Widget build(BuildContext context) {
    final notes = _notes(text);
    final style = DefaultTextStyle.of(context).style.copyWith(
      color: Mocha.text,
      fontSize: 14,
      height: 1.45,
      fontFamilyFallback: const ['OmpTitle'],
    );
    return LayoutBuilder(
      builder: (context, constraints) {
        final overflow = notes.any((note) {
          final painter = TextPainter(
            text: TextSpan(text: note.body, style: style),
            textDirection: Directionality.of(context),
            textScaler: MediaQuery.textScalerOf(context),
            maxLines: _previewLines,
          )..layout(maxWidth: constraints.maxWidth);
          final clipped = painter.didExceedMaxLines;
          painter.dispose();
          return clipped;
        });
        return Semantics(
          button: overflow,
          expanded: overflow ? expanded : null,
          child: Material(
            type: MaterialType.transparency,
            child: InkWell(
              onTap: overflow ? onToggle : null,
              onLongPress: onLongPress,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (final (index, note) in notes.indexed) ...[
                    if (index > 0)
                      const Divider(height: 18, color: Mocha.surface),
                    _Header(note: note),
                    const SizedBox(height: 5),
                    if (overflow && !expanded)
                      Text(
                        note.body,
                        maxLines: _previewLines,
                        overflow: TextOverflow.ellipsis,
                        style: style,
                      )
                    else
                      SelectableText(
                        note.body,
                        style: style,
                        contextMenuBuilder: contextMenuBuilder,
                      ),
                  ],
                  if (overflow)
                    Padding(
                      padding: const EdgeInsets.only(top: 5),
                      child: Row(
                        mainAxisAlignment: MainAxisAlignment.end,
                        children: [
                          Text(
                            expanded ? '收起' : '展开全文',
                            style: const TextStyle(
                              color: Mocha.blue,
                              fontSize: 12,
                            ),
                          ),
                          Icon(
                            expanded ? Icons.expand_less : Icons.expand_more,
                            size: 17,
                            color: Mocha.blue,
                          ),
                        ],
                      ),
                    ),
                ],
              ),
            ),
          ),
        );
      },
    );
  }
}

class _Header extends StatelessWidget {
  const _Header({required this.note});

  final _Note note;

  @override
  Widget build(BuildContext context) {
    final severity = switch (note.severity) {
      'blocker' => ('阻断', Icons.block_rounded, Mocha.red),
      'concern' => ('注意', Icons.warning_amber_rounded, Mocha.peach),
      'nit' => ('建议', Icons.lightbulb_outline_rounded, Mocha.blue),
      _ => null,
    };
    return Row(
      children: [
        const Icon(Icons.shield_outlined, size: 16, color: Mocha.mauve),
        const SizedBox(width: 6),
        Expanded(
          child: Text(
            note.advisor,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(
              color: Mocha.mauve,
              fontSize: 13,
              fontWeight: FontWeight.w600,
            ),
          ),
        ),
        if (severity case (final label, final icon, final color)) ...[
          const SizedBox(width: 8),
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
            decoration: BoxDecoration(
              color: color.withValues(alpha: .12),
              borderRadius: BorderRadius.circular(8),
            ),
            child: Row(
              children: [
                Icon(icon, size: 14, color: color),
                const SizedBox(width: 4),
                Text(
                  label,
                  style: TextStyle(
                    color: color,
                    fontSize: 12,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ],
            ),
          ),
        ],
      ],
    );
  }
}
