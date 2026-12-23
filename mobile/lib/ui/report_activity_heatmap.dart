import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';

import 'theme.dart';

class ReportActivityHeatmap extends StatefulWidget {
  const ReportActivityHeatmap({
    required this.dailyValues,
    required this.from,
    required this.through,
    required this.valueLabel,
    required this.formatValue,
    this.color = Mocha.green,
    super.key,
  });

  final Map<String, double> dailyValues;
  final String from;
  final String through;
  final String valueLabel;
  final String Function(double value) formatValue;
  final Color color;

  @override
  State<ReportActivityHeatmap> createState() => _ReportActivityHeatmapState();
}

class _ReportActivityHeatmapState extends State<ReportActivityHeatmap> {
  static const _weeks = 53;
  static const _cellGap = 2.0;
  late DateTime _firstDay;
  late DateTime _fromDay;
  late DateTime _throughDay;
  DateTime? _selected;

  @override
  void initState() {
    super.initState();
    _readDates();
  }

  @override
  void didUpdateWidget(covariant ReportActivityHeatmap oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.from != widget.from || oldWidget.through != widget.through) {
      _readDates();
      _selected = null;
    }
  }

  void _readDates() {
    _fromDay = _utcDay(widget.from);
    _throughDay = _utcDay(widget.through);
    _firstDay = _fromDay.subtract(Duration(days: _fromDay.weekday % 7));
  }

  DateTime _utcDay(String value) {
    final parsed = DateTime.parse(value);
    return DateTime.utc(parsed.year, parsed.month, parsed.day);
  }

  String _key(DateTime date) =>
      '${date.year.toString().padLeft(4, '0')}-'
      '${date.month.toString().padLeft(2, '0')}-'
      '${date.day.toString().padLeft(2, '0')}';

  @override
  Widget build(BuildContext context) {
    final maxValue = widget.dailyValues.values.fold<double>(
      0,
      (maximum, value) => math.max(maximum, value).toDouble(),
    );
    final selectedValue = _selected == null
        ? null
        : widget.dailyValues[_key(_selected!)];

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (_selected != null && selectedValue != null)
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: Text(
              '${_key(_selected!)}  ·  ${widget.valueLabel} ${widget.formatValue(selectedValue)}',
              style: const TextStyle(
                color: Mocha.text,
                fontSize: 12,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
        SizedBox(
          width: double.infinity,
          child: LayoutBuilder(
            builder: (context, constraints) {
              final cellWidth =
                  (constraints.maxWidth - _cellGap * (_weeks - 1)) / _weeks;
              final cellHeight = cellWidth;
              final gridHeight = cellHeight * 7 + _cellGap * 6;
              return Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  SizedBox(
                    height: 10,
                    child: CustomPaint(
                      painter: _MonthLabelsPainter(
                        firstDay: _firstDay,
                        fromDay: _fromDay,
                        throughDay: _throughDay,
                        cellWidth: cellWidth,
                        cellGap: _cellGap,
                      ),
                    ),
                  ),
                  const SizedBox(height: 4),
                  SizedBox(
                    height: gridHeight,
                    child: GestureDetector(
                      behavior: HitTestBehavior.opaque,
                      onTapDown: (details) {
                        final column =
                            (details.localPosition.dx / (cellWidth + _cellGap))
                                .floor()
                                .clamp(0, _weeks - 1)
                                .toInt();
                        final row =
                            (details.localPosition.dy / (cellHeight + _cellGap))
                                .floor()
                                .clamp(0, 6)
                                .toInt();
                        final date = _firstDay.add(
                          Duration(days: column * 7 + row),
                        );
                        final key = _key(date);
                        if (date.isBefore(_fromDay) ||
                            date.isAfter(_throughDay) ||
                            !widget.dailyValues.containsKey(key)) {
                          return;
                        }
                        setState(() => _selected = date);
                      },
                      child: CustomPaint(
                        painter: _HeatmapPainter(
                          firstDay: _firstDay,
                          fromDay: _fromDay,
                          throughDay: _throughDay,
                          dailyValues: widget.dailyValues,
                          maxValue: maxValue,
                          color: widget.color,
                          cellGap: _cellGap,
                        ),
                        child: const SizedBox.expand(),
                      ),
                    ),
                  ),
                ],
              );
            },
          ),
        ),
        const SizedBox(height: 7),
        Row(
          children: [
            const Text('少', style: TextStyle(color: Mocha.muted, fontSize: 10)),
            const SizedBox(width: 6),
            for (var step = 0; step < 5; step++) ...[
              Container(
                width: 9,
                height: 9,
                decoration: BoxDecoration(
                  color: step == 0
                      ? Mocha.surface
                      : widget.color.withValues(alpha: .18 + step * .18),
                  borderRadius: BorderRadius.circular(2),
                ),
              ),
              if (step < 4) const SizedBox(width: 3),
            ],
            const SizedBox(width: 6),
            const Text('多', style: TextStyle(color: Mocha.muted, fontSize: 10)),
            const Spacer(),
            const Text(
              '最近 365 天',
              style: TextStyle(color: Mocha.muted, fontSize: 10),
            ),
          ],
        ),
      ],
    );
  }
}

