package expo.modules.anchatntfy

import android.content.Context
import androidx.annotation.ColorInt
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * The look every notification this module posts shares: small icon and accent.
 *
 * ONE SOURCE, THE APP'S OWN CONFIG. Both resources are generated into the APP
 * package by the expo-notifications config plugin from app.config.js
 * (`notification.icon` → drawable `notification_icon`, the white silhouette;
 * `notification.color` → color `notification_icon_color`, the brand teal).
 * They are resolved by name because they live in the app's R, not this
 * module's. Changing either in app.config.js changes every notification here —
 * messages, calls, the ongoing-call and the service notification alike.
 *
 * The small icon must be that silhouette. Android draws only its alpha channel,
 * so anything else — the launcher icon, which the call paths used to pass —
 * renders as a white blob in the status bar.
 *
 * NO FALLBACK. A missing resource means the app was built without the
 * notification config, and that is a build error to see, not something to
 * paper over with a generic icon nobody notices is wrong.
 */
internal object NotificationStyle {

  /** Sets the small icon and accent colour on [builder]. */
  fun apply(ctx: Context, builder: NotificationCompat.Builder): NotificationCompat.Builder =
    builder.setSmallIcon(smallIcon(ctx)).setColor(accentColor(ctx))

  private fun smallIcon(ctx: Context): Int = appResource(ctx, "notification_icon", "drawable")

  @ColorInt
  private fun accentColor(ctx: Context): Int =
    ContextCompat.getColor(ctx, appResource(ctx, "notification_icon_color", "color"))

  private fun appResource(ctx: Context, name: String, type: String): Int {
    val id = ctx.resources.getIdentifier(name, type, ctx.packageName)
    check(id != 0) {
      "$type/$name is missing from ${ctx.packageName}: the expo-notifications " +
        "plugin in app.config.js generates it — rebuild the native project."
    }
    return id
  }
}
