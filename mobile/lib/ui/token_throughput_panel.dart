import 'dart:async';
import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';

import '../remote/models.dart';
import '../remote/remote_client.dart';
import 'theme.dart';

class TokenThroughputPanel extends StatefulWidget {
  const TokenThroughputPanel({
    required this.client,
    required this.source,
    required this.active,
    required this.blocked,
    required this.onUnsupported,
    super.key,
  });

  final RemoteClient client;
  final RemoteInstance source;
  final bool active;
  final bool blocked;
  final VoidCallback onUnsupported;

  @override
  State<TokenThroughputPanel> createState() => _TokenThroughputPanelState();
}

class _TokenThroughputPanelState extends State<TokenThroughputPanel>
    with WidgetsBindingObserver {
  bool _routeVisible = true;
  bool _appResumed = false;
  bool _observing = false;
  bool _requestInFlight = false;
  bool _refreshPending = false;
  bool _unavailable = false;
  int _requestVersion = 0;
  Timer? _timer;
  DateTime? _retryAfter;
  RemoteTokenThroughput? _reading;
  String? _error;
  final List<double> _inputSamples = [];
  final List<double> _outputSamples = [];

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _appResumed =
        WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed;
  }

  @override
  void didUpdateWidget(covariant TokenThroughputPanel oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!identical(oldWidget.client, widget.client) ||
        oldWidget.source.computerId != widget.source.computerId ||
        oldWidget.source.instanceId != widget.source.instanceId) {
      _resetSampling();
      _unavailable = false;
    }
    _syncPolling();
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _routeVisible = TickerMode.valuesOf(context).enabled;
    _syncPolling();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _appResumed = state == AppLifecycleState.resumed;
    _syncPolling();
  }

  bool _canObserve() =>
      widget.active &&
      _routeVisible &&
      _appResumed &&
      widget.source.online &&
      widget.client.isOpen &&
      !widget.blocked &&
      !_unavailable;

  void _syncPolling() {
    if (!_canObserve()) {
      _timer?.cancel();
      _timer = null;
      if (_observing) {
        _observing = false;
        _requestVersion++;
        _refreshPending = false;
        _retryAfter = null;
        if (_reading != null ||
            _error != null ||
            _inputSamples.isNotEmpty ||
            _outputSamples.isNotEmpty) {
          setState(_resetReading);
        }
      }
      return;
    }

    _observing = true;
    if (_timer == null) {
      _timer = Timer.periodic(
        const Duration(seconds: 1),
        (_) => _requestThroughput(),
      );
      unawaited(_requestThroughput(queueIfBusy: true));
    }
  }

  void _resetReading() {
    _reading = null;
    _error = null;
    _inputSamples.clear();
    _outputSamples.clear();
  }

  void _resetSampling() {
    _timer?.cancel();
    _timer = null;
    _requestVersion++;
    _observing = false;
    _refreshPending = false;
    _retryAfter = null;
    _resetReading();
  }

  Future<void> _requestThroughput({bool queueIfBusy = false}) async {
    if (!_canObserve()) return;
    if (_requestInFlight) {
      if (queueIfBusy) _refreshPending = true;
      return;
    }
    if (_retryAfter case final retryAfter?
        when DateTime.now().isBefore(retryAfter)) {
      return;
    }

    final source = widget.source;
    final client = widget.client;
    final version = _requestVersion;
    _requestInFlight = true;
    try {
      final reading = await client.fetchTokenThroughput(
        source.computerId,
        source.instanceId,
      );
      if (!mounted || version != _requestVersion || !_canObserve()) return;
      setState(() {
        _reading = reading;
        _error = null;
        _retryAfter = null;
        _inputSamples.add(reading.inputTokensPerSecond);
        _outputSamples.add(reading.outputTokensPerSecond);
        if (_inputSamples.length > 12) {
          _inputSamples.removeAt(0);
          _outputSamples.removeAt(0);
        }
      });
    } catch (error) {
      if (!mounted || version != _requestVersion || !_canObserve()) return;
      if (error is RemoteProtocolException &&
          const {
            'invalid_payload',
            'unsupported_report',
            'unknown_report',
          }.contains(error.code)) {
        setState(() {
          _unavailable = true;
          _resetReading();
        });
        widget.onUnsupported();
        _timer?.cancel();
        _timer = null;
      } else {
        setState(() {
          _error = '暂时无法读取，稍后重试。';
          _retryAfter = DateTime.now().add(const Duration(seconds: 5));
        });
      }
    } finally {
      _requestInFlight = false;
      if (_refreshPending && _canObserve()) {
        _refreshPending = false;
        unawaited(_requestThroughput(queueIfBusy: true));
      }
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _timer?.cancel();
    _requestVersion++;
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final reading = _reading;
    final blocked = widget.blocked || _unavailable;
    final window = reading?.windowSeconds ?? 10;
    final status = blocked
        ? '实时读数暂不可用'
        : !widget.source.online
        ? '实例离线'
        : _error ?? (reading == null ? '正在读取' : '实时');

    return Card(
      clipBehavior: Clip.antiAlias,
      child: Container(
        decoration: BoxDecoration(
          gradient: LinearGradient(
            begin: Alignment.topLeft,
            end: Alignment.bottomRight,
            colors: [Mocha.mantle, Mocha.surface.withValues(alpha: .92)],
          ),
        ),
        padding: const EdgeInsets.fromLTRB(13, 12, 13, 10),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                const Icon(Icons.speed_rounded, size: 18, color: Mocha.yellow),
                const SizedBox(width: 7),
                const Text(
                  '实时吞吐',
                  style: TextStyle(fontWeight: FontWeight.w700, fontSize: 13),
                ),
                const Spacer(),
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 7,
                    vertical: 3,
                  ),
                  decoration: BoxDecoration(
                    color: Mocha.mantle,
                    borderRadius: BorderRadius.circular(8),
                    border: Border.all(
                      color: Mocha.overlay.withValues(alpha: .7),
                    ),
                  ),
                  child: Text(
                    status,
                    style: TextStyle(
                      color: blocked || !widget.source.online || _error != null
                          ? Mocha.muted
                          : reading == null
                          ? Mocha.yellow
                          : Mocha.green,
                      fontSize: 10,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 7),
            Row(
              children: [
                Expanded(
                  child: _ThroughputGauge(
                    label: '输入',
                    color: Mocha.teal,
                    value: reading?.inputTokensPerSecond,
                    samples: _inputSamples,
                  ),
                ),
                const SizedBox(width: 4),
                Expanded(
                  child: _ThroughputGauge(
                    label: '输出',
                    color: Mocha.mauve,
                    value: reading?.outputTokensPerSecond,
                    samples: _outputSamples,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 5),
            Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Container(
                      width: 9,
                      height: 3,
                      decoration: BoxDecoration(
                        color: Mocha.yellow,
                        borderRadius: BorderRadius.circular(2),
                      ),
                    ),
                    const SizedBox(width: 4),
                    const Text(
                      '近期峰值',
                      style: TextStyle(
                        color: Mocha.muted,
                        fontSize: 10,
                        letterSpacing: .2,
                      ),
                    ),
                  ],
                ),
                Text(
                  '$window 秒滚动窗口',
                  style: const TextStyle(
                    color: Mocha.muted,
                    fontSize: 10,
                    letterSpacing: .2,
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class _ThroughputGauge extends StatelessWidget {
  const _ThroughputGauge({
    required this.label,
    required this.color,
    required this.value,
    required this.samples,
  });

  final String label;
  final Color color;
  final double? value;
  final List<double> samples;

  @override
  Widget build(BuildContext context) {
    final recentPeak = samples.fold<double>(
      value ?? 0,
      (peak, sample) => math.max(peak, sample),
    );
    final maxValue = _gaugeMaximum(recentPeak);
    final peakFraction = recentPeak / maxValue;
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Container(
              width: 6,
              height: 6,
              decoration: BoxDecoration(color: color, shape: BoxShape.circle),
            ),
            const SizedBox(width: 5),
            Text(
              label,
              style: const TextStyle(
                color: Mocha.muted,
                fontSize: 11,
                fontWeight: FontWeight.w600,
              ),
            ),
          ],
        ),
        const SizedBox(height: 1),
        SizedBox(
          height: 63,
          child: Stack(
            children: [
              Positioned.fill(
                child: TweenAnimationBuilder<double>(
                  tween: Tween<double>(
                    begin: 0,
                    end: ((value ?? 0) / maxValue).clamp(0, 1),
                  ),
                  duration: const Duration(milliseconds: 420),
                  curve: Curves.easeOutCubic,
                  builder: (context, fraction, _) => CustomPaint(
                    painter: _GaugePainter(
                      fraction: fraction,
                      peakFraction: samples.isEmpty ? null : peakFraction,
                      color: color,
                    ),
                    size: Size.infinite,
                  ),
                ),
              ),
              Positioned(
                left: 8,
                bottom: 14,
                child: Text(
                  '0',
                  style: Theme.of(context).textTheme.bodySmall
                      ?.copyWith(color: Mocha.muted, fontSize: 8),
                ),
              ),
              Positioned(
                right: 8,
                bottom: 14,
                child: Text(
                  _formatGaugeScale(maxValue),
                  style: Theme.of(context).textTheme.bodySmall
                      ?.copyWith(color: Mocha.muted, fontSize: 8),
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: 1),
        FittedBox(
          fit: BoxFit.scaleDown,
          child: Text.rich(
            TextSpan(
              children: [
                TextSpan(
                  text: value == null ? '—' : _formatThroughput(value!),
                  style: const TextStyle(
                    color: Mocha.text,
                    fontSize: 22,
                    height: 1,
                    fontWeight: FontWeight.w700,
                    fontFeatures: [FontFeature.tabularFigures()],
                  ),
                ),
                const TextSpan(
                  text: ' tok/s',
                  style: TextStyle(color: Mocha.muted, fontSize: 9),
                ),
              ],
            ),
          ),
        ),
      ],
    );
  }
}

class _GaugePainter extends CustomPainter {
  const _GaugePainter({
    required this.fraction,
    required this.peakFraction,
    required this.color,
  });

  static const _start = math.pi * 1.17;
  static const _sweep = math.pi * .66;

  final double fraction;
  final double? peakFraction;
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final center = Offset(size.width / 2, size.height - 4);
    final radius = math.min(size.width * .43, size.height - 10);
    final rect = Rect.fromCircle(center: center, radius: radius);
    final track = Paint()
      ..color = Mocha.overlay.withValues(alpha: .7)
      ..style = PaintingStyle.stroke
      ..strokeWidth = 4
      ..strokeCap = StrokeCap.round;
    canvas.drawArc(rect, _start, _sweep, false, track);

    final progress = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 4
      ..strokeCap = StrokeCap.round
      ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 3);
    canvas.drawArc(rect, _start, _sweep * fraction, false, progress);
    final crispProgress = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 3
      ..strokeCap = StrokeCap.round;
    canvas.drawArc(rect, _start, _sweep * fraction, false, crispProgress);

    final ticks = Paint()
      ..color = Mocha.muted.withValues(alpha: .72)
      ..strokeWidth = 1.3
      ..strokeCap = StrokeCap.round;
    for (var i = 0; i <= 10; i++) {
      final angle = _start + _sweep * i / 10;
      final outer = Offset(
        center.dx + math.cos(angle) * (radius - 1),
        center.dy + math.sin(angle) * (radius - 1),
      );
      final inner = Offset(
        center.dx + math.cos(angle) * (radius - (i % 5 == 0 ? 8 : 5)),
        center.dy + math.sin(angle) * (radius - (i % 5 == 0 ? 8 : 5)),
      );
      canvas.drawLine(inner, outer, ticks);
    }

    if (peakFraction case final peak?) {
      final angle = _start + _sweep * peak.clamp(0, 1);
      final inner = Offset(
        center.dx + math.cos(angle) * (radius - 8),
        center.dy + math.sin(angle) * (radius - 8),
      );
      final outer = Offset(
        center.dx + math.cos(angle) * (radius + 3),
        center.dy + math.sin(angle) * (radius + 3),
      );
      final peakTick = Paint()
        ..color = Mocha.yellow
        ..strokeWidth = 3
        ..strokeCap = StrokeCap.round;
      canvas.drawLine(inner, outer, peakTick);
      canvas.drawCircle(outer, 2, Paint()..color = Mocha.yellow);
    }

    final needleAngle = _start + _sweep * fraction;
    final needleEnd = Offset(
      center.dx + math.cos(needleAngle) * (radius - 13),
      center.dy + math.sin(needleAngle) * (radius - 13),
    );
    final needle = Paint()
      ..color = Mocha.text
      ..strokeWidth = 2
      ..strokeCap = StrokeCap.round;
    canvas.drawLine(center, needleEnd, needle);
    canvas.drawCircle(center, 3.5, Paint()..color = color);
  }

  @override
  bool shouldRepaint(covariant _GaugePainter oldDelegate) =>
      oldDelegate.fraction != fraction ||
      oldDelegate.peakFraction != peakFraction ||
      oldDelegate.color != color;
}

double _gaugeMaximum(double value) {
  if (value <= 0) return 100;
  final target = value * 1.2;
  final magnitude = math
      .pow(10, (math.log(target) / math.ln10).floor())
      .toDouble();
  final normalized = target / magnitude;
  final step = normalized <= 1
      ? 1
      : normalized <= 2
      ? 2
      : normalized <= 5
      ? 5
      : 10;
  return step * magnitude;
}

String _formatThroughput(double value) {
  if (value >= 1000000) return '${_oneDecimal(value / 1000000)}M';
  if (value >= 1000) return '${_oneDecimal(value / 1000)}K';
  return value >= 100 ? value.toStringAsFixed(0) : value.toStringAsFixed(1);
}

String _formatGaugeScale(double value) {
  if (value >= 1000000) {
    final scaled = value / 1000000;
    return '${scaled == scaled.roundToDouble() ? scaled.toStringAsFixed(0) : _oneDecimal(scaled)}M';
  }
  if (value >= 1000) {
    final scaled = value / 1000;
    return '${scaled == scaled.roundToDouble() ? scaled.toStringAsFixed(0) : _oneDecimal(scaled)}K';
  }
  return value.toStringAsFixed(0);
}

String _oneDecimal(double value) =>
    ((value * 10).round() / 10).toStringAsFixed(1);
