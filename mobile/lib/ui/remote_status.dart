import 'package:material_ui/material_ui.dart';

import '../remote/models.dart';
import 'report_components.dart';
import 'terminal_title.dart';
import 'theme.dart';

/// Nerd preset in packages/tui/src/theme/data/symbols.json. Only these
/// static icons use the tree-shaken font, never the dynamic terminal text.
abstract final class RemoteGlyphs {
  static const _family = 'OmpSymbols';
  static const hub = IconData(0xf0e8, fontFamily: _family);
  static const controls = IconData(0xf1de, fontFamily: _family);
  static const more = IconData(0xf142, fontFamily: _family);
  static const model = IconData(0xec19, fontFamily: _family);
  static const context = IconData(0xe70f, fontFamily: _family);
  static const throughput = IconData(0xf0e4, fontFamily: _family);
  static const time = IconData(0xf017, fontFamily: _family);
  static const _branch = IconData(0xf126, fontFamily: _family);
  static const _cost = IconData(0xf155, fontFamily: _family);
  static const agents = IconData(0xf0c0, fontFamily: _family);
  static const _stop = IconData(0xf04d, fontFamily: _family);
}

class RemoteSessionTitle extends StatelessWidget {
  const RemoteSessionTitle({
    required this.instance,
    required this.status,
    required this.syncing,
    super.key,
  });

  final RemoteInstance instance;
  final InstanceStatus status;
  final bool syncing;

  @override
  Widget build(BuildContext context) {
    final (state, color) = syncing
        ? ('正在同步', Mocha.yellow)
        : switch (status.state) {
            InstanceState.working => ('工作中', Mocha.blue),
            InstanceState.waiting => ('等待回答', Mocha.yellow),
            InstanceState.idle => ('空闲', Mocha.green),
          };
    final host = [
      instance.ownerName,
      instance.computerLabel,
    ].where((name) => name.isNotEmpty).join(' / ');
    return Tooltip(
      richMessage: TextSpan(
        children: [
          TextSpan(text: status.title, style: terminalTypeface),
          if (host.isNotEmpty) TextSpan(text: '\n$host'),
        ],
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          TerminalTitle(status: status, live: !syncing),
          Text.rich(
            TextSpan(
              children: [
                TextSpan(
                  text: state,
                  style: TextStyle(color: color),
                ),
                if (host.isNotEmpty) TextSpan(text: '  ·  $host'),
              ],
            ),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: terminalTypeface.copyWith(color: Mocha.muted, fontSize: 12),
          ),
        ],
      ),
    );
  }
}

class RemoteStatusBand extends StatelessWidget {
  const RemoteStatusBand({
    required this.status,
    required this.onInterrupt,
    super.key,
  });

  final InstanceStatus status;
  final VoidCallback? onInterrupt;

