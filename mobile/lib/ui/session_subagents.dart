import 'package:material_ui/material_ui.dart';

import '../remote/models.dart';
import 'theme.dart';

class SessionSubagents extends StatelessWidget {
  const SessionSubagents({
    required this.agents,
    required this.expanded,
    required this.keyboardOpen,
    required this.onToggle,
    required this.onOpenAgent,
    super.key,
  });

  /// Pass only agents whose wire status is `running`.
  final List<RemoteAgent> agents;
  final bool expanded;
  final bool keyboardOpen;
  final VoidCallback onToggle;
  final ValueChanged<RemoteAgent> onOpenAgent;

  @override
  Widget build(BuildContext context) {
    if (agents.isEmpty) return const SizedBox.shrink();
    final count = agents.length;
    return DecoratedBox(
      decoration: const BoxDecoration(
        color: Mocha.base,
        border: Border(top: BorderSide(color: Mocha.surface)),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Semantics(
            button: true,
            expanded: expanded,
            label: '$count 个运行中的子 Agent',
            child: InkWell(
              onTap: onToggle,
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 14,
                  vertical: 7,
                ),
                child: Row(
                  children: [
                    const Icon(
                      Icons.account_tree_outlined,
                      size: 16,
                      color: Mocha.blue,
                    ),
                    const SizedBox(width: 7),
                    Expanded(
                      child: Text(
                        '$count 个子 Agent 正在运行',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          fontSize: 12,
                          color: Mocha.text,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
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
              constraints: BoxConstraints(maxHeight: keyboardOpen ? 96 : 152),
              child: ListView.builder(
                shrinkWrap: true,
                padding: const EdgeInsets.only(bottom: 4),
                itemCount: agents.length,
                itemBuilder: (context, index) {
                  final agent = agents[index];
                  final activity = agent.activity?.trim();
                  return Material(
                    color: Mocha.base,
                    child: ListTile(
                      dense: true,
                      visualDensity: VisualDensity.compact,
                      minVerticalPadding: 0,
                      contentPadding: const EdgeInsets.symmetric(
                        horizontal: 14,
                      ),
                      leading: const Icon(
                        Icons.circle,
                        size: 8,
                        color: Mocha.green,
                      ),
                      title: Text(
                        agent.title.isEmpty ? '子 Agent' : agent.title,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 12, color: Mocha.text),
                      ),
                      subtitle: Text(
                        activity == null || activity.isEmpty
                            ? '运行中'
                            : '运行中 · $activity',
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          fontSize: 11,
                          color: Mocha.muted,
                        ),
                      ),
                      onTap: () => onOpenAgent(agent),
                    ),
                  );
                },
              ),
            ),
        ],
      ),
    );
  }
}
