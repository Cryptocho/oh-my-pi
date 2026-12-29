part of 'models_dashboard.dart';

class _Series {
  const _Series(
    this.id,
    this.label,
    this.color,
    this.values, {
    this.fraction,
    this.right = false,
  });
  final Object id;
  final String label;
  final Color color;
  final List<num?> values;
  final double? fraction;
  final bool right;
}

enum _Mode { share, requests, performance }

class _ModelChart extends StatefulWidget {
  const _ModelChart({
    required this.buckets,
    required this.bucket,
    required this.requests,
    required this.series,
    this.performance = false,
    this.unavailable,
  });

  final List<DateTime> buckets;
  final _Bucket bucket;
  final List<int> requests;
  final List<_Series> series;
  final bool performance;
  final String? unavailable;

  @override
  State<_ModelChart> createState() => _ModelChartState();
}

class _ModelChartState extends State<_ModelChart> {
  final _hidden = <Object>{};
  late var _mode = widget.performance ? _Mode.performance : _Mode.share;

  Widget _legendItem(_Series s) {
    final hidden = _hidden.contains(s.id);
    return Semantics(
      button: true,
      selected: !hidden,
      child: Tooltip(
        message: s.label,
        child: InkWell(
          onTap: () => setState(() {
            if (!_hidden.remove(s.id)) _hidden.add(s.id);
          }),
          borderRadius: BorderRadius.circular(4),
          child: AnimatedOpacity(
            duration: const Duration(milliseconds: 120),
            opacity: hidden ? .38 : 1,
            child: ConstrainedBox(
              constraints: const BoxConstraints(minHeight: 32, maxWidth: 240),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                spacing: 6,
                children: [
                  _Swatch(s.color),
                  Flexible(
                    child: Text(
                      s.label,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: _label.copyWith(color: _soft),
                    ),
                  ),
                  if (s.fraction != null)
                    Text(
                      _percent(s.fraction!),
                      style: _number.copyWith(
                        color: Mocha.muted,
                        fontSize: 11.5,
                      ),
                    ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _switch() => Container(
    width: 114,
    height: 32,
    decoration: BoxDecoration(
      border: Border.all(color: Mocha.text.withValues(alpha: .16)),
      borderRadius: BorderRadius.circular(8),
    ),
    padding: const EdgeInsets.all(2),
    child: Stack(
      children: [
        AnimatedAlign(
          duration: const Duration(milliseconds: 200),
          curve: _easeOut,
          alignment: _mode == _Mode.share
              ? Alignment.centerLeft
              : Alignment.centerRight,
          child: FractionallySizedBox(
            widthFactor: .5,
            child: DecoratedBox(
              decoration: BoxDecoration(
                color: Mocha.mauve.withValues(alpha: .14),
                borderRadius: BorderRadius.circular(6),
                border: Border.all(color: Mocha.mauve.withValues(alpha: .45)),
              ),
              child: const SizedBox.expand(),
            ),
          ),
        ),
        Row(
          children: [
            for (final mode in [_Mode.share, _Mode.requests])
              Expanded(
                child: Semantics(
                  selected: mode == _mode,
                  button: true,
                  child: InkWell(
                    borderRadius: BorderRadius.circular(6),
                    onTap: () => setState(() => _mode = mode),
                    child: Center(
                      child: FittedBox(
                        fit: BoxFit.scaleDown,
                        child: Text(
                          mode == _Mode.share ? '占比' : '请求数',
                          style: _label.copyWith(
                            color: mode == _mode ? Mocha.mauve : Mocha.muted,
                            fontWeight: FontWeight.w500,
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          ],
        ),
      ],
    ),
  );

  @override
  Widget build(BuildContext context) {
    final visible = widget.series
        .where((s) => !_hidden.contains(s.id))
        .toList();
    final legend = Wrap(
      spacing: 14,
      children: widget.series.map(_legendItem).toList(),
    );
    final plot = widget.unavailable != null
        ? _Empty('电脑端未提供模型趋势', widget.unavailable!)
        : widget.buckets.isEmpty || widget.series.isEmpty
        ? widget.performance
              ? const _Empty('暂无性能样本', '流式响应会记录计时数据。')
              : const _Empty('此时间范围暂无请求', '请选择更长的时间范围。')
        : LayoutBuilder(
            builder: (context, constraints) =>
                _TouchPlot(_Plot(widget, visible, _mode, constraints.maxWidth)),
          );
    if (widget.performance) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        spacing: 10,
        children: [
          Wrap(
            alignment: WrapAlignment.spaceBetween,
            crossAxisAlignment: WrapCrossAlignment.center,
            spacing: 8,
            children: [
              Tooltip(
                message: '只显示有请求的时段',
                child: Text(
                  '性能趋势 · 每${widget.bucket.label}',
                  style: _label.copyWith(fontWeight: FontWeight.w500),
                ),
              ),
              if (widget.buckets.isNotEmpty) legend,
            ],
          ),
          plot,
        ],
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _PanelTitle(
          '请求分布',
          _mode == _Mode.share
              ? '每${widget.bucket.label}各模型请求占比'
              : '每${widget.bucket.label}各模型请求数',
          action: widget.series.isEmpty ? null : _switch(),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 14, 16, 12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            spacing: 12,
            children: [plot, if (widget.series.isNotEmpty) legend],
          ),
        ),
      ],
    );
  }
}

String _seconds(num value) =>
    '${value.toStringAsFixed(2).replaceFirst(RegExp(r'\.?0+$'), '')}s';

class _Scale {
  _Scale(double max, String Function(num) format) {
    // Dashboard's niceScale: about four intervals sized 1/2/2.5/5 × 10ⁿ.
    if (max > 0) {
      final rough = max / 4;
      final magnitude = math
          .pow(10, (math.log(rough) / math.ln10).floor())
          .toDouble();
      final step = [
        1,
        2,
        2.5,
        5,
        10,
      ].map((n) => n * magnitude).firstWhere((s) => s >= rough);
      final count = (max / step).ceil();
      ceiling = count * step;
      labels = List.generate(count + 1, (i) => format(i * step));
    } else {
      ceiling = 1;
      labels = [format(0)];
    }
  }

  late final double ceiling;
  late final List<String> labels;
  double get gutter =>
      math.max(28, labels.map((s) => s.length).reduce(math.max) * 6.3 + 12);
}

class _Plot {
  _Plot(this.data, this.visible, this.mode, double width) {
    var max = 0.0;
    var maxRight = 0.0;
    for (var i = 0; i < count; i++) {
      var stack = 0.0;
      for (final s in visible) {
        final value = s.values[i] ?? 0;
        if (s.right) {
          maxRight = math.max(maxRight, value.toDouble());
        } else {
          stack += value;
        }
      }
      max = math.max(max, stack);
    }
    empty = max == 0 && maxRight == 0;
    left = mode == _Mode.share
        ? _Scale(1, reportPercent)
        : _Scale(max, _compact);
    right = visible.any((s) => s.right) ? _Scale(maxRight, _seconds) : null;
    area = Rect.fromLTRB(
      left.gutter,
      10,
      math.max(left.gutter + 1, width - (right?.gutter ?? 8)),
      height - 24,
    );
  }

  final _ModelChart data;
  final List<_Series> visible;
  final _Mode mode;
  late final bool empty;
  late final _Scale left;
  late final _Scale? right;
  late final Rect area;

  int get count => data.buckets.length;
  double get height => data.performance ? 240 : 260;
  double get step => area.width / count;
  double x(int i) => area.left + (i + .5) * step;
  double y(_Series s, num value) =>
      area.bottom - area.height * value / (s.right ? right! : left).ceiling;
  double value(_Series s, int i) {
    final raw = s.values[i] ?? 0;
    // Hiding a model never re-normalizes the remaining models' shares.
    return mode == _Mode.share
        ? raw / math.max(1, data.requests[i])
        : raw.toDouble();
  }

  String time(int i, {bool tooltip = false}) {
    final d = data.buckets[i];
    final date = '${d.month}/${d.day}';
    if (data.bucket == _Bucket.day) return date;
    final clock =
        '${d.hour.toString().padLeft(2, '0')}:${d.minute.toString().padLeft(2, '0')}';
    return tooltip && data.bucket == _Bucket.hour ? '$date $clock' : clock;
  }

  String display(_Series s, int i) {
    final v = value(s, i);
    return switch (mode) {
      _Mode.share => _percent(v),
      _Mode.requests => reportCount(v),
      _Mode.performance =>
        s.right ? _seconds(v) : '${v.toStringAsFixed(1)} tok/s',
    };
  }
}

class _TouchPlot extends StatefulWidget {
  const _TouchPlot(this.plot);
  final _Plot plot;

  @override
  State<_TouchPlot> createState() => _TouchPlotState();
}

class _TouchPlotState extends State<_TouchPlot> {
  int? _selected;

  @override
  void didUpdateWidget(_TouchPlot oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.plot.data.buckets != widget.plot.data.buckets) {
      _selected = null;
    }
  }

  void _select(double x, {bool toggle = false}) {
    final p = widget.plot;
    final index = ((x - p.area.left) / p.step).floor().clamp(0, p.count - 1);
    final next = toggle && index == _selected ? null : index;
    if (next != _selected) setState(() => _selected = next);
  }

  Widget _tooltip(_Plot p, int i) {
    final rows =
        p.visible
            .where(
              (s) =>
                  s.values[i] != null &&
                  (s.values[i] != 0 ||
                      (p.visible.length == 1 && p.data.performance)),
            )
            .toList()
          ..sort((a, b) => p.value(b, i).compareTo(p.value(a, i)));
    final total = rows.fold<num>(0, (v, s) => v + p.value(s, i));
    Widget row(String title, String value, [Color? color]) => Row(
      spacing: 8,
      children: [
        if (color != null) _Swatch(color),
        Expanded(
          child: Text(
            title,
            style: _label.copyWith(color: _soft, height: 1.7),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ),
        Text(value, style: _number),
      ],
    );
    return Container(
      width: p.data.performance ? 180 : 218,
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      decoration: BoxDecoration(
        color: Mocha.base.withValues(alpha: .96),
        border: Border.all(color: Mocha.text.withValues(alpha: .16)),
        borderRadius: BorderRadius.circular(8),
        boxShadow: const [
          BoxShadow(
            color: Color(0x8c11111b),
            offset: Offset(0, 8),
            blurRadius: 24,
          ),
        ],
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            p.time(i, tooltip: true),
            style: _number.copyWith(color: Mocha.muted, fontSize: 11),
          ),
          const SizedBox(height: 6),
          for (final s in rows) row(s.label, p.display(s, i), s.color),
          if (rows.isEmpty && !p.data.performance)
            Text(p.data.requests[i] == 0 ? '暂无请求' : '此时段的模型已隐藏', style: _label),
          if (p.data.performance ||
              p.mode == _Mode.requests && rows.length > 1) ...[
            const Divider(height: 9, color: _line),
            if (p.data.performance)
              row('请求数', reportCount(p.data.requests[i]))
            else
              row('合计', reportCount(total)),
          ],
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final p = widget.plot;
    final selected = p.empty ? null : _selected;
    return TapRegion(
      onTapOutside: _selected == null
          ? null
          : (_) => setState(() => _selected = null),
      child: Semantics(
        label: p.data.performance ? '性能趋势图' : '请求分布图',
        container: true,
        explicitChildNodes: true,
        onIncrease: p.empty || selected == p.count - 1
            ? null
            : () => _select(p.x((selected ?? -1) + 1)),
        onDecrease: p.empty || selected == 0
            ? null
            : () => _select(p.x((selected ?? p.count) - 1)),
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTapUp: (d) => _select(d.localPosition.dx, toggle: true),
          onHorizontalDragStart: (d) => _select(d.localPosition.dx),
          onHorizontalDragUpdate: (d) => _select(d.localPosition.dx),
          child: SizedBox(
            width: double.infinity,
            height: p.height,
            child: Stack(
              children: [
                Positioned.fill(
                  child: CustomPaint(painter: _ChartPainter(p, selected)),
                ),
                if (p.empty)
                  Center(
                    child: Text(
                      p.visible.isEmpty ? '点按图例显示数据' : '此时间范围暂无数据',
                      style: _label,
                    ),
                  ),
                if (selected != null)
                  Positioned.fill(
                    top: 10,
                    child: IgnorePointer(
                      child: Align(
                        alignment: selected < p.count / 2
                            ? Alignment.topRight
                            : Alignment.topLeft,
                        child: FittedBox(
                          fit: BoxFit.scaleDown,
                          child: _tooltip(p, selected),
                        ),
                      ),
                    ),
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _ChartPainter extends CustomPainter {
  _ChartPainter(this.p, this.selected);
  final _Plot p;
  final int? selected;

  @override
  void paint(Canvas canvas, Size size) {
    final area = p.area;
    void label(String text, double x, double y, double anchor) {
      final t = TextPainter(
        textDirection: TextDirection.ltr,
        text: TextSpan(
          text: text,
          style: _number.copyWith(fontSize: 10.5, color: _other),
        ),
      )..layout();
      t.paint(
        canvas,
        Offset(
          (x - t.width * anchor)
              .clamp(0, math.max(0, size.width - t.width))
              .toDouble(),
          y - t.height / 2,
        ),
      );
      t.dispose();
    }

    void axis(_Scale scale, bool right) {
      final labels = scale.labels;
      for (var i = 0; i < labels.length; i++) {
        final y =
            area.bottom - area.height * i / math.max(1, labels.length - 1);
        if (!right) {
          canvas.drawLine(
            Offset(area.left, y),
            Offset(area.right, y),
            Paint()..color = i == 0 ? _edge : _line,
          );
        }
        label(
          labels[i],
          right ? area.right + 8 : area.left - 8,
          y,
          right ? 0 : 1,
        );
      }
    }

    axis(p.left, false);
    if (p.right != null) axis(p.right!, true);
    final every = (p.count / math.max(1, area.width ~/ 68)).ceil();
    for (var i = 0; i < p.count; i += every) {
      label(p.time(i), p.x(i), size.height - 10, .5);
    }
    if (selected != null) {
      canvas.drawRect(
        Rect.fromLTWH(
          p.x(selected!) - p.step / 2,
          area.top,
          p.step,
          area.height,
        ),
        Paint()..color = _line,
      );
    }
    if (p.empty) return;
    if (p.data.performance && p.count > 1) {
      for (final s in p.visible) {
        _lineSeries(canvas, s);
      }
      return;
    }
    final groups = p.data.performance ? p.visible.length : 1;
    final bar = math.min(56.0, p.step * (p.step > 6 ? .72 : .9));
    for (var i = 0; i < p.count; i++) {
      var bottom = 0.0;
      for (final (j, s) in p.visible.indexed) {
        final v = p.value(s, i);
        if (v <= 0) continue;
        final x =
            p.x(i) - bar / 2 + (p.data.performance ? bar * j / groups : 0);
        final y = p.y(s, bottom + v);
        final paint = Paint()
          ..color = selected == null || selected == i
              ? s.color
              : s.color.withValues(alpha: .45);
        canvas.drawRect(
          Rect.fromLTWH(
            x,
            y,
            math.max(.5, bar / groups - (groups > 1 ? 1 : 0)),
            math.max(1, p.y(s, bottom) - y),
          ),
          paint,
        );
        if (!p.data.performance) bottom += v;
      }
    }
  }

  void _lineSeries(Canvas canvas, _Series s) {
    final path = Path();
    final dot = Paint()..color = s.color;
    var pen = false;
    for (var i = 0; i < p.count; i++) {
      final v = s.values[i];
      if (v == null) {
        pen = false;
        continue;
      }
      final x = p.x(i);
      final y = p.y(s, v);
      if (pen) {
        path.lineTo(x, y);
      } else {
        path.moveTo(x, y);
      }
      if (selected == i ||
          !pen && (i + 1 == p.count || s.values[i + 1] == null)) {
        canvas.drawCircle(Offset(x, y), 2.5, dot);
      }
      pen = true;
    }
    final stroke = _stroke(s.color);
    if (!s.right) {
      canvas.drawPath(path, stroke);
    } else {
      for (final line in path.computeMetrics()) {
        for (var d = 0.0; d < line.length; d += 7) {
          canvas.drawPath(line.extractPath(d, d + 4), stroke);
        }
      }
    }
  }

  @override
  bool shouldRepaint(_ChartPainter oldDelegate) =>
      oldDelegate.p != p || oldDelegate.selected != selected;
}

Paint _stroke(Color color) => Paint()
  ..color = color
  ..style = PaintingStyle.stroke
  ..strokeWidth = 1.5
  ..strokeCap = StrokeCap.round
  ..strokeJoin = StrokeJoin.round;

class _Sparkline extends StatelessWidget {
  const _Sparkline(this.values, this.color, {this.height = 22});
  final List<int> values;
  final Color color;
  final double height;

  @override
  Widget build(BuildContext context) => SizedBox(
    width: double.infinity,
    height: height,
    child: CustomPaint(painter: _SparkPainter(values, color)),
  );
}

class _SparkPainter extends CustomPainter {
  _SparkPainter(this.values, this.color);
  final List<int> values;
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final max = math.max(1, values.reduce(math.max));
    final path = Path();
    for (final (i, value) in values.indexed) {
      final x = values.length == 1
          ? size.width / 2
          : size.width * i / (values.length - 1);
      final y = size.height - 2 - (size.height - 4) * value / max;
      if (i == 0) {
        path.moveTo(x, y);
      } else {
        path.lineTo(x, y);
      }
    }
    canvas.drawPath(path, _stroke(color));
    path
      ..lineTo(size.width, size.height)
      ..lineTo(0, size.height)
      ..close();
    canvas.drawPath(path, Paint()..color = color.withValues(alpha: .16));
  }

  @override
  bool shouldRepaint(_SparkPainter old) =>
      values != old.values || color != old.color;
}
