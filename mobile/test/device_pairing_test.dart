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
    expect(device.displayLabel, '开发机');
  });

  test('incomplete computer metadata does not report a false pairing', () {
    final device = PairedDevice.fromJson({
      'deviceId': 'desktop-a',
      'kind': 'desktop',
      'label': '注册时的设备名称',
      'createdAt': 1,
      'computer': {'label': '过期电脑名称', 'enabled': true},
    });

    expect(device.computerPaired, isFalse);
    expect(device.computerEnabled, isFalse);
    expect(device.displayLabel, '注册时的设备名称');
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
      expect(disabled.displayLabel, '开发机');
      expect(enabled.computerPaired, isTrue);
      expect(enabled.computerEnabled, isTrue);
      expect(enabled.displayLabel, '笔记本');
    },
  );
}
