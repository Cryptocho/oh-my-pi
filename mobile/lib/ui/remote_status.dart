import 'package:material_ui/material_ui.dart';

import '../remote/models.dart';
import 'theme.dart';

/// Based on the Nerd preset in packages/tui/src/theme/data/symbols.json.
/// Use the symbol font only for icons, not for Chinese text.
abstract final class RemoteGlyphs {
  static const _family = 'OmpSymbols';
  static const hub = IconData(0xf0e8, fontFamily: _family);
  static const controls = IconData(0xf1de, fontFamily: _family);
  static const more = IconData(0xf142, fontFamily: _family);
  static const _omp = IconData(0xf0d57, fontFamily: _family);
  static const _model = IconData(0xec19, fontFamily: _family);
  static const _context = IconData(0xf200, fontFamily: _family);
  static const _input = IconData(0xf090, fontFamily: _family);
  static const _output = IconData(0xf08b, fontFamily: _family);
  static const _read = IconData(0xf095e, fontFamily: _family);
  static const _write = IconData(0xf095d, fontFamily: _family);
  static const _rate = IconData(0xf0e4, fontFamily: _family);
  static const _time = IconData(0xf017, fontFamily: _family);
  static const _branch = IconData(0xf126, fontFamily: _family);
  static const _cost = IconData(0xf155, fontFamily: _family);
  static const _agents = IconData(0xf0c0, fontFamily: _family);
  static const _stop = IconData(0xf28d, fontFamily: _family);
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
    return Row(
      children: [
        Stack(
          children: [
            const CircleAvatar(
              radius: 18,
              backgroundColor: Mocha.mauve,
              child: Icon(RemoteGlyphs._omp, color: Mocha.mantle, size: 26),
            ),
            Positioned(
              bottom: 0,
              right: 0,
              child: Container(
                width: 11,
                height: 11,
                decoration: BoxDecoration(
                  color: color,
                  shape: BoxShape.circle,
                  border: Border.all(color: Mocha.base, width: 2),
                ),
              ),
            ),
          ],
        ),
        const SizedBox(width: 8),
        Expanded(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                status.title.isEmpty ? 'OMP 会话' : status.title,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                  fontSize: 16,
                  fontWeight: FontWeight.w600,
                ),
              ),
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
                style: const TextStyle(color: Mocha.muted, fontSize: 12),
              ),
            ],
          ),
        ),
      ],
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
    final primary = [
      if (model != null || effort != null)
        _Metric(
          RemoteGlyphs._model,
          Mocha.blue,
          [model?.split('/').last, effort].nonNulls.join(' · '),
          '模型：${[model, effort].nonNulls.join(' · ')}',
          maxWidth: MediaQuery.sizeOf(context).width * .29,
        ),
      if (used != null)
        _Metric(
          RemoteGlyphs._context,
          Mocha.mauve,
          limit != null && limit > 0
              ? '${(used * 100 / limit).round()}%'
              : _compact(used),
          limit != null && limit > 0 ? '上下文：$used / $limit' : '上下文：$used',
        ),
      if (status.tokenRate case final rate?)
        _Metric(
          RemoteGlyphs._rate,
          Mocha.teal,
          '${rate.toStringAsFixed(1)} tok/s',
          '生成速度：每秒 ${rate.toStringAsFixed(1)} 个 token',
        ),
      if (elapsed != null)
        _Metric(
          RemoteGlyphs._time,
          Mocha.muted,
          _duration(elapsed),
          '${status.timeSpentMs == null ? '本轮用时' : '累计用时'}：${elapsed ~/ 1000} 秒',
        ),
    ];
    final secondary = [
      if (status.inputTokens case final input?)
        _Metric(RemoteGlyphs._input, Mocha.peach, _compact(input), '输入：$input'),
      if (status.outputTokens case final output?)
        _Metric(
          RemoteGlyphs._output,
          Mocha.teal,
          _compact(output),
          '输出：$output',
        ),
      if (status.cacheRead case final read?)
        _Metric(RemoteGlyphs._read, Mocha.peach, _compact(read), '缓存读取：$read'),
      if (status.cacheWrite case final write?)
        _Metric(
          RemoteGlyphs._write,
          Mocha.teal,
          _compact(write),
          '缓存写入：$write',
        ),
      if (status.gitBranch case final branch? when branch.isNotEmpty)
        _Metric(
          RemoteGlyphs._branch,
          Mocha.mauve,
          branch,
          'Git 分支：$branch',
          maxWidth: 136,
        ),
      if (status.cost case final cost? when cost > 0)
        _Metric(
          RemoteGlyphs._cost,
          Mocha.yellow,
          cost.toStringAsFixed(2),
          '费用：\$$cost',
        ),
      if (status.subagentCount case final count? when count > 0)
        _Metric(RemoteGlyphs._agents, Mocha.blue, '$count', '子 Agent：$count'),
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
                        SingleChildScrollView(
                          scrollDirection: Axis.horizontal,
                          child: Row(spacing: 8, children: line),
                        ),
                  ],
                ),
              ),
            ),
            if (onInterrupt != null)
              TextButton.icon(
                onPressed: onInterrupt,
                icon: const Icon(RemoteGlyphs._stop, size: 16),
                label: const Text('停止'),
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
  });

  final IconData icon;
  final Color color;
  final String value;
  final String label;
  final double maxWidth;

  @override
  Widget build(BuildContext context) => Tooltip(
    message: label,
    excludeFromSemantics: true,
    child: Row(
      spacing: 2,
      children: [
        Icon(icon, size: 14, color: color),
        ConstrainedBox(
          constraints: BoxConstraints(maxWidth: maxWidth),
          child: Text(
            value,
            semanticsLabel: label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(
              fontSize: 11.5,
              letterSpacing: 0,
              height: 1.6,
              color: Mocha.text,
            ),
          ),
        ),
      ],
    ),
  );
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
