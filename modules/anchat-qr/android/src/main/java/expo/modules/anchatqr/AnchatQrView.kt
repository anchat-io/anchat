package expo.modules.anchatqr

import android.annotation.SuppressLint
import android.content.Context
import android.util.Size
import android.view.ViewGroup
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleOwner
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

class QrCodeEvent(@Field val data: String) : Record

/**
 * The back camera's preview with a ZXing analyzer on its frames. The camera is
 * bound to the activity's lifecycle while the view is on screen, so it stops
 * with the app and with the screen, and is released when the view goes.
 *
 * Every read is sent: the screen that owns the scan latches the first one
 * (SafetyNumberScanner), exactly as it does with expo-camera's continuous reads.
 * The camera permission is the app's permission module's: this view is mounted
 * only after it is granted, so there is no request here.
 */
@SuppressLint("ViewConstructor")
class AnchatQrView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onCode by EventDispatcher<QrCodeEvent>()

  // The PreviewView adds its TextureView only when the camera asks for a surface,
  // and asks for a layout then. React Native drops a native child's layout
  // request, so the TextureView stayed 0x0, never gave a surface, and CameraX
  // closed the camera ("getSurface done with results: [null,
  // …]", "Posting surface closed"). ExpoView then measures and lays out itself.
  override val shouldUseAndroidLayout = true

  private val previewView = PreviewView(context).apply {
    // The surface is drawn into the view tree, under the overlay the screen puts
    // over it; a TextureView-backed preview keeps that stacking right.
    implementationMode = PreviewView.ImplementationMode.COMPATIBLE
    scaleType = PreviewView.ScaleType.FILL_CENTER
  }
  private var analysisExecutor: ExecutorService? = null
  private var cameraProvider: ProcessCameraProvider? = null
  private var released = false

  init {
    addView(
      previewView,
      ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
    )
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    measureChild(previewView, widthMeasureSpec, heightMeasureSpec)
    setMeasuredDimension(
      resolveSize(previewView.measuredWidth, widthMeasureSpec),
      resolveSize(previewView.measuredHeight, heightMeasureSpec),
    )
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    previewView.layout(0, 0, right - left, bottom - top)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    bind()
  }

  override fun onDetachedFromWindow() {
    cameraProvider?.unbindAll()
    super.onDetachedFromWindow()
  }

  private fun bind() {
    if (released) return
    val owner = appContext.throwingActivity as LifecycleOwner
    val mainExecutor = ContextCompat.getMainExecutor(context)
    val providerFuture = ProcessCameraProvider.getInstance(context)
    providerFuture.addListener(
      {
        // A failure here (no camera, the camera in use) is thrown by get() and
        // crashes with its cause: a black preview that says nothing is worse.
        val provider = providerFuture.get()
        if (released) return@addListener
        val preview = Preview.Builder().build().also {
          it.surfaceProvider = previewView.surfaceProvider
        }
        val executor = analysisExecutor ?: Executors.newSingleThreadExecutor().also {
          analysisExecutor = it
        }
        val analysis = ImageAnalysis.Builder()
          // A QR code held at arm's length needs more than the 640x480 default.
          .setResolutionSelector(
            ResolutionSelector.Builder()
              .setResolutionStrategy(
                ResolutionStrategy(
                  Size(1280, 720),
                  ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER,
                ),
              )
              .build(),
          )
          // Decode the newest frame, never a queue of old ones.
          .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
          .build()
          .also { use ->
            use.setAnalyzer(
              executor,
              QrAnalyzer { text -> mainExecutor.execute { if (!released) onCode(QrCodeEvent(text)) } },
            )
          }
        provider.unbindAll()
        provider.bindToLifecycle(owner, CameraSelector.DEFAULT_BACK_CAMERA, preview, analysis)
        cameraProvider = provider
      },
      mainExecutor,
    )
  }

  /** The view is going away for good (OnViewDestroys): the camera and the decoding thread are let go. */
  fun release() {
    released = true
    cameraProvider?.unbindAll()
    analysisExecutor?.shutdown()
    analysisExecutor = null
  }
}
