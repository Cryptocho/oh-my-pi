import 'package:material_ui/material_ui.dart';

import '../remote/models.dart';
import 'theme.dart';

class SessionTransients extends StatelessWidget {
  const SessionTransients({required this.events, super.key});

  final List<RemoteTransientEvent> events;

  @override
  Widget build(BuildContext context) {
    final ircEvents = events
        .where(
          (event) =>
              event.kind == 'irc' &&
              (event.direction == 'incoming' || event.direction == 'relay'),
        )
        .toList(growable: false);
    if (ircEvents.isEmpty) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.fromLTRB(10, 5, 10, 0),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        spacing: 5,
        children: [
          for (final event in ircEvents)
            _TransientIrcCard(
              key: ValueKey('transient-${event.id}'),
              event: event,
            ),
        ],
      ),
    );
  }
}

class _TransientIrcCard extends StatelessWidget {
  const _TransientIrcCard({required this.event, super.key});

  final RemoteTransientEvent event;

  @override
  Widget build(BuildContext context) {
    final isRelay = event.direction == 'relay';
    final tint = isRelay ? Mocha.mauve : Mocha.teal;
    final direction = isRelay ? 'IRC 中继 · 临时' : 'IRC 收件 · 临时';
    final route = [
      if (event.originLabel.isNotEmpty) event.originLabel,
      if (event.recipientLabel.isNotEmpty) event.recipientLabel,
    ].join(' → ');
    return Semantics(
      container: true,
      label: '$direction。$route。${event.text}',
      child: Card(
        margin: EdgeInsets.zero,
        color: Mocha.surface,
        shape: RoundedRectangleBorder(
          side: BorderSide(color: tint.withValues(alpha: .45)),
          borderRadius: BorderRadius.circular(12),
        ),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            spacing: 3,
            children: [
              Row(
                children: [
                  Icon(
                    isRelay
                        ? Icons.swap_horiz_rounded
                        : Icons.mark_chat_unread_outlined,
                    size: 15,
                    color: tint,
                  ),
                  const SizedBox(width: 6),
                  Text(
                    direction,
                    style: TextStyle(
                      color: tint,
                      fontSize: 11,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  if (route.isNotEmpty) ...[
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        route,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          color: Mocha.muted,
                          fontSize: 11,
                        ),
                      ),
                    ),
                  ],
                ],
              ),
              Text(
                event.text,
                maxLines: 3,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(color: Mocha.text, fontSize: 13),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
