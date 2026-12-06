package expo.modules.anchatqr

import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.ReaderException
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader

/**
 * Reads a QR code out of one camera frame. Only the luminance plane is needed
 * (the first plane of YUV_420_888 is the grey image), and a QR code is found by
 * its three corner squares in any orientation, so the frame is not rotated.
 */
internal class QrAnalyzer(private val onText: (String) -> Unit) : ImageAnalysis.Analyzer {
  private val reader = QRCodeReader()
  private val hints = mapOf<DecodeHintType, Any>(
    DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
    DecodeHintType.TRY_HARDER to true,
  )

  override fun analyze(image: ImageProxy) {
    try {
      val plane = image.planes[0]
      val rowStride = plane.rowStride
      // The last row of the buffer may stop at the image's width, not the stride:
      // pad it, so the source can read every row whole.
      val luminance = ByteArray(rowStride * image.height)
      val buffer = plane.buffer
      buffer.get(luminance, 0, minOf(buffer.remaining(), luminance.size))
      val source = PlanarYUVLuminanceSource(
        luminance, rowStride, image.height, 0, 0, image.width, image.height, false,
      )
      val text = try {
        reader.decode(BinaryBitmap(HybridBinarizer(source)), hints).text
      } catch (_: ReaderException) {
        // A frame with no QR code in it is the normal frame: ZXing says so with
        // NotFound / Checksum / Format exceptions, one per frame the camera
        // sends while it looks. Anything that is not a ReaderException is a real
        // fault and propagates.
        null
      } finally {
        reader.reset()
      }
      if (text != null) onText(text)
    } finally {
      image.close()
    }
  }
}
