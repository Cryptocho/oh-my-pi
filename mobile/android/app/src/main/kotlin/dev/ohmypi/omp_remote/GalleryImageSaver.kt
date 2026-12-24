package dev.ohmypi.omp_remote

import android.content.ContentValues
import android.content.Context
import android.media.MediaScannerConnection
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.UUID

internal object GalleryImageSaver {
    private data class ImageFormat(val mimeType: String, val extension: String)

    fun save(context: Context, bytes: ByteArray) {
        require(bytes.isNotEmpty()) { "Image data must not be empty" }
        val format = detectFormat(bytes)
            ?: throw IllegalArgumentException("Unsupported image format")

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            saveWithMediaStore(context, bytes, format)
        } else {
            saveWithLegacyStorage(context, bytes, format)
        }
    }

    private fun saveWithMediaStore(context: Context, bytes: ByteArray, format: ImageFormat) {
        val resolver = context.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.Images.Media.DISPLAY_NAME, fileName(format))
            put(MediaStore.Images.Media.MIME_TYPE, format.mimeType)
            put(
                MediaStore.Images.Media.RELATIVE_PATH,
                "${Environment.DIRECTORY_PICTURES}/OMP Remote",
            )
            put(MediaStore.Images.Media.IS_PENDING, 1)
        }
        val collection = MediaStore.Images.Media.getContentUri(
            MediaStore.VOLUME_EXTERNAL_PRIMARY,
        )
        val uri = resolver.insert(collection, values)
            ?: throw IOException("Could not create a gallery image")

        try {
            val output = resolver.openOutputStream(uri, "w")
                ?: throw IOException("Could not open the gallery image")
            output.use { it.write(bytes) }

            val publishedValues = ContentValues().apply {
                put(MediaStore.Images.Media.IS_PENDING, 0)
            }
            if (resolver.update(uri, publishedValues, null, null) != 1) {
                throw IOException("Could not publish the gallery image")
            }
        } catch (error: Exception) {
            resolver.delete(uri, null, null)
            throw error
        }
    }

    @Suppress("DEPRECATION")
    private fun saveWithLegacyStorage(context: Context, bytes: ByteArray, format: ImageFormat) {
        val pictures = Environment.getExternalStoragePublicDirectory(
            Environment.DIRECTORY_PICTURES,
        )
        val directory = File(pictures, "OMP Remote")
        if (!directory.isDirectory && !directory.mkdirs()) {
            throw IOException("Could not create the OMP Remote pictures folder")
        }

        val file = File(directory, fileName(format))
        try {
            FileOutputStream(file).use { it.write(bytes) }
        } catch (error: Exception) {
            file.delete()
            throw error
        }
        MediaScannerConnection.scanFile(
            context,
            arrayOf(file.absolutePath),
            arrayOf(format.mimeType),
            null,
        )
    }

    private fun fileName(format: ImageFormat) =
        "omp_remote_${UUID.randomUUID()}.${format.extension}"

    private fun detectFormat(bytes: ByteArray): ImageFormat? {
        fun matches(offset: Int, signature: IntArray): Boolean =
            offset >= 0 &&
                bytes.size >= offset + signature.size &&
                signature.indices.all { (bytes[offset + it].toInt() and 0xff) == signature[it] }

        fun ascii(offset: Int, length: Int): String {
            if (offset < 0 || bytes.size < offset + length) return ""
            return String(bytes, offset, length, Charsets.US_ASCII)
        }

        if (matches(0, intArrayOf(0xff, 0xd8, 0xff))) return ImageFormat("image/jpeg", "jpg")
        if (matches(0, intArrayOf(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) ||
            matches(0, intArrayOf(0x47, 0x49, 0x46, 0x38, 0x37, 0x61)) ||
            matches(0, intArrayOf(0x47, 0x49, 0x46, 0x38, 0x39, 0x61)) ||
            matches(0, intArrayOf(0x42, 0x4d))
        ) {
            return when {
                matches(0, intArrayOf(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) ->
                    ImageFormat("image/png", "png")
                ascii(0, 3) == "GIF" -> ImageFormat("image/gif", "gif")
                else -> ImageFormat("image/bmp", "bmp")
            }
        }
        if (ascii(0, 4) == "RIFF" && ascii(8, 4) == "WEBP") {
            return ImageFormat("image/webp", "webp")
        }
        if (matches(0, intArrayOf(0x49, 0x49, 0x2a, 0x00)) ||
            matches(0, intArrayOf(0x4d, 0x4d, 0x00, 0x2a))
        ) {
            return ImageFormat("image/tiff", "tif")
        }
        if (ascii(4, 4) == "ftyp") {
            val brands = mutableListOf(ascii(8, 4))
            var brandOffset = 16
            while (brandOffset + 4 <= minOf(bytes.size, 64)) {
                brands += ascii(brandOffset, 4)
                brandOffset += 4
            }
            if (brands.any { it == "avif" || it == "avis" }) {
                return ImageFormat("image/avif", "avif")
            }
            if (brands.any { it in setOf("heic", "heix", "hevc", "hevx") }) {
                return ImageFormat("image/heic", "heic")
            }
            if (brands.any { it == "mif1" || it == "msf1" }) {
                return ImageFormat("image/heif", "heif")
            }
        }
        return null
    }
}
