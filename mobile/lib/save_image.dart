import 'package:flutter/services.dart';

const MethodChannel saveImageChannel = MethodChannel(
  'dev.ohmypi.omp_remote/save_image',
);

Future<void> saveImage(Uint8List bytes) async {
  if (bytes.isEmpty) {
    throw ArgumentError.value(bytes, 'bytes', 'Image data must not be empty');
  }

  await saveImageChannel.invokeMethod<void>('saveImage', <String, Object>{
    'bytes': bytes,
  });
}
