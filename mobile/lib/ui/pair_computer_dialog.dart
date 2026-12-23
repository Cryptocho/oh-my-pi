import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';

import '../remote/app_state.dart';
import '../remote/remote_client.dart';
import 'theme.dart';

class PairComputerDialog extends StatefulWidget {
  const PairComputerDialog({required this.onPair, super.key});

  final Future<PairedComputer> Function(String code) onPair;

  @override
  State<PairComputerDialog> createState() => _PairComputerDialogState();
}

class _PairComputerDialogState extends State<PairComputerDialog> {
  final TextEditingController _code = TextEditingController();
  String? _error;
  bool _working = false;

  @override
  void dispose() {
    _code.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_working) return;
    final code = _code.text;
    if (!RegExp(r'^[0-9]{8}$').hasMatch(code)) {
      setState(() => _error = '请输入完整的 8 位数字配对码。');
      return;
    }
    setState(() {
      _working = true;
      _error = null;
    });
    try {
      final computer = await widget.onPair(code);
      if (mounted) Navigator.of(context).pop(computer);
    } catch (error) {
      if (mounted) {
        setState(() {
          _error = switch (error) {
            RemoteProtocolException(:final message) => message,
            FormatException(:final message) => message,
            TimeoutException() => '服务器响应超时，正在重连；配对结果可能未知。请刷新设备列表确认后再重试。',
            _ => '配对失败，请检查网络或代码后重试：$error',
          };
        });
      }
    } finally {
      if (mounted) setState(() => _working = false);
    }
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: const Text('配对 OMP 电脑'),
    content: Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        TextField(
          controller: _code,
          autofocus: true,
          autocorrect: false,
          enableSuggestions: false,
          enabled: !_working,
          keyboardType: TextInputType.number,
          textInputAction: TextInputAction.done,
          inputFormatters: [FilteringTextInputFormatter.digitsOnly],
          maxLength: 8,
          onChanged: (_) => setState(() => _error = null),
          onSubmitted: (_) => _submit(),
          decoration: const InputDecoration(
            labelText: '一次性配对码',
            helperText: '8 位数字；请在电脑 OMP 中发起配对后输入',
          ),
        ),
        if (_error case final error?) ...[
          const SizedBox(height: 8),
          Text(
            error,
            key: const ValueKey('pairing-error'),
            style: const TextStyle(color: Mocha.red),
          ),
        ],
      ],
    ),
    actions: [
      TextButton(
        onPressed: _working ? null : () => Navigator.of(context).pop(),
        child: const Text('取消'),
      ),
      FilledButton(
        onPressed: _working || _code.text.length != 8 ? null : _submit,
        child: _working
            ? const SizedBox.square(
                dimension: 18,
                child: CircularProgressIndicator(strokeWidth: 2),
              )
            : const Text('验证并配对'),
      ),
    ],
  );
}
