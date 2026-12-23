import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';

import 'theme.dart';

class ReportTrendPoint {
  const ReportTrendPoint({required this.at, required this.value});

  final DateTime at;
  final double value;
}

class ReportTrendChart extends StatefulWidget {
  const ReportTrendChart({
    required this.points,
    required this.formatValue,
    this.color = Mocha.blue,
    this.currentDay,
    super.key,
  });

  final List<ReportTrendPoint> points;
  final String Function(double value) formatValue;
  final Color color;
  final String? currentDay;

  @override
  State<ReportTrendChart> createState() => _ReportTrendChartState();
}

class _ReportTrendChartState extends State<ReportTrendChart> {
  int? _selectedIndex;

  @override
  void didUpdateWidget(covariant ReportTrendChart oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.points != widget.points) _selectedIndex = null;
  }

  @override
  Widget build(BuildContext context) {
    final points = [...widget.points]..sort((a, b) => a.at.compareTo(b.at));
    if (points.isEmpty) {
      return const Padding(
        padding: EdgeInsets.symmetric(vertical: 22),
        child: Center(
          child: Text('此时间范围暂无活动', style: TextStyle(color: Mocha.muted)),
        ),
      );
    }
    final index = (_selectedIndex ?? points.length - 1)
        .clamp(0, points.length - 1)
        .toInt();
    final selected = points[index];
    final hasIntradayPrecision = _hasIntradayPrecision(points);
    final selectedDate = hasIntradayPrecision
        ? _dateLabel(selected.at)
        : index == points.length - 1 && widget.currentDay != null
        ? widget.currentDay!
        : _axisDay(selected.at);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          '$selectedDate  ·  ${widget.formatValue(selected.value)}',
          style: const TextStyle(
            color: Mocha.text,
            fontSize: 12,
            fontWeight: FontWeight.w600,
          ),
        ),
        const SizedBox(height: 8),
        SizedBox(
          height: 132,
          width: double.infinity,
          child: LayoutBuilder(
            builder: (context, constraints) => GestureDetector(
              behavior: HitTestBehavior.opaque,
              onTapDown: (details) {
                final innerWidth = math.max(1, constraints.maxWidth - 16);
                final fraction = ((details.localPosition.dx - 8) / innerWidth)
                    .clamp(0.0, 1.0)
                    .toDouble();
                final first = points.first.at.millisecondsSinceEpoch;
                final last = points.last.at.millisecondsSinceEpoch;
                final span = last - first;
                final next = span <= 0
                    ? (fraction * (points.length - 1)).round()
                    : _nearestPoint(
                        points,
                        (first + fraction * span).toDouble(),
                      );
                if (next != _selectedIndex) {
                  setState(() => _selectedIndex = next);
                }
              },
              child: CustomPaint(
                painter: _TrendPainter(
                  points: points,
                  selectedIndex: index,
                  color: widget.color,
                ),
                child: const SizedBox.expand(),
              ),
            ),
          ),
        ),
        const SizedBox(height: 5),
        Row(
          children: [
            Text(
              _axisLabel(
                points.first.at,
                hasIntradayPrecision: hasIntradayPrecision,
                includeDate: !_sameDay(points.first.at, points.last.at),
              ),
              style: const TextStyle(color: Mocha.muted, fontSize: 10),
            ),
            const Spacer(),
            Text(
              _axisLabel(
                points.last.at,
                hasIntradayPrecision: hasIntradayPrecision,
                includeDate: !_sameDay(points.first.at, points.last.at),
                sourceCurrentDay: widget.currentDay,
              ),
              style: const TextStyle(color: Mocha.muted, fontSize: 10),
            ),
          ],
        ),
      ],
    );
  }

  String _dateLabel(DateTime date) =>
      '${date.month.toString().padLeft(2, '0')}/'
      '${date.day.toString().padLeft(2, '0')} '
      '${date.hour.toString().padLeft(2, '0')}:'
      '${date.minute.toString().padLeft(2, '0')}';

  String _axisDay(DateTime date) =>
      '${date.month.toString().padLeft(2, '0')}/'
      '${date.day.toString().padLeft(2, '0')}';

  String _axisLabel(
    DateTime date, {
    required bool hasIntradayPrecision,
    required bool includeDate,
    String? sourceCurrentDay,
  }) {
    if (!hasIntradayPrecision) {
      if (sourceCurrentDay != null) {
        final parts = sourceCurrentDay.split('-');
        return parts.length == 3 ? '${parts[1]}/${parts[2]}' : sourceCurrentDay;
      }
      return _axisDay(date);
    }
    final clock =
        '${date.hour.toString().padLeft(2, '0')}:'
        '${date.minute.toString().padLeft(2, '0')}';
    return includeDate ? '${_axisDay(date)} $clock' : clock;
  }

  bool _hasIntradayPrecision(List<ReportTrendPoint> points) {
    for (var index = 1; index < points.length; index++) {
      final previous = points[index - 1].at;
      final current = points[index].at;
      if (_sameDay(previous, current) ||
          previous.hour != current.hour ||
          previous.minute != current.minute ||
          previous.second != current.second) {
        return true;
      }
    }
    return false;
  }

  bool _sameDay(DateTime a, DateTime b) =>
      a.year == b.year && a.month == b.month && a.day == b.day;

  int _nearestPoint(List<ReportTrendPoint> points, double timestamp) {
    var closestIndex = 0;
    var closestDistance = double.infinity;
    for (var index = 0; index < points.length; index++) {
      final distance = (points[index].at.millisecondsSinceEpoch - timestamp)
          .abs()
          .toDouble();
      if (distance < closestDistance) {
        closestIndex = index;
        closestDistance = distance;
      }
    }
    return closestIndex;
  }
}

