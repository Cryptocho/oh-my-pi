import 'package:flutter/widgets.dart';
import 'package:material_ui/material_ui.dart';

import '../remote/models.dart';
import 'theme.dart';

class AgentSummaryDetails extends StatelessWidget {
  const AgentSummaryDetails({
    required this.agent,
    this.statusStyle,
    this.workMaxLines = 2,
    super.key,
  });

  final RemoteAgent agent;
  final TextStyle? statusStyle;
  final int workMaxLines;

  @override
  Widget build(BuildContext context) {
    final role = agent.displayRole;
    final roleDetail = role == null ? null : '类型：$role';
    final details = [
      _statusLabel(agent.status),
      ?agent.modelLabel,
      ?roleDetail,
    ];
    final work = agent.currentWork;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        Text(
          details.join(' · '),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style:
              statusStyle ?? const TextStyle(fontSize: 11, color: Mocha.muted),
        ),
        if (work != null)
          Text(
            work,
            maxLines: workMaxLines,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(fontSize: 11, color: Mocha.muted),
          ),
      ],
    );
  }

  String _statusLabel(String status) => switch (status) {
    'running' => '运行中',
    'idle' => '空闲',
    'parked' => '已暂停',
    'aborted' => '已中止',
    '' => '未知状态',
    _ => status,
  };
}
