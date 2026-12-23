import 'package:flutter_test/flutter_test.dart';
import 'package:omp_remote/remote/app_state.dart';

void main() {
  test('an activated desktop without Computer metadata is still unpaired', () {
    final device = PairedDevice.fromJson({
      'deviceId': 'desktop-a',
      'kind': 'desktop',
      'label': '开发机',
      'createdAt': 1,
    });

    expect(device.computerPaired, isFalse);
    expect(device.computerId, isNull);
  });

  test(
    'Computer metadata distinguishes paired disabled and enabled states',
    () {
      final disabled = PairedDevice.fromJson({
        'deviceId': 'desktop-a',
        'kind': 'desktop',
        'label': '开发机',
        'createdAt': 1,
        'computer': {
          'computerId': 'computer-a',
          'label': '开发机',
          'enabled': false,
        },
      });
      final enabled = PairedDevice.fromJson({
        'deviceId': 'desktop-b',
        'kind': 'desktop',
        'label': '笔记本',
        'createdAt': 2,
        'computer': {
          'computerId': 'computer-b',
          'label': '笔记本',
          'enabled': true,
        },
      });

      expect(disabled.computerPaired, isTrue);
      expect(disabled.computerEnabled, isFalse);
      expect(enabled.computerPaired, isTrue);
      expect(enabled.computerEnabled, isTrue);
    },
  );
}