class _TrendPainter extends CustomPainter {
  _TrendPainter({
    required this.points,
    required this.selectedIndex,
    required this.color,
  });

  final List<ReportTrendPoint> points;
  final int selectedIndex;
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    const left = 8.0;
    const right = 8.0;
    const top = 8.0;
    const bottom = 8.0;
    final plot = Rect.fromLTRB(
      left,
      top,
      size.width - right,
      size.height - bottom,
    );
    final maxValue = points.fold<double>(
      0.0,
      (current, point) => math.max(current, point.value).toDouble(),
    );
    final scale = maxValue > 0 ? maxValue : 1.0;

    final gridPaint = Paint()
      ..color = Mocha.overlay.withValues(alpha: .52)
      ..strokeWidth = 1;
    for (var row = 0; row <= 3; row++) {
      final y = plot.top + plot.height * row / 3;
      canvas.drawLine(Offset(plot.left, y), Offset(plot.right, y), gridPaint);
    }

    if (points.length == 1) {
      _drawDot(canvas, _position(0, plot, scale), color, 4);
    } else {
      final path = Path();
      for (var index = 0; index < points.length; index++) {
        final point = _position(index, plot, scale);
        if (index == 0) {
          path.moveTo(point.dx, point.dy);
        } else {
          path.lineTo(point.dx, point.dy);
        }
      }
      final fillPath = Path.from(path)
        ..lineTo(plot.right, plot.bottom)
        ..lineTo(plot.left, plot.bottom)
        ..close();
      canvas.drawPath(
        fillPath,
        Paint()
          ..shader = LinearGradient(
            begin: Alignment.topCenter,
            end: Alignment.bottomCenter,
            colors: [
              color.withValues(alpha: .22),
              color.withValues(alpha: .01),
            ],
          ).createShader(plot),
      );
      canvas.drawPath(
        path,
        Paint()
          ..color = color
          ..strokeWidth = 2
          ..style = PaintingStyle.stroke
          ..strokeCap = StrokeCap.round
          ..strokeJoin = StrokeJoin.round,
      );
      _drawDot(canvas, _position(selectedIndex, plot, scale), color, 4.5);
    }
  }

  Offset _position(int index, Rect plot, double scale) {
    final first = points.first.at.millisecondsSinceEpoch;
    final last = points.last.at.millisecondsSinceEpoch;
    final span = last - first;
    final fraction = points.length == 1
        ? .5
        : span <= 0
        ? index / (points.length - 1)
        : (points[index].at.millisecondsSinceEpoch - first) / span;
    final value = points[index].value;
    return Offset(
      plot.left + plot.width * fraction,
      plot.bottom - plot.height * (value / scale),
    );
  }

  void _drawDot(Canvas canvas, Offset center, Color dotColor, double radius) {
    canvas.drawCircle(center, radius + 3, Paint()..color = Mocha.base);
    canvas.drawCircle(center, radius, Paint()..color = dotColor);
  }

  @override
  bool shouldRepaint(covariant _TrendPainter oldDelegate) =>
      oldDelegate.points != points ||
      oldDelegate.selectedIndex != selectedIndex ||
      oldDelegate.color != color;
}
