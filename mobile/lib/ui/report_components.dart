import 'package:material_ui/material_ui.dart';

import 'theme.dart';

class ReportMetricCard extends StatelessWidget {
  const ReportMetricCard({
    required this.label,
    required this.value,
    required this.icon,
    this.detail,
    this.color = Mocha.blue,
    super.key,
  });

  final String label;
  final String value;
  final String? detail;
  final IconData icon;
  final Color color;

  @override
  Widget build(BuildContext context) => Card(
    child: Padding(
      padding: const EdgeInsets.all(14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(icon, size: 17, color: color),
              const SizedBox(width: 7),
              Expanded(
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(color: Mocha.muted, fontSize: 12),
                ),
              ),
            ],
          ),
          const SizedBox(height: 9),
          Text(
            value,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(
              color: Mocha.text,
              fontSize: 21,
              fontWeight: FontWeight.w700,
              height: 1.1,
            ),
          ),
          if (detail != null) ...[
            const SizedBox(height: 5),
            Text(
              detail!,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(color: Mocha.muted, fontSize: 11),
            ),
          ],
        ],
      ),
    ),
  );
}

class ReportSection extends StatelessWidget {
  const ReportSection({
    required this.title,
    required this.child,
    this.subtitle,
    super.key,
  });

  final String title;
  final String? subtitle;
  final Widget child;

  @override
  Widget build(BuildContext context) => Card(
    child: Padding(
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            title,
            style: const TextStyle(
              color: Mocha.text,
              fontSize: 15,
              fontWeight: FontWeight.w700,
            ),
          ),
          if (subtitle != null) ...[
            const SizedBox(height: 4),
            Text(
              subtitle!,
              style: const TextStyle(color: Mocha.muted, fontSize: 12),
            ),
          ],
          const SizedBox(height: 14),
          child,
        ],
      ),
    ),
  );
}

class ReportErrorCard extends StatelessWidget {
  const ReportErrorCard({
    required this.message,
    required this.onRetry,
    super.key,
  });

  final String message;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) => Card(
    color: Mocha.red.withValues(alpha: .09),
    child: Padding(
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Row(
            children: [
              Icon(Icons.error_outline_rounded, color: Mocha.red, size: 20),
              SizedBox(width: 9),
              Expanded(
                child: Text(
                  '报表暂时不可用',
                  style: TextStyle(
                    color: Mocha.text,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          Text(message, style: const TextStyle(color: Mocha.muted)),
          const SizedBox(height: 12),
          Align(
            alignment: Alignment.centerRight,
            child: OutlinedButton.icon(
              onPressed: onRetry,
              icon: const Icon(Icons.refresh_rounded),
              label: const Text('重试'),
            ),
          ),
        ],
      ),
    ),
  );
}

String reportCount(num value) {
  final integer = value.round().toString();
  return integer.replaceAllMapped(RegExp(r'\B(?=(\d{3})+(?!\d))'), (_) => ',');
}

String reportTokens(num value) {
  final amount = value.toDouble();
  if (amount >= 1000000) return '${(amount / 1000000).toStringAsFixed(1)}M';
  if (amount >= 10000) return '${(amount / 1000).toStringAsFixed(1)}K';
  return reportCount(value);
}

String reportCost(num value) => '\$${value.toStringAsFixed(2)}';

String reportPercent(num fraction) =>
    '${(fraction.clamp(0, 1) * 100).round()}%';

String reportCacheSavings(num fraction) {
  final percent = (fraction.abs() * 100).round();
  if (fraction > 0) return '成本约节省 $percent%';
  if (fraction < 0) return '成本约增加 $percent%';
  return '成本无变化';
}

String reportDuration(num milliseconds) {
  if (milliseconds < 1000) return '${milliseconds.round()} ms';
  final seconds = milliseconds / 1000;
  if (seconds < 60) return '${seconds.toStringAsFixed(1)} 秒';
  final minutes = seconds / 60;
  return '${minutes.toStringAsFixed(1)} 分钟';
}

String reportDateTime(int timestamp) {
  final date = DateTime.fromMillisecondsSinceEpoch(timestamp).toLocal();
  return '${date.year}-${date.month.toString().padLeft(2, '0')}-'
      '${date.day.toString().padLeft(2, '0')} '
      '${date.hour.toString().padLeft(2, '0')}:'
      '${date.minute.toString().padLeft(2, '0')}';
}