  @override
  Widget build(BuildContext context) {
    final model = status.model;
    final effort = status.effort;
    final used = status.contextUsed;
    final limit = status.contextLimit;
    final elapsed = status.timeSpentMs ?? status.elapsedMs;
    final gitDirty = status.gitStatus?.isDirty ?? false;
    final sessionCost = status.sessionCost ?? status.cost;
    final tokenCounts = [
      status.inputTokens,
      status.outputTokens,
      status.cacheRead,
      status.cacheWrite,
    ];
    final tokenTotal =
        status.sessionTokens ??
        tokenCounts.nonNulls.fold<int>(0, (total, count) => total + count);
    final subagentTokens = status.sessionTokens == null
        ? null
        : status.subagentTokens;
    final ownTokens = tokenTotal - (subagentTokens ?? 0);
    final childTokens = subagentTokens ?? 0;
    final hasChildTokens = childTokens > 0;
    final tokenChildValue = hasChildTokens
        ? ' (+${reportTokens(childTokens)})'
        : '';
    final tokenChildLabel = hasChildTokens
        ? '（主会话：$ownTokens，子 Agent：$childTokens）'
        : '';
    final modelDialHealth = switch (status.modelDialRate) {
      final rate? when rate.isFinite && rate >= 0 && rate <= 1 =>
        (1 - rate) * 100,
      _ => null,
    };
    final primary = [
      if (model != null || effort != null)
        _Metric(
          RemoteGlyphs.model,
          Mocha.blue,
          [model?.split('/').last, effort].nonNulls.join(' · '),
          '模型：${[model, effort].nonNulls.join(' · ')}',
          maxWidth: 136,
        ),
      if (used != null)
        _Metric(
          RemoteGlyphs.context,
          Mocha.mauve,
          limit != null && limit > 0
              ? '${(used * 100 / limit).round()}%'
              : _compact(used),
          limit != null && limit > 0 ? '上下文：$used / $limit' : '上下文：$used',
        ),
      if (status.tokenRate case final rate?)
        _Metric(
          RemoteGlyphs.throughput,
          Mocha.teal,
          '${rate.toStringAsFixed(1)} tok/s',
          '生成速度：每秒 ${rate.toStringAsFixed(1)} 个 token',
        ),
      if (elapsed != null)
        _Metric(
          RemoteGlyphs.time,
          Mocha.muted,
          _duration(elapsed),
          '${status.timeSpentMs == null ? '本轮用时' : '累计用时'}：${elapsed ~/ 1000} 秒',
        ),
    ];
    final secondary = [
      if (status.sessionTokens != null ||
          tokenCounts.any((count) => count != null))
        _Metric(
          null,
          Mocha.mauve,
          '${reportTokens(ownTokens)}$tokenChildValue',
          'Token 总量：$tokenTotal$tokenChildLabel',
          colorValue: true,
          textGlyph: '\ue26b',
        ),
      if (status.gitBranch case final branch? when branch.isNotEmpty)
        _Metric(
          RemoteGlyphs._branch,
          gitDirty ? Mocha.yellow : Mocha.green,
          branch,
          'Git 分支：$branch',
          maxWidth: 136,
          colorValue: true,
        ),
      if (status.gitStatus?.unstaged case final count? when count > 0)
        _Metric(
          null,
          Mocha.yellow,
          '*$count',
          '未暂存文件：$count',
          colorValue: true,
        ),
      if (status.gitStatus?.staged case final count? when count > 0)
        _Metric(null, Mocha.green, '+$count', '已暂存文件：$count', colorValue: true),
      if (status.gitStatus?.untracked case final count? when count > 0)
        _Metric(null, Mocha.muted, '?$count', '未跟踪文件：$count', colorValue: true),
      if (sessionCost case final cost? when cost > 0)
        _Metric(
          RemoteGlyphs._cost,
          Mocha.yellow,
          cost.toStringAsFixed(2),
          status.sessionCost == null ? '费用：\$$cost' : '会话等效 API 费用：\$$cost',
        ),
      if (modelDialHealth case final health?)
        _Metric(
          null,
          _modelDialColor(health),
          '${_modelDialPercent(health)}%',
          'ModelDial 满血率：${_modelDialPercent(health)}%',
          colorValue: true,
          // Nerd icon.intelligence. Use text so Flutter preserves all of
          // OmpTitle for dynamic terminal titles instead of shaking it to one glyph.
          textGlyph: '\uee9c',
        ),
      if (status.subagentCount case final count? when count > 0)
        _Metric(RemoteGlyphs.agents, Mocha.blue, '$count', '子 Agent：$count'),
    ];
    if (primary.isEmpty && secondary.isEmpty && onInterrupt == null) {
      return const SizedBox.shrink();
    }
    return ColoredBox(
      color: Mocha.base,
      child: Padding(
        padding: EdgeInsets.only(left: 10, right: onInterrupt == null ? 10 : 4),
        child: Row(
          children: [
            Expanded(
              child: Padding(
                padding: const EdgeInsets.symmetric(vertical: 5),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    for (final line in [primary, secondary])
                      if (line.isNotEmpty)
                        Wrap(spacing: 5, runSpacing: 1, children: line),
                  ],
                ),
              ),
            ),
            if (onInterrupt != null)
              TextButton.icon(
                onPressed: onInterrupt,
                icon: const Icon(RemoteGlyphs._stop, size: 16),
                label: const Text('停止', style: terminalTypeface),
                style: TextButton.styleFrom(
                  foregroundColor: Mocha.red,
                  minimumSize: const Size(56, 48),
                  padding: const EdgeInsets.only(left: 4),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class _Metric extends StatelessWidget {
  const _Metric(
    this.icon,
    this.color,
    this.value,
    this.label, {
    this.maxWidth = double.infinity,
    this.colorValue = false,
    this.textGlyph,
  });

  final IconData? icon;
  final Color color;
  final String value;
  final String label;
  final double maxWidth;
  final bool colorValue;
  final String? textGlyph;

  @override
  Widget build(BuildContext context) => Tooltip(
    message: label,
    excludeFromSemantics: true,
    child: Row(
      mainAxisSize: MainAxisSize.min,
      spacing: 2,
      children: [
        if (icon != null) Icon(icon!, size: 12, color: color),
        if (textGlyph case final glyph?)
          ExcludeSemantics(
            child: Text(
              glyph,
              style: terminalTypeface.copyWith(fontSize: 12, color: color),
            ),
          ),
        ConstrainedBox(
          constraints: BoxConstraints(maxWidth: maxWidth),
          child: Text(
            value,
            semanticsLabel: label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: terminalTypeface.copyWith(
              fontSize: 11,
              height: 1.6,
              color: colorValue ? color : Mocha.text,
            ),
          ),
        ),
      ],
    ),
  );
}

Color _modelDialColor(double health) {
  final shown = (health * 10).round() / 10;
  if (shown <= 64) return Mocha.red;
  if (shown <= 82) return Mocha.yellow;
  return Mocha.green;
}

String _modelDialPercent(double health) {
  final shown = (health * 10).round() / 10;
  return shown == shown.roundToDouble()
      ? shown.toInt().toString()
      : shown.toStringAsFixed(1);
}

String _compact(int count) {
  if (count >= 1000000) return '${(count / 1000000).toStringAsFixed(1)}M';
  if (count >= 1000) return '${(count / 1000).toStringAsFixed(1)}k';
  return '$count';
}

String _duration(int ms) {
  final duration = Duration(milliseconds: ms);
  if (duration.inHours > 0) {
    return '${duration.inHours}h ${duration.inMinutes % 60}m';
  }
  if (duration.inMinutes > 0) {
    return '${duration.inMinutes}:${(duration.inSeconds % 60).toString().padLeft(2, '0')}';
  }
  return '${duration.inSeconds}s';
}
