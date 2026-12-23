import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/ui/ask_card.dart';

void main() {
  testWidgets('unsupported HTML forms stay on desktop without submit', (
    tester,
  ) async {
    final ask = RemoteAsk.fromJson({
      'askId': 'ask-html-unsupported',
      'questions': [],
      'unsupported': true,
    });

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: AskCard(ask: ask, canAnswer: true, onSubmit: (_) async {}),
        ),
      ),
    );

    expect(find.text('此表单类型暂不支持在手机上提交。请在桌面 OMP 中完成，手机不会猜测答案。'), findsOneWidget);
    expect(find.text('提交回答'), findsNothing);
  });

  testWidgets('renders original choices and defaults, trims single Other', (
    tester,
  ) async {
    final ask = RemoteAsk.fromJson({
      'askId': 'ask-single',
      'questions': [
        {
          'id': 'message',
          'label': '补充说明',
          'kind': 'text',
          'default': '默认内容',
          'placeholder': '输入内容',
          'multiline': true,
        },
        {
          'id': 'mode',
          'label': '模式',
          'kind': 'single',
          'choices': [
            {'value': 'fast', 'label': '快速'},
            {'value': 'safe', 'label': '安全'},
          ],
          'default': 'safe',
          'allowOther': true,
        },
      ],
    });
    Map<String, Object?>? submitted;

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: AskCard(
            ask: ask,
            canAnswer: true,
            onSubmit: (answers) async => submitted = answers,
          ),
        ),
      ),
    );

    final textField = tester.widget<TextField>(find.byType(TextField).first);
    expect(textField.controller?.text, '默认内容');
    expect(textField.maxLines, 4);
    expect(textField.decoration?.hintText, '输入内容');

    final dropdown = tester.widget<DropdownButton<int>>(
      find.byType(DropdownButton<int>),
    );
    expect(dropdown.value, 1);
    expect(
      dropdown.items!
          .map((item) => item.child)
          .whereType<Text>()
          .map((item) => item.data),
      ['快速', '安全', '其他'],
    );

    await tester.tap(find.byType(DropdownButtonFormField<int>));
    await tester.pumpAndSettle();
    await tester.tap(find.text('其他').last);
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextFormField).last, ' 自定义值 ');
    await tester.tap(find.text('提交回答'));
    await tester.pump();

    expect(submitted, {'message': '默认内容', 'mode': '自定义值'});
  });

  testWidgets('preserves multiple choice order and appends one trimmed Other', (
    tester,
  ) async {
    final ask = RemoteAsk.fromJson({
      'askId': 'ask-multiple',
      'questions': [
        {
          'id': 'tags',
          'label': '标签',
          'kind': 'multiple',
          'choices': [
            {'value': 'first', 'label': '第一项'},
            {'value': 'second', 'label': '第二项'},
          ],
          'default': ['second'],
          'allowOther': true,
          'required': true,
        },
      ],
    });
    Map<String, Object?>? submitted;

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: AskCard(
            ask: ask,
            canAnswer: true,
            onSubmit: (answers) async => submitted = answers,
          ),
        ),
      ),
    );

    expect(
      tester
          .widget<CheckboxListTile>(
            find.widgetWithText(CheckboxListTile, '第一项'),
          )
          .value,
      isFalse,
    );
    expect(
      tester
          .widget<CheckboxListTile>(
            find.widgetWithText(CheckboxListTile, '第二项'),
          )
          .value,
      isTrue,
    );
    await tester.tap(find.widgetWithText(CheckboxListTile, '第一项'));
    await tester.pump();
    await tester.tap(find.widgetWithText(CheckboxListTile, '其他'));
    await tester.pump();
    await tester.enterText(find.byType(TextFormField), ' 自定义 ');
    await tester.tap(find.text('提交回答'));
    await tester.pump();

    expect(submitted, {
      'tags': ['first', 'second', '自定义'],
    });
  });

  testWidgets('validates original numeric min and max before submission', (
    tester,
  ) async {
    final ask = RemoteAsk.fromJson({
      'askId': 'ask-number',
      'questions': [
        {
          'id': 'count',
          'label': '数量',
          'kind': 'text',
          'inputType': 'number',
          'min': 2,
          'max': 5,
        },
      ],
    });
    var submitted = false;

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: AskCard(
            ask: ask,
            canAnswer: true,
            onSubmit: (_) async => submitted = true,
          ),
        ),
      ),
    );
    await tester.enterText(find.byType(TextFormField), '1');
    await tester.tap(find.text('提交回答'));
    await tester.pump();

    expect(find.text('不能小于 2'), findsOneWidget);
    expect(submitted, isFalse);
  });

  testWidgets('fresh Ask snapshot replaces same-id options and defaults', (
    tester,
  ) async {
    final first = RemoteAsk.fromJson({
      'askId': 'ask-same-id',
      'questions': [
        {'id': 'text', 'label': '说明', 'kind': 'text', 'default': '旧值'},
        {
          'id': 'mode',
          'label': '模式',
          'kind': 'single',
          'choices': [
            {'value': 'old', 'label': '旧选项'},
          ],
          'default': 'old',
        },
      ],
    });
    final next = RemoteAsk.fromJson({
      'askId': 'ask-same-id',
      'questions': [
        {'id': 'text', 'label': '说明', 'kind': 'text', 'default': '新值'},
        {
          'id': 'mode',
          'label': '模式',
          'kind': 'single',
          'choices': [
            {'value': 'new', 'label': '新选项'},
            {'value': 'also-new', 'label': '另一个选项'},
          ],
          'default': 'also-new',
        },
      ],
    });

    Future<void> pump(RemoteAsk ask) async {
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: AskCard(
              key: const ValueKey('ask'),
              ask: ask,
              canAnswer: true,
              onSubmit: (_) async {},
            ),
          ),
        ),
      );
    }

    await pump(first);
    expect(
      tester.widget<TextField>(find.byType(TextField).first).controller?.text,
      '旧值',
    );
    await pump(next);

    expect(
      tester.widget<TextField>(find.byType(TextField).first).controller?.text,
      '新值',
    );
    final dropdown = tester.widget<DropdownButton<int>>(
      find.byType(DropdownButton<int>),
    );
    expect(dropdown.value, 1);
    final optionLabels = dropdown.items!
        .map((item) => item.child)
        .whereType<Text>()
        .map((item) => item.data)
        .toList();
    expect(optionLabels, ['新选项', '另一个选项']);
    expect(optionLabels, isNot(contains('旧选项')));
  });
}
