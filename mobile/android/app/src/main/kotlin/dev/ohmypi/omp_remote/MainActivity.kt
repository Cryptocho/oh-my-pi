package dev.ohmypi.omp_remote

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

class MainActivity : FlutterActivity() {
    private var pendingGallerySave: Pair<ByteArray, MethodChannel.Result>? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(
            flutterEngine.dartExecutor.binaryMessenger,
            SAVE_IMAGE_CHANNEL,
        ).setMethodCallHandler { call, result ->
            if (call.method != "saveImage") {
                result.notImplemented()
                return@setMethodCallHandler
            }

            val bytes = call.argument<ByteArray>("bytes")
            if (bytes == null || bytes.isEmpty()) {
                result.error("invalid_image", "Image data must not be empty", null)
                return@setMethodCallHandler
            }

            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q &&
                ContextCompat.checkSelfPermission(
                    this,
                    Manifest.permission.WRITE_EXTERNAL_STORAGE,
                ) != PackageManager.PERMISSION_GRANTED
            ) {
                if (pendingGallerySave != null) {
                    result.error(
                        "save_in_progress",
                        "A gallery save is already waiting for permission",
                        null,
                    )
                    return@setMethodCallHandler
                }
                pendingGallerySave = bytes to result
                requestPermissions(
                    arrayOf(Manifest.permission.WRITE_EXTERNAL_STORAGE),
                    WRITE_STORAGE_PERMISSION_REQUEST,
                )
                return@setMethodCallHandler
            }

            saveImage(bytes, result)
        }
    }

    @Deprecated("Deprecated in Android")
    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != WRITE_STORAGE_PERMISSION_REQUEST) return

        val pending = pendingGallerySave ?: return
        pendingGallerySave = null
        if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) {
            saveImage(pending.first, pending.second)
        } else {
            pending.second.error(
                "permission_denied",
                "Storage permission is required to save images on this Android version",
                null,
            )
        }
    }

    override fun onDestroy() {
        pendingGallerySave?.second?.error(
            "activity_destroyed",
            "The app closed before the image could be saved",
            null,
        )
        pendingGallerySave = null
        super.onDestroy()
    }

    private fun saveImage(bytes: ByteArray, result: MethodChannel.Result) {
        val appContext = applicationContext
        Thread(
            {
                val failure = try {
                    GalleryImageSaver.save(appContext, bytes)
                    null
                } catch (error: Exception) {
                    error
                }
                runOnUiThread {
                    when (failure) {
                        null -> result.success(null)
                        is IllegalArgumentException ->
                            result.error("unsupported_image", failure.message, null)
                        else -> result.error(
                            "save_failed",
                            failure.message ?: "Could not save image",
                            null,
                        )
                    }
                }
            },
            "omp-save-image",
        ).start()
    }

    companion object {
        private const val SAVE_IMAGE_CHANNEL = "dev.ohmypi.omp_remote/save_image"
        private const val WRITE_STORAGE_PERMISSION_REQUEST = 103
    }
}
