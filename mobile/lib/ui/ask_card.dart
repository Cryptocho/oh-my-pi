import 'package:material_ui/material_ui.dart';

import '../remote/models.dart';
import 'theme.dart';

class AskCard extends StatefulWidget {
  const AskCard({
    required this.ask,
    required this.canAnswer,
    required this.onSubmit,
    super.key,
  });

  final RemoteAsk ask;
  final bool canAnswer;
  final Future<void> Function(Map<String, Object?> answers) onSubmit;

  @override
  State<AskCard> createState() => _AskCardState();
}

class _AskCardState extends State<AskCard> {
  final Map<String, Object?> _answers = {};
  final Map<String, TextEditingController> _text = {};
  final Map<String, TextEditingController> _otherText = {};
  final Map<String, bool> _otherSelected = {};
  final _form = GlobalKey<FormState>();

  @override
  void initState() {
    super.initState();
    _initialize();
  }

  @override
  void didUpdateWidget(covariant AskCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!_sameAskDefinition(oldWidget.ask, widget.ask)) {
      _disposeFields();
      _initialize();
    }
  }

  bool _sameAskDefinition(RemoteAsk left, RemoteAsk right) {
    if (left.askId != right.askId ||
        left.title != right.title ||
        left.unsupported != right.unsupported ||
        left.questions.length != right.questions.length) {
      return false;
    }
    for (var index = 0; index < left.questions.length; index++) {
      final a = left.questions[index];
      final b = right.questions[index];
      if (a.id != b.id ||
          a.label != b.label ||
          a.kind != b.kind ||
          a.required != b.required ||
          a.allowOther != b.allowOther ||
          a.inputType != b.inputType ||
          a.placeholder != b.placeholder ||
          a.multiline != b.multiline ||
          a.min != b.min ||
          a.max != b.max ||
          a.minLength != b.minLength ||
          a.maxLength != b.maxLength ||
          a.pattern != b.pattern ||
          !_sameDefault(a.defaultValue, b.defaultValue) ||
          a.choices.length != b.choices.length) {
        return false;
      }
      for (var choiceIndex = 0; choiceIndex < a.choices.length; choiceIndex++) {
        if (a.choices[choiceIndex].value != b.choices[choiceIndex].value ||
            a.choices[choiceIndex].label != b.choices[choiceIndex].label) {
          return false;
        }
      }
    }
    return true;
  }

  bool _sameDefault(Object? left, Object? right) {
    if (left is List && right is List) {
      if (left.length != right.length) return false;
      for (var index = 0; index < left.length; index++) {
        if (left[index] != right[index]) return false;
      }
      return true;
    }
    return left == right;
  }

  void _initialize() {
    for (final question in widget.ask.questions) {
      switch (question.kind) {
        case 'text':
          final initial = question.defaultValue is String
              ? question.defaultValue! as String
              : '';
          _text[question.id] = TextEditingController(text: initial);
          _answers[question.id] = initial;
        case 'single':
          if (question.defaultValue is String) {
            _answers[question.id] = question.defaultValue;
          }
          if (question.allowOther) {
            _otherSelected[question.id] = false;
            _otherText[question.id] = TextEditingController();
          }
        case 'multiple':
          _answers[question.id] = question.defaultValue is List
              ? List<String>.from(question.defaultValue! as List)
              : <String>[];
          if (question.allowOther) {
            _otherSelected[question.id] = false;
            _otherText[question.id] = TextEditingController();
          }
      }
    }
  }

  void _disposeFields() {
    for (final controller in [..._text.values, ..._otherText.values]) {
      controller.dispose();
    }
    _text.clear();
    _otherText.clear();
    _otherSelected.clear();
    _answers.clear();
  }

  @override
  void dispose() {
    _disposeFields();
    super.dispose();
  }

  Future<void> _submit() async {
    if (!widget.canAnswer || widget.ask.unsupported) return;
    if (!(_form.currentState?.validate() ?? true)) return;

    final answers = <String, Object?>{};
    for (final question in widget.ask.questions) {
      switch (question.kind) {
        case 'text':
          final value = _text[question.id]?.text ?? '';
          if (question.required && value.isEmpty) return;
          if (value.isNotEmpty) answers[question.id] = value;
        case 'single':
          if (_otherSelected[question.id] == true) {
            final value = _otherText[question.id]!.text.trim();
            if (value.isEmpty) {
              if (question.required) return;
            } else {
              answers[question.id] = value;
            }
          } else if (_answers[question.id] case final String value) {
            if (question.required && value.isEmpty) return;
            answers[question.id] = value;
          } else if (question.required) {
            return;
          }
        case 'multiple':
          final selected = Set<String>.from(
            _answers[question.id] as List<String>? ?? const <String>[],
          );
          final other = _otherSelected[question.id] == true
              ? _otherText[question.id]!.text.trim()
              : '';
          if (other.isNotEmpty) selected.add(other);
          final values = <String>[];
          for (final choice in question.choices) {
            if (selected.remove(choice.value)) values.add(choice.value);
          }
          if (selected.isNotEmpty) {
            values.addAll(selected);
          }
          if (question.required && values.isEmpty) return;
          if (values.isNotEmpty) answers[question.id] = values;
      }
    }
    await widget.onSubmit(answers);
  }

  @override
  Widget build(BuildContext context) => Card(
    margin: const EdgeInsets.fromLTRB(12, 8, 12, 7),
    color: const Color(0xff3a354d),
    child: Padding(
      padding: const EdgeInsets.all(14),
      child: Form(
        key: _form,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                const Icon(Icons.help_outline_rounded, color: Mocha.yellow),
                const SizedBox(width: 9),
                Expanded(
                  child: Text(
                    widget.ask.title ?? '需要你的回答',
                    style: Theme.of(context).textTheme.titleSmall,
                  ),
                ),
                if (!widget.canAnswer)
                  const Text('只读', style: TextStyle(color: Mocha.muted)),
              ],
            ),
            if (widget.ask.unsupported) ...[
              const SizedBox(height: 9),
              const Text(
                '此表单类型暂不支持在手机上提交。请在桌面 OMP 中完成，手机不会猜测答案。',
                style: TextStyle(color: Mocha.muted),
              ),
            ] else ...[
              const SizedBox(height: 9),
              ...widget.ask.questions.map(_question),
              if (!widget.canAnswer)
                const Padding(
                  padding: EdgeInsets.only(top: 6),
                  child: Text(
                    '获得控制权后可在此回答',
                    style: TextStyle(color: Mocha.muted),
                  ),
                )
              else
                Align(
                  alignment: Alignment.centerRight,
                  child: FilledButton(
                    onPressed: _submit,
                    child: const Text('提交回答'),
                  ),
                ),
            ],
          ],
        ),
      ),
    ),
  );

  Widget _question(AskQuestion question) {
    switch (question.kind) {
      case 'text':
        return Padding(
          padding: const EdgeInsets.only(bottom: 10),
          child: TextFormField(
            controller: _text[question.id],
            enabled: widget.canAnswer,
            keyboardType: _keyboardType(question.inputType),
            maxLines: question.multiline ? 4 : 1,
            decoration: InputDecoration(
              label: Text(question.label, softWrap: true),
              hintText: question.placeholder ?? '填写回答',
              isDense: true,
            ),
            validator: (value) => _validateText(question, value ?? ''),
            onChanged: (value) => _answers[question.id] = value,
          ),
        );
      case 'single':
        final otherIndex = question.choices.length;
        final selected = _otherSelected[question.id] == true
            ? otherIndex
            : question.choices.indexWhere(
                (choice) => choice.value == _answers[question.id],
              );
        return Padding(
          padding: const EdgeInsets.only(bottom: 8),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              DropdownButtonFormField<int>(
                initialValue: selected == -1 ? null : selected,
                itemHeight: null,
                isExpanded: true,
                decoration: InputDecoration(
                  label: Text(question.label, softWrap: true),
                  isDense: true,
                ),
                items: [
                  for (var index = 0; index < question.choices.length; index++)
                    DropdownMenuItem(
                      value: index,
                      child: Text(
                        question.choices[index].label,
                        softWrap: true,
                      ),
                    ),
                  if (question.allowOther)
                    DropdownMenuItem(
                      value: otherIndex,
                      child: const Text('其他'),
                    ),
                ],
                onChanged: widget.canAnswer
                    ? (index) => setState(() {
                        if (index == otherIndex) {
                          _otherSelected[question.id] = true;
                          _answers.remove(question.id);
                        } else if (index != null) {
                          _otherSelected[question.id] = false;
                          _answers[question.id] = question.choices[index].value;
                        } else {
                          _otherSelected[question.id] = false;
                          _answers.remove(question.id);
                        }
                      })
                    : null,
                validator: (index) {
                  if (!question.required) return null;
                  if (index == null) return '请选择一项';
                  if (index == otherIndex &&
                      _otherText[question.id]!.text.trim().isEmpty) {
                    return '请填写其他答案';
                  }
                  if (index < otherIndex &&
                      question.choices[index].value.isEmpty) {
                    return '请选择一项';
                  }
                  return null;
                },
              ),
              if (_otherSelected[question.id] == true) _otherField(question),
            ],
          ),
        );
      case 'multiple':
        final selected =
            (_answers[question.id] as List<String>? ?? const <String>[]);
        final otherText = _otherText[question.id]?.text.trim() ?? '';
        final hasSelection =
            selected.isNotEmpty ||
            (_otherSelected[question.id] == true && otherText.isNotEmpty);
        return Padding(
          padding: const EdgeInsets.only(bottom: 8),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(question.label, style: const TextStyle(color: Mocha.text)),
              ...question.choices.map(
                (choice) => CheckboxListTile(
                  value: selected.contains(choice.value),
                  onChanged: widget.canAnswer
                      ? (checked) => setState(() {
                          final next = {...selected};
                          if (checked == true) {
                            next.add(choice.value);
                          } else {
                            next.remove(choice.value);
                          }
                          _answers[question.id] = question.choices
                              .where((item) => next.contains(item.value))
                              .map((item) => item.value)
                              .toList();
                        })
                      : null,
                  title: Text(choice.label),
                  contentPadding: EdgeInsets.zero,
                  dense: true,
                  controlAffinity: ListTileControlAffinity.leading,
                ),
              ),
              if (question.allowOther) ...[
                CheckboxListTile(
                  value: _otherSelected[question.id] == true,
                  onChanged: widget.canAnswer
                      ? (checked) => setState(() {
                          _otherSelected[question.id] = checked == true;
                        })
                      : null,
                  title: const Text('其他'),
                  contentPadding: EdgeInsets.zero,
                  dense: true,
                  controlAffinity: ListTileControlAffinity.leading,
                ),
                if (_otherSelected[question.id] == true) _otherField(question),
              ],
              if (question.required && !hasSelection)
                const Text('至少选择一项', style: TextStyle(color: Mocha.red)),
            ],
          ),
        );
    }
    return const SizedBox.shrink();
  }

  Widget _otherField(AskQuestion question) => Padding(
    padding: const EdgeInsets.only(bottom: 10),
    child: TextFormField(
      controller: _otherText[question.id],
      enabled: widget.canAnswer,
      decoration: const InputDecoration(
        labelText: '其他答案',
        hintText: '填写其他内容',
        isDense: true,
      ),
      validator: (value) {
        if (question.required &&
            _otherSelected[question.id] == true &&
            (value ?? '').trim().isEmpty) {
          if (question.kind == 'multiple' &&
              (_answers[question.id] as List<String>? ?? const []).isNotEmpty) {
            return null;
          }
          return '请填写其他答案';
        }
        return null;
      },
      onChanged: (_) => setState(() {}),
    ),
  );

  TextInputType _keyboardType(String inputType) => switch (inputType) {
    'tel' => TextInputType.phone,
    'email' => TextInputType.emailAddress,
    'url' => TextInputType.url,
    'number' || 'range' => const TextInputType.numberWithOptions(
      decimal: true,
      signed: true,
    ),
    _ => TextInputType.text,
  };

  String? _validateText(AskQuestion question, String value) {
    if (question.required && value.isEmpty) return '请填写此项';
    if (value.isEmpty) return null;
    if (question.minLength != null && value.length < question.minLength!) {
      return '至少输入 ${question.minLength} 个字符';
    }
    if (question.maxLength != null && value.length > question.maxLength!) {
      return '最多输入 ${question.maxLength} 个字符';
    }
    if (question.inputType == 'number' || question.inputType == 'range') {
      final number = num.tryParse(value);
      if (number == null || !number.isFinite) return '请输入有效数字';
      if (question.min != null && number < question.min!) {
        return '不能小于 ${question.min}';
      }
      if (question.max != null && number > question.max!) {
        return '不能大于 ${question.max}';
      }
    } else if (question.inputType == 'email' &&
        !RegExp(r'^[^@\s]+@[^@\s]+\.[^@\s]+$').hasMatch(value)) {
      return '请输入有效邮箱地址';
    } else if (question.inputType == 'url') {
      final uri = Uri.tryParse(value);
      if (uri == null || !uri.hasScheme || uri.host.isEmpty) {
        return '请输入有效网址';
      }
    }
    final pattern = question.pattern;
    if (pattern != null) {
      try {
        if (!RegExp('^(?:$pattern)\$', unicode: true).hasMatch(value)) {
          return '格式不符合要求';
        }
      } on FormatException {
        // Desktop remains authoritative when its HTML pattern cannot be
        // reproduced by the Flutter regex engine.
      }
    }
    return null;
  }
}