class _HeatmapPainter extends CustomPainter {
  _HeatmapPainter({
    required this.firstDay,
    required this.fromDay,
    required this.throughDay,
    required this.dailyValues,
    required this.maxValue,
    required this.color,
    required this.cellGap,
  });

  final DateTime firstDay;
  final DateTime fromDay;
  final DateTime throughDay;
  final Map<String, double> dailyValues;
  final double maxValue;
  final Color color;
  final double cellGap;

  @override
  void paint(Canvas canvas, Size size) {
    const weeks = 53;
    const days = 7;
    final cellWidth = (size.width - cellGap * (weeks - 1)) / weeks;
    final cellHeight = (size.height - cellGap * (days - 1)) / days;
    final neutral = Paint()..color = Mocha.overlay.withValues(alpha: .35);

    for (var week = 0; week < weeks; week++) {
      for (var day = 0; day < days; day++) {
        final date = firstDay.add(Duration(days: week * days + day));
        final key =
            '${date.year.toString().padLeft(4, '0')}-'
            '${date.month.toString().padLeft(2, '0')}-'
            '${date.day.toString().padLeft(2, '0')}';
        final value = dailyValues[key] ?? 0;
        final isInRange = !date.isBefore(fromDay) && !date.isAfter(throughDay);
        final rect = RRect.fromRectAndRadius(
          Rect.fromLTWH(
            week * (cellWidth + cellGap),
            day * (cellHeight + cellGap),
            cellWidth,
            cellHeight,
          ),
          const Radius.circular(1.4),
        );
        canvas.drawRRect(rect, neutral);
        if (isInRange && value > 0 && maxValue > 0) {
          final intensity = (value / maxValue).clamp(0.0, 1.0);
          canvas.drawRRect(
            rect,
            Paint()..color = color.withValues(alpha: .2 + intensity * .8),
          );
        }
      }
    }
  }

  @override
  bool shouldRepaint(covariant _HeatmapPainter oldDelegate) =>
      oldDelegate.firstDay != firstDay ||
      oldDelegate.fromDay != fromDay ||
      oldDelegate.throughDay != throughDay ||
      oldDelegate.dailyValues != dailyValues ||
      oldDelegate.maxValue != maxValue ||
      oldDelegate.color != color;
}

class _MonthLabelsPainter extends CustomPainter {
  _MonthLabelsPainter({
    required this.firstDay,
    required this.fromDay,
    required this.throughDay,
    required this.cellWidth,
    required this.cellGap,
  });

  final DateTime firstDay;
  final DateTime fromDay;
  final DateTime throughDay;
  final double cellWidth;
  final double cellGap;

  @override
  void paint(Canvas canvas, Size size) {
    final labels = <(int, String)>[];
    var previousWeek = -2;
    for (
      var date = fromDay;
      !date.isAfter(throughDay);
      date = date.add(const Duration(days: 1))
    ) {
      if (date.day != 1 && date != fromDay) continue;
      final week = date.difference(firstDay).inDays ~/ 7;
      if (week - previousWeek < 2) continue;
      labels.add((week, '${date.month}月'));
      previousWeek = week;
    }

    for (final (week, label) in labels) {
      final text = TextPainter(
        text: TextSpan(
          text: label,
          style: const TextStyle(color: Mocha.muted, fontSize: 8),
        ),
        textDirection: TextDirection.ltr,
        maxLines: 1,
      )..layout();
      final x = week * (cellWidth + cellGap);
      if (x + text.width > size.width) continue;
      text.paint(canvas, Offset(x, 0));
    }
  }

  @override
  bool shouldRepaint(covariant _MonthLabelsPainter oldDelegate) =>
      oldDelegate.firstDay != firstDay ||
      oldDelegate.fromDay != fromDay ||
      oldDelegate.throughDay != throughDay ||
      oldDelegate.cellWidth != cellWidth ||
      oldDelegate.cellGap != cellGap;
}
