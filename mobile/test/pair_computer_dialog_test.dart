import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:omp_remote/remote/app_state.dart';
import 'package:omp_remote/remote/remote_client.dart';
import 'package:omp_remote/ui/pair_computer_dialog.dart';

void main() {
  testWidgets(
    'shows pairing errors and allows corrected retry with leading zero',
    (tester) async {
      final submittedCodes = <String>[];
      final pairedComputer = PairedComputer(
        computerId: 'computer-a',
        label: '开发机',
        ownerId: 'owner-a',
        ownerName: '所有者',
        enabled: true,
      );
      Future<PairedComputer?>? pairingResult;

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: Builder(
              builder: (context) => FilledButton(
                onPressed: () {
                  pairingResult = showDialog<PairedComputer>(
                    context: context,
                    barrierDismissible: false,
                    builder: (_) => PairComputerDialog(
                      onPair: (code) async {
                        submittedCodes.add(code);
                        if (submittedCodes.length == 1) {
                          throw const RemoteProtocolException(
                            'pair_code_invalid',
                            '配对码错误或已过期，请重新输入。',
                          );
                        }
                        return pairedComputer;
                      },
                    ),
                  );
                },
                child: const Text('打开配对'),
              ),
            ),
          ),
        ),
      );

      await tester.tap(find.text('打开配对'));
      await tester.pumpAndSettle();
      final input = find.byType(TextField);
      expect(
        tester.widget<TextField>(input).keyboardType,
        TextInputType.number,
      );

      await tester.enterText(input, '00123456');
      await tester.pump();
      expect(tester.widget<TextField>(input).controller?.text, '00123456');
      await tester.tap(find.text('验证并配对'));
      await tester.pumpAndSettle();

      expect(find.text('配对码错误或已过期，请重新输入。'), findsOneWidget);
      expect(tester.widget<TextField>(input).controller?.text, '00123456');

      await tester.enterText(input, '00987654');
      await tester.pump();
      expect(find.byKey(const ValueKey('pairing-error')), findsNothing);
      await tester.tap(find.text('验证并配对'));
      await tester.pumpAndSettle();

      expect(submittedCodes, ['00123456', '00987654']);
      expect(pairingResult, isNotNull);
      final result = await pairingResult!;
      expect(result?.computerId, 'computer-a');
      expect(result?.enabled, isTrue);
    },
  );
}
