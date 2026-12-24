import 'package:material_ui/material_ui.dart';

import '../remote/models.dart';
import 'session_strip.dart';
import 'theme.dart';

class SessionSubagents extends StatelessWidget {
  const SessionSubagents({
    required this.agents,
    required this.expanded,
    required this.maxBodyHeight,
    required this.onToggle,
    required this.onOpenAgent,
    super.key,
  });

  /// Pass only agents whose wire status is `running`.
  final List<RemoteAgent> agents;
  final bool expanded;
  final double maxBodyHeight;
  final VoidCallback onToggle;
  final ValueChanged<RemoteAgent> onOpenAgent;

  @override
  Widget build(BuildContext context) {
    if (agents.isEmpty) return const SizedBox.shrink();
    return SessionStrip(
      icon: const Icon(
        Icons.account_tree_outlined,
        size: 16,
        color: Mocha.blue,
      ),
      title: Text(
        '${agents.length} 个子 Agent 正在运行',
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: const TextStyle(
          fontSize: 12,
          color: Mocha.text,
          fontWeight: FontWeight.w600,
        ),
      ),
      expanded: expanded,
      onToggle: onToggle,
      maxBodyHeight: maxBodyHeight,
      body: (_) => ListView.builder(
        shrinkWrap: true,
        primary: false,
        padding: const EdgeInsets.only(bottom: 4),
        itemCount: agents.length,
        itemBuilder: (context, index) {
          final agent = agents[index];
          final activity = agent.activity?.trim();
          return ListTile(
            dense: true,
            visualDensity: VisualDensity.compact,
            minVerticalPadding: 0,
            contentPadding: const EdgeInsets.symmetric(horizontal: 14),
            leading: const Icon(Icons.circle, size: 8, color: Mocha.green),
            title: Text(
              agent.title.isEmpty ? '子 Agent' : agent.title,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(fontSize: 12, color: Mocha.text),
            ),
            subtitle: Text(
              activity == null || activity.isEmpty ? '运行中' : '运行中 · $activity',
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(fontSize: 11, color: Mocha.muted),
            ),
            onTap: () => onOpenAgent(agent),
          );
        },
      ),
    );
  }
}
