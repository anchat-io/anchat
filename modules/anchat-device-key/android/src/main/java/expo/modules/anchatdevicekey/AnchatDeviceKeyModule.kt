package expo.modules.anchatdevicekey

import android.app.KeyguardManager
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.os.CancellationSignal
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.security.keystore.UserNotAuthenticatedException
import android.util.Base64
import android.util.Log
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.io.File
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec

/**
 * AnchatDeviceKeyModule — the device key a gateway session is bound to
 * (Orama device-bound sessions).
 *
 * One P-256 key per account in the Android Keystore, in StrongBox where the
 * phone has one and in the TEE otherwise, never leaving it: the gateway names
 * the device by the key's thumbprint, and a session bound to it refreshes only
 * with the key's signature, so a refresh token copied off the phone is
 * worthless. The key signs without user authentication — the session refreshes
 * in the background.
 *
 * A key the Keystore holds only in software is refused and removed: it would
 * not bind the session to this hardware. There is no software fallback. A key
 * in secure hardware that does not say which kind (SECURITY_LEVEL_UNKNOWN_SECURE,
 * e.g. the Solana Seeker's) is hardware and is kept, as "unknown_secure"; the
 * level a refused key was held at is named in the refusal.
 */
class AnchatDeviceKeyModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("AnchatDeviceKey")

    // The key under `alias`, created when there is none: its public point as
    // JWK coordinates, and where it is held.
    AsyncFunction("ensureKey") { alias: String ->
      describe(alias, existing(alias) ?: create(alias))
    }

    // The key under `alias`, or null: never creates one.
    AsyncFunction("findKey") { alias: String ->
      existing(alias)?.let { describe(alias, it) }
    }

    // An ECDSA P-256 / SHA-256 signature over the UTF-8 bytes of `message`,
    // ASN.1 DER, as base64url.
    AsyncFunction("sign") { alias: String, message: String ->
      val key = existing(alias) ?: throw DeviceKeyException("DEVICE_KEY_MISSING", "no device key under this alias")
      try {
        val signer = Signature.getInstance("SHA256withECDSA")
        signer.initSign(key)
        signer.update(message.toByteArray(Charsets.UTF_8))
        base64url(signer.sign())
      } catch (e: Exception) {
        throw DeviceKeyException("DEVICE_KEY_SIGN_FAILED", e.message ?: e.javaClass.simpleName, e)
      }
    }

    // Every alias this module holds a key under: for the launch sweep of keys
    // whose account is no longer on the device.
    AsyncFunction("listKeys") {
      try {
        keyStore().aliases().toList()
          .filter { it.startsWith(PREFIX) }
          .map { it.removePrefix(PREFIX) }
      } catch (e: Exception) {
        throw DeviceKeyException("DEVICE_KEY_READ_FAILED", e.message ?: e.javaClass.simpleName, e)
      }
    }

    // Hardware key attestation (Orama device attestation): a new key
    // generated in StrongBox or the TEE with `binding` — SHA-256(challenge ‖
    // device_id), 32 bytes, base64 — as its attestation challenge, and its
    // certificate chain, leaf first, each DER in standard base64. The chain
    // roots in Google's hardware attestation root and names this package, its
    // signing certificate, the boot state and the app version; nothing here
    // asks Google Play services, so GrapheneOS attests the same way. The key
    // proves only this one attestation and is removed once its chain is read.
    AsyncFunction("attestKey") { alias: String, binding: String ->
      val challenge =
        try {
          Base64.decode(binding, Base64.DEFAULT)
        } catch (e: Exception) {
          throw DeviceKeyException("ATTEST_BINDING_INVALID", "the binding is not base64", e)
        }
      if (challenge.size != 32) {
        throw DeviceKeyException("ATTEST_BINDING_INVALID", "the binding is ${challenge.size} bytes, not 32")
      }
      val name = "$ATTEST_PREFIX$alias"
      try {
        try {
          generateAttested(name, challenge, strongBox = true)
        } catch (e: Exception) {
          // No StrongBox: the TEE attests, still in hardware.
          keyStore().deleteEntry(name)
          generateAttested(name, challenge, strongBox = false)
        }
        val chain = keyStore().getCertificateChain(name)
          ?: throw DeviceKeyException("ATTEST_FAILED", "the Keystore returned no certificate chain")
        chain.map { Base64.encodeToString(it.encoded, Base64.NO_WRAP) }
      } catch (e: DeviceKeyException) {
        throw e
      } catch (e: Exception) {
        throw DeviceKeyException("ATTEST_FAILED", e.message ?: e.javaClass.simpleName, e)
      } finally {
        try {
          keyStore().deleteEntry(name)
        } catch (_: Exception) {
          // The next attestation generates under the same name, replacing it.
        }
      }
    }

    // Removes the key under `alias`. Removing one that is not there is not an
    // error: the outcome is the same.
    AsyncFunction("deleteKey") { alias: String ->
      try {
        keyStore().deleteEntry(entry(alias))
      } catch (e: Exception) {
        throw DeviceKeyException("DEVICE_KEY_DELETE_FAILED", e.message ?: e.javaClass.simpleName, e)
      }
    }

    // ── The App Lock PIN's key (appLock/pinHardware.ts) ────────────────────
    //
    // A second kind of key, apart from the device key: its own alias prefix, so
    // `listKeys` (and the launch sweep that deletes every device key of an
    // account no longer here) never sees one. One HMAC-SHA256 key per PIN in the
    // Keystore, in StrongBox where the phone has one and in the TEE otherwise,
    // used without user authentication: the PIN is the gate. The PIN's check is
    // this key's HMAC over the PIN's Argon2id key, so a copied PIN record is of
    // no use without this phone's hardware. A key the Keystore holds only in
    // software is refused by name and removed; there is no software fallback.

    // A new key under `alias`, replacing any there: "strongbox", "tee" or
    // "unknown_secure".
    AsyncFunction("createPinKey") { alias: String ->
      val name = pinEntry(alias)
      try {
        keyStore().deleteEntry(name)
      } catch (e: Exception) {
        throw DeviceKeyException("PIN_KEY_DELETE_FAILED", e.message ?: e.javaClass.simpleName, e)
      }
      val key =
        try {
          try {
            generatePinKey(name, strongBox = true)
          } catch (e: Exception) {
            // No StrongBox on this phone — StrongBoxUnavailableException, or a
            // ProviderException on some OEMs (as for the device key): the TEE
            // holds it, still in hardware. Where it ends up is checked below.
            keyStore().deleteEntry(name)
            generatePinKey(name, strongBox = false)
          }
        } catch (e: Exception) {
          throw DeviceKeyException("PIN_KEY_CREATE_FAILED", e.message ?: e.javaClass.simpleName, e)
        }
      val level =
        try {
          secretLevel(key)
        } catch (e: Exception) {
          throw DeviceKeyException("PIN_KEY_READ_FAILED", e.message ?: e.javaClass.simpleName, e)
        }
      val held = hardwareHolder(level)
      if (held == null) {
        try {
          keyStore().deleteEntry(name)
        } catch (e: Exception) {
          throw DeviceKeyException("PIN_KEY_DELETE_FAILED", e.message ?: e.javaClass.simpleName, e)
        }
        throw DeviceKeyException("PIN_HARDWARE_UNAVAILABLE", notHardware(level))
      }
      held
    }

    // HMAC-SHA256 of `data` (standard base64) under the PIN key `alias`: 32
    // bytes, standard base64.
    AsyncFunction("pinKeyMac") { alias: String, data: String ->
      val bytes =
        try {
          Base64.decode(data, Base64.DEFAULT)
        } catch (e: Exception) {
          throw DeviceKeyException("PIN_DATA_INVALID", "the data is not base64", e)
        }
      val stored: SecretKey? =
        try {
          keyStore().getKey(pinEntry(alias), null) as SecretKey?
        } catch (e: Exception) {
          throw DeviceKeyException("PIN_KEY_READ_FAILED", e.message ?: e.javaClass.simpleName, e)
        }
      val key = stored ?: throw DeviceKeyException("PIN_KEY_MISSING", "no PIN key under this alias")
      try {
        val mac = Mac.getInstance(KeyProperties.KEY_ALGORITHM_HMAC_SHA256)
        mac.init(key)
        Base64.encodeToString(mac.doFinal(bytes), Base64.NO_WRAP)
      } catch (e: Exception) {
        throw DeviceKeyException("PIN_KEY_MAC_FAILED", e.message ?: e.javaClass.simpleName, e)
      }
    }

    // Removes the PIN key under `alias`; one that is not there is already removed.
    AsyncFunction("deletePinKey") { alias: String ->
      try {
        keyStore().deleteEntry(pinEntry(alias))
      } catch (e: Exception) {
        throw DeviceKeyException("PIN_KEY_DELETE_FAILED", e.message ?: e.javaClass.simpleName, e)
      }
    }

    // Every alias a PIN key is held under: for the teardown of an account's PIN
    // keys, including one a set that was interrupted left behind.
    AsyncFunction("listPinKeys") {
      try {
        keyStore().aliases().toList()
          .filter { it.startsWith(PIN_PREFIX) }
          .map { it.removePrefix(PIN_PREFIX) }
      } catch (e: Exception) {
        throw DeviceKeyException("PIN_KEY_READ_FAILED", e.message ?: e.javaClass.simpleName, e)
      }
    }

    // ── The history key ──────────────────
    //
    // 32 bytes per account root that seal what the phone keeps of its history
    // (`historyVault.ts`). They are stored only as their AES-256-GCM wrap under a
    // Keystore key that is usable ONLY WHILE THE DEVICE IS UNLOCKED
    // (setUnlockedDeviceRequired), held in StrongBox where the phone has one,
    // else the TEE, else secure hardware that does not say which kind; a key in
    // software is refused and removed. The wrap is a file in the no-backup dir.
    // A read while locked, or while the screen is off (`requireScreenOn`), is
    // HISTORY_LOCKED, never "absent"; one in the moment between the keyguard's
    // unlock and the Keystore's is HISTORY_UNLOCK_PENDING.

    // The key arrives as bytes (a Uint8Array), never as a string of it.
    AsyncFunction("historyKeyStore") { id: String, key: ByteArray ->
      requireHistoryId(id)
      val raw = key.copyOf()
      key.fill(0)
      if (raw.size != 32) {
        raw.fill(0)
        throw DeviceKeyException("HISTORY_KEY_INVALID", "the history key is not 32 bytes")
      }
      val file = historyFile(id)
      if (file.exists()) throw DeviceKeyException("HISTORY_KEY_EXISTS", "a history key is already stored under this id")
      val wrapping = createHistoryWrappingKey(id)
      val lockedBefore = lockedNow()
      val sealed =
        try {
          val cipher = Cipher.getInstance(HISTORY_CIPHER)
          cipher.init(Cipher.ENCRYPT_MODE, wrapping)
          val iv = cipher.iv
          if (iv.size != GCM_IV_BYTES) throw IllegalStateException("GCM IV is ${iv.size} bytes")
          iv + cipher.doFinal(raw)
        } catch (e: Exception) {
          throw historyFailure(e, "HISTORY_KEY_UNAVAILABLE", lockedBefore)
        } finally {
          raw.fill(0)
        }
      try {
        file.parentFile?.mkdirs()
        val part = File(file.parentFile, "${file.name}.part")
        part.writeBytes(sealed)
        if (!part.renameTo(file)) throw IllegalStateException("rename of the wrapped history key failed")
      } catch (e: Exception) {
        throw DeviceKeyException("HISTORY_KEY_UNAVAILABLE", e.message ?: e.javaClass.simpleName, e)
      }
    }

    // The key as bytes (a Uint8Array in JS, never a string of it), or null when none is stored
    // under `id`. A wrap whose Keystore key is gone is HISTORY_KEY_LOST (the key cannot come back).
    AsyncFunction("historyKeyRead") { id: String ->
      requireHistoryId(id)
      requireScreenOn()
      val opened = openHistoryKey(id) ?: return@AsyncFunction null
      try {
        // Asked again after the Keystore answered: a screen that went off during the read
        // gets nothing either.
        requireScreenOn()
      } catch (e: DeviceKeyException) {
        opened.fill(0)
        throw e
      }
      opened
    }

    // Whether the Keystore hands the key under `id` over now, without its bytes leaving the
    // module: true, or a refusal as `historyKeyRead`. With none under `id` (a store refused
    // before it landed), the device answers: the unlocked-device state is the device's, asked
    // of a key kept only for this question (`unlockProbeKey`), never of another root's key.
    // Null: that question could not be asked (no Keystore answer either way).
    AsyncFunction("historyKeyProbe") { id: String ->
      requireHistoryId(id)
      requireScreenOn()
      if (historyFile(id).exists()) {
        val opened = openHistoryKey(id) ?: return@AsyncFunction null
        opened.fill(0)
        requireScreenOn()
        return@AsyncFunction true
      }
      deviceUnlockedForKeystore().also { requireScreenOn() }
    }

    // Removes the probe key (`deviceUnlockedForKeystore`): an account's erase leaves no key of
    // the app's behind; the next probe makes it again.
    AsyncFunction("deleteUnlockProbeKey") {
      try {
        keyStore().deleteEntry(UNLOCK_PROBE_ALIAS)
      } catch (e: Exception) {
        throw DeviceKeyException("HISTORY_KEY_DELETE_FAILED", e.message ?: e.javaClass.simpleName, e)
      }
    }

    // Removes the wrap and its Keystore key; what is not there is already removed.
    AsyncFunction("historyKeyDelete") { id: String ->
      requireHistoryId(id)
      try {
        val file = historyFile(id)
        if (file.exists() && !file.delete()) throw IllegalStateException("the wrapped history key was not deleted")
        keyStore().deleteEntry(historyEntry(id))
      } catch (e: Exception) {
        throw DeviceKeyException("HISTORY_KEY_DELETE_FAILED", e.message ?: e.javaClass.simpleName, e)
      }
    }

    // Where the wrapping key is held: "strongbox", "tee" or "unknown_secure".
    AsyncFunction("historyKeyLevel") { id: String ->
      requireHistoryId(id)
      val held: SecretKey? =
        try {
          keyStore().getKey(historyEntry(id), null) as SecretKey?
        } catch (e: Exception) {
          throw DeviceKeyException("HISTORY_KEY_UNAVAILABLE", e.message ?: e.javaClass.simpleName, e)
        }
      val key = held ?: throw DeviceKeyException("HISTORY_KEY_LOST", "no Keystore key under this id")
      val level = secretLevel(key)
      hardwareHolder(level) ?: throw DeviceKeyException("HISTORY_KEY_UNAVAILABLE", notHardware(level))
    }

    AsyncFunction("isDeviceLocked") { keyguard().isDeviceLocked }

    // Whether the phone has a secure lock screen: without one it never locks and
    // a setUnlockedDeviceRequired key is always usable.
    AsyncFunction("isDeviceSecure") { keyguard().isDeviceSecure }

    // Android's own sheet for the phone's PIN, pattern or password, and nothing else: typing it
    // is what tells the Keystore the device is unlocked again (a fingerprint only adds an auth
    // token, and leaves a Keystore locked at a timeout locked). "confirmed", "cancelled" or
    // "locked_out"; no credential, PIN or token ever reaches JS. One sheet at a time.
    AsyncFunction("confirmDeviceCredential") { title: String, subtitle: String, promise: Promise ->
      confirmDeviceCredential(title, subtitle, promise)
    }.runOnQueue(Queues.MAIN)

    Events("deviceLocked", "deviceUnlocked")

    OnStartObserving("deviceLocked") { startLockListener() }
    OnStartObserving("deviceUnlocked") { startLockListener() }
    OnStopObserving("deviceLocked") { stopLockListener() }
    OnStopObserving("deviceUnlocked") { stopLockListener() }

    // A reload or a recreated React host tears the module down without
    // OnStopObserving, while the process, its main Handler and a receiver
    // registered on the application context live on.
    OnDestroy {
      stopLockListener()
      credentialSignal?.cancel()
      credentialSignal = null
    }
  }

  /** The credential sheet showing, if any: one at a time, cancelled with the module. */
  @Volatile private var credentialSignal: CancellationSignal? = null

  private fun confirmDeviceCredential(title: String, subtitle: String, promise: Promise) {
    try {
      requireScreenOn()
    } catch (e: DeviceKeyException) {
      promise.reject(e.code, e.message, e)
      return
    }
    val activity = appContext.currentActivity
    if (activity == null) {
      promise.reject("CREDENTIAL_NO_ACTIVITY", "no activity to show the credential sheet over", null)
      return
    }
    if (!keyguard().isDeviceSecure) {
      promise.reject("CREDENTIAL_NONE_SET", "the phone has no PIN, pattern or password", null)
      return
    }
    if (credentialSignal != null) {
      promise.reject("CREDENTIAL_IN_PROGRESS", "a credential sheet is already showing", null)
      return
    }
    val signal = CancellationSignal()
    credentialSignal = signal
    // DEVICE_CREDENTIAL alone: a biometric here would not open the Keystore (see above).
    val prompt =
      BiometricPrompt.Builder(activity)
        .setTitle(title)
        .setSubtitle(subtitle)
        .setAllowedAuthenticators(BiometricManager.Authenticators.DEVICE_CREDENTIAL)
        .build()
    val callback =
      object : BiometricPrompt.AuthenticationCallback() {
        override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
          credentialSignal = null
          Log.i(LOG_TAG, "device credential confirmed")
          promise.resolve("confirmed")
        }

        override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
          credentialSignal = null
          Log.i(LOG_TAG, "device credential sheet ended: $errorCode")
          when (errorCode) {
            BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED,
            BiometricPrompt.BIOMETRIC_ERROR_CANCELED,
            BiometricPrompt.BIOMETRIC_ERROR_TIMEOUT -> promise.resolve("cancelled")
            BiometricPrompt.BIOMETRIC_ERROR_LOCKOUT,
            BiometricPrompt.BIOMETRIC_ERROR_LOCKOUT_PERMANENT -> promise.resolve("locked_out")
            else -> promise.reject("CREDENTIAL_FAILED", "the credential sheet failed ($errorCode)", null)
          }
        }
      }
    try {
      prompt.authenticate(signal, activity.mainExecutor, callback)
    } catch (e: Exception) {
      credentialSignal = null
      promise.reject("CREDENTIAL_FAILED", e.message ?: e.javaClass.simpleName, e)
    }
  }

  private fun pinEntry(alias: String) = "$PIN_PREFIX$alias"

  private fun context(): Context =
    appContext.reactContext ?: throw DeviceKeyException("HISTORY_KEY_UNAVAILABLE", "no Android context")

  private fun keyguard(): KeyguardManager =
    context().getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager

  // The lock events are TRIGGERS, the key read is the fact. Android's
  // own listener (`addKeyguardLockedStateListener`) needs
  // SUBSCRIBE_TO_KEYGUARD_LOCKED_STATE, a permission no ordinary app can hold
  // (SecurityException at the first subscription). So the screen's own
  // broadcasts drive it, and the history key goes with the screen, not the
  // keyguard: SCREEN_OFF is "deviceLocked" at once, sent from the receiver
  // itself. Waiting for the keyguard to say locked (the lock delay) is not
  // safe: a process backgrounded by the screen-off can be frozen by the
  // cached-app freezer before it asks, and the key then stays in memory for
  // the whole lock. SCREEN_ON is "deviceUnlocked" while no lock screen shows
  // (back within the lock delay) and "deviceLocked" again while one does;
  // USER_PRESENT is "deviceUnlocked". A screensaver (DREAMING_STARTED) is a
  // lock too, since the phone can lock under it with no SCREEN_OFF, and its
  // end (DREAMING_STOPPED) is answered as SCREEN_ON. Nothing about what was
  // sent is kept between broadcasts: every screen-off sends a lock and every
  // unlock a trigger, so a missed broadcast cannot hold a later one back.
  // While the screen is off, or a dream shows, the key is not handed over at
  // all (`requireScreenOn`, asked before and after the Keystore's answer), so
  // nothing reopens the vault before the screen is back.
  @Volatile private var lockReceiver: BroadcastReceiver? = null
  // The context the receiver is registered on, kept so it can be unregistered
  // and asked after the React context is gone.
  @Volatile private var lockContext: Context? = null
  private val lockHandler = Handler(Looper.getMainLooper())
  // A listener started with the screen already off, or the device locked: the
  // broadcast that said so came before the receiver, so the lock is sent once,
  // after the subscription that started it is in place.
  private val lockAtStart = Runnable { emitLock(true) }
  // A dream (screensaver) is showing: the screen is on and the key is not handed over.
  @Volatile private var dreaming = false

  private fun emitLock(locked: Boolean) {
    if (lockReceiver == null) return
    try {
      sendEvent(if (locked) "deviceLocked" else "deviceUnlocked", emptyMap<String, Any>())
    } catch (_: IllegalArgumentException) {
      // The module left the registry (its app context is being destroyed):
      // nobody is listening, so the event is dropped.
      stopLockListener()
    }
  }

  private fun startLockListener() {
    if (lockReceiver != null) return
    val receiver =
      object : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
          when (intent.action) {
            Intent.ACTION_SCREEN_OFF -> emitLock(true)
            // The lock screen showing, as the key's read judges it (`lockedNow`): on a wake inside
            // the lock delay GrapheneOS answers isDeviceLocked with no lock screen ever shown, and
            // a "deviceLocked" here cleared the read that holds the history back for the PIN.
            Intent.ACTION_SCREEN_ON -> {
              val keyguard = c.getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
              emitLock(keyguard.isKeyguardLocked)
            }
            // The user is in: no dream shows (a DREAMING_STOPPED missed must not hold the key back).
            Intent.ACTION_USER_PRESENT -> {
              dreaming = false
              emitLock(false)
            }
            // A screensaver (a dream, on a charger) can lock the phone with the screen on and
            // no SCREEN_OFF: it starts as a lock, and the key is not handed over during it.
            Intent.ACTION_DREAMING_STARTED -> {
              dreaming = true
              emitLock(true)
            }
            // The dream ends as the screen coming back: the keyguard's answer.
            Intent.ACTION_DREAMING_STOPPED -> {
              dreaming = false
              val keyguard = c.getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
              emitLock(keyguard.isKeyguardLocked)
            }
          }
        }
      }
    val filter =
      IntentFilter().apply {
        addAction(Intent.ACTION_SCREEN_OFF)
        addAction(Intent.ACTION_SCREEN_ON)
        addAction(Intent.ACTION_USER_PRESENT)
        addAction(Intent.ACTION_DREAMING_STARTED)
        addAction(Intent.ACTION_DREAMING_STOPPED)
      }
    val c = context()
    c.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
    lockContext = c
    lockReceiver = receiver
    if (!screenOn(c) || lockedNow()) lockHandler.post(lockAtStart)
  }

  private fun stopLockListener() {
    val receiver = lockReceiver ?: return
    lockReceiver = null
    lockHandler.removeCallbacks(lockAtStart)
    try {
      lockContext?.unregisterReceiver(receiver)
    } catch (_: IllegalArgumentException) {
      // Already unregistered.
    }
    lockContext = null
    dreaming = false
  }

  private fun screenOn(c: Context): Boolean =
    (c.getSystemService(Context.POWER_SERVICE) as PowerManager).isInteractive

  /**
   * The history key is handed over only while the screen is on: from SCREEN_OFF
   * the vault is closed ("deviceLocked"), and a read in the lock delay (the
   * keyguard not locked yet, the Keystore still usable) would open it again
   * with nothing left to close it before the phone locks. HISTORY_LOCKED, as a
   * locked device: it waits for the screen and the unlock, whose events ask
   * again. A screen blanked by the proximity sensor in a call is still on here
   * (the device stays interactive).
   */
  private fun requireScreenOn() {
    if (!screenOn(context())) throw DeviceKeyException("HISTORY_LOCKED", "the screen is off")
    if (dreaming) throw DeviceKeyException("HISTORY_LOCKED", "a screensaver is showing")
  }

  /**
   * The key under `id` opened from its wrap (the caller zeroes it), or null when none is stored.
   * A wrap whose Keystore key is gone is HISTORY_KEY_LOST (the key cannot come back).
   */
  private fun openHistoryKey(id: String): ByteArray? {
    val file = historyFile(id)
    if (!file.exists()) return null
    // How long each read takes (StrongBox is the slow holder): said whatever it answers.
    val started = SystemClock.elapsedRealtime()
    var outcome = "failed"
    try {
      return openHistoryKeyFrom(id, file).also { outcome = "opened" }
    } finally {
      Log.i(LOG_TAG, "history key read: $outcome in ${SystemClock.elapsedRealtime() - started} ms")
    }
  }

  private fun openHistoryKeyFrom(id: String, file: File): ByteArray {
    // The keyguard's state before the Keystore is asked: with the one after, it tells the moment
    // of an unlock (locked before) from a Keystore that stays locked on an unlocked device.
    val lockedBefore = lockedNow()
    val held: SecretKey? =
      try {
        keyStore().getKey(historyEntry(id), null) as SecretKey?
      } catch (e: Exception) {
        throw historyFailure(e, "HISTORY_KEY_UNAVAILABLE", lockedBefore)
      }
    val wrapping =
      held ?: throw DeviceKeyException("HISTORY_KEY_LOST", "the wrapped history key is here and its Keystore key is not")
    val sealed =
      try {
        file.readBytes()
      } catch (e: Exception) {
        throw DeviceKeyException("HISTORY_KEY_UNAVAILABLE", e.message ?: e.javaClass.simpleName, e)
      }
    if (sealed.size <= GCM_IV_BYTES) throw DeviceKeyException("HISTORY_KEY_UNAVAILABLE", "the wrapped history key is truncated")
    val opened =
      try {
        val cipher = Cipher.getInstance(HISTORY_CIPHER)
        cipher.init(Cipher.DECRYPT_MODE, wrapping, GCMParameterSpec(128, sealed.copyOfRange(0, GCM_IV_BYTES)))
        cipher.doFinal(sealed, GCM_IV_BYTES, sealed.size - GCM_IV_BYTES)
      } catch (e: Exception) {
        throw historyFailure(e, "HISTORY_KEY_UNAVAILABLE", lockedBefore)
      }
    if (opened.size != 32) {
      opened.fill(0)
      throw DeviceKeyException("HISTORY_KEY_UNAVAILABLE", "the history key opened to ${opened.size} bytes")
    }
    return opened
  }

  /**
   * The device's own answer: an operation begun with the probe key, which is usable only while
   * the device is unlocked. True when it begins; HISTORY_LOCKED / HISTORY_UNLOCK_PENDING when
   * the Keystore refuses for the unlock state. Any other failure is the probe key's own (the
   * keyguard says unlocked then, or `historyFailure` would have said locked): it is deleted,
   * made again and asked once more; null only when that fails too. The cause is logged, naming
   * the probe key, so a give-up says why. The key seals nothing: it exists only to be asked.
   */
  private fun deviceUnlockedForKeystore(): Boolean? {
    val first = probeWithUnlockKey() ?: return true
    if (isUnlockRefusal(first)) throw first
    Log.w(LOG_TAG, "unlock probe key $UNLOCK_PROBE_ALIAS failed (${first.message}): replacing it", first.cause)
    try {
      keyStore().deleteEntry(UNLOCK_PROBE_ALIAS)
    } catch (e: Exception) {
      Log.w(LOG_TAG, "unlock probe key $UNLOCK_PROBE_ALIAS could not be deleted", e)
    }
    val again = probeWithUnlockKey() ?: return true
    if (isUnlockRefusal(again)) throw again
    Log.e(LOG_TAG, "unlock probe key $UNLOCK_PROBE_ALIAS failed again after it was made anew (${again.message})", again.cause)
    return null
  }

  /** One operation begun and finished with the probe key: null when it went through. */
  private fun probeWithUnlockKey(): DeviceKeyException? {
    val lockedBefore = lockedNow()
    return try {
      val cipher = Cipher.getInstance(HISTORY_CIPHER)
      cipher.init(Cipher.ENCRYPT_MODE, unlockProbeKey())
      // Finished, so the Keystore holds no operation open for it.
      cipher.doFinal()
      null
    } catch (e: Exception) {
      historyFailure(e, "HISTORY_KEY_UNAVAILABLE", lockedBefore)
    }
  }

  private fun isUnlockRefusal(e: DeviceKeyException): Boolean =
    e.code == "HISTORY_LOCKED" || e.code == "HISTORY_UNLOCK_PENDING" || e.code == "HISTORY_KEYSTORE_LOCKED"

  /**
   * Whether the lock screen is showing now (`isKeyguardLocked`); false when it cannot be asked.
   * Not `isDeviceLocked`: on a wake inside the lock delay (GrapheneOS, Android 17, 12/12) the
   * device answers "locked" with no lock screen ever shown and the app in front, and only the
   * phone's credential opens the Keystore again; a showing lock screen is the one the person
   * passes, whose unlock asks again.
   */
  private fun lockedNow(): Boolean =
    try {
      keyguard().isKeyguardLocked
    } catch (_: Exception) {
      false
    }

  /** The probe key, made once (in hardware where the phone has it) and kept. */
  private fun unlockProbeKey(): SecretKey {
    (keyStore().getKey(UNLOCK_PROBE_ALIAS, null) as SecretKey?)?.let { return it }
    val spec =
      KeyGenParameterSpec.Builder(UNLOCK_PROBE_ALIAS, KeyProperties.PURPOSE_ENCRYPT)
        .setKeySize(256)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setRandomizedEncryptionRequired(true)
        .setUnlockedDeviceRequired(true)
        .build()
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
    generator.init(spec)
    return generator.generateKey()
  }

  private fun requireHistoryId(id: String) {
    if (!HISTORY_ID.matches(id)) {
      throw DeviceKeyException("HISTORY_KEY_INVALID", "the history key id is not [A-Za-z0-9_-]{1,64}")
    }
  }

  private fun historyEntry(id: String) = "$HISTORY_PREFIX$id"

  private fun historyFile(id: String) = File(File(context().noBackupFilesDir, "history"), "$id.bin")

  /**
   * A Keystore failure while the device is locked is HISTORY_LOCKED (the key is
   * there and waits for the unlock). One the Keystore answers "not authenticated"
   * while the keyguard already says unlocked is HISTORY_UNLOCK_PENDING: the
   * keyguard lets go before the Keystore counts the device unlocked (a resume or
   * an unlock event can land in between), and the wrapping key has no
   * user-authentication requirement of its own, so that refusal can only be its
   * unlocked-device requirement. It waits as a lock does and is asked again
   * shortly. Any other failure is `otherwise`, with its cause.
   *
   * `lockedBefore`, whether the lock screen showed before the Keystore was asked, tells the two
   * refusals for the unlock state apart: showing before and gone after is the moment of an unlock
   * (HISTORY_UNLOCK_PENDING, asked again); no lock screen before AND after is a Keystore that stays
   * locked with the app in front (HISTORY_KEYSTORE_LOCKED; the JS side holds it back only when the
   * next ask says it again, so the moment of an unlock that lands between is not mistaken for it): a wake inside the
   * lock delay passed the keyguard with no credential, and only the phone's credential
   * (`confirmDeviceCredential`) or a real lock and unlock opens it again. No count, no time.
   */
  private fun historyFailure(e: Exception, otherwise: String, lockedBefore: Boolean = true): DeviceKeyException {
    if (e is DeviceKeyException) return e
    // The lock screen showing (see `lockedNow`), never the device's "locked" word alone.
    val locked = lockedNow()
    // The Keystore's own answer, whatever it is classified as below: the exception classes down
    // the cause chain and, from API 33, the Keystore's numeric error code.
    val deviceLocked =
      try {
        keyguard().isDeviceLocked
      } catch (_: Exception) {
        false
      }
    Log.w(
      LOG_TAG,
      "history key refused (lock screen: $locked, before: $lockedBefore, device locked: $deviceLocked): " +
        keystoreRefusal(e),
    )
    return when {
      locked -> DeviceKeyException("HISTORY_LOCKED", "the device is locked", e)
      refusedForUnlock(e) && lockedBefore ->
        DeviceKeyException("HISTORY_UNLOCK_PENDING", "the Keystore does not count the device unlocked yet", e)
      refusedForUnlock(e) ->
        DeviceKeyException(
          "HISTORY_KEYSTORE_LOCKED",
          "the Keystore stays locked on a device the keyguard calls unlocked",
          e,
        )
      else -> DeviceKeyException(otherwise, e.message ?: e.javaClass.simpleName, e)
    }
  }

  /** The cause chain's classes, each with the Keystore's numeric error code where it gives one. */
  private fun keystoreRefusal(e: Throwable): String {
    val parts = mutableListOf<String>()
    var cause: Throwable? = e
    var depth = 0
    while (cause != null && depth < 8) {
      var part = cause.javaClass.name
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
        cause is android.security.KeyStoreException
      ) {
        part += "(numericErrorCode=${cause.numericErrorCode}, transient=${cause.isTransientFailure}, " +
          "requiresUserAuthentication=${cause.requiresUserAuthentication()})"
      }
      parts.add(part)
      cause = cause.cause
      depth += 1
    }
    return parts.joinToString(" <- ")
  }

  /** Whether the Keystore refused for the device's unlock state, anywhere in the cause chain. */
  private fun refusedForUnlock(e: Throwable): Boolean {
    var cause: Throwable? = e
    var depth = 0
    while (cause != null && depth < 8) {
      if (cause is UserNotAuthenticatedException) return true
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
        cause is android.security.KeyStoreException &&
        cause.requiresUserAuthentication()
      ) {
        return true
      }
      cause = cause.cause
      depth += 1
    }
    return false
  }

  /** A new wrapping key (any stale one under the id replaced): StrongBox, else the TEE; never software. */
  private fun createHistoryWrappingKey(id: String): SecretKey {
    val name = historyEntry(id)
    val key =
      try {
        keyStore().deleteEntry(name)
        try {
          generateHistoryKey(name, strongBox = true)
        } catch (e: Exception) {
          // No StrongBox (StrongBoxUnavailableException, or a ProviderException on
          // some OEMs): the TEE holds it, still in hardware. Checked below.
          keyStore().deleteEntry(name)
          generateHistoryKey(name, strongBox = false)
        }
      } catch (e: Exception) {
        throw DeviceKeyException("HISTORY_KEY_UNAVAILABLE", e.message ?: e.javaClass.simpleName, e)
      }
    val level =
      try {
        secretLevel(key)
      } catch (e: Exception) {
        throw DeviceKeyException("HISTORY_KEY_UNAVAILABLE", e.message ?: e.javaClass.simpleName, e)
      }
    if (hardwareHolder(level) == null) {
      keyStore().deleteEntry(name)
      throw DeviceKeyException("HISTORY_KEY_UNAVAILABLE", notHardware(level))
    }
    return key
  }

  private fun generateHistoryKey(name: String, strongBox: Boolean): SecretKey {
    val spec =
      KeyGenParameterSpec.Builder(name, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setKeySize(256)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setRandomizedEncryptionRequired(true)
        .setUnlockedDeviceRequired(true)
        .setIsStrongBoxBacked(strongBox)
        .build()
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
    generator.init(spec)
    return generator.generateKey()
  }

  private fun generatePinKey(name: String, strongBox: Boolean): SecretKey {
    val spec =
      KeyGenParameterSpec.Builder(name, KeyProperties.PURPOSE_SIGN)
        .setKeySize(256)
        .setIsStrongBoxBacked(strongBox)
        .build()
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_HMAC_SHA256, KEYSTORE)
    generator.init(spec)
    return generator.generateKey()
  }

  /** The Keystore's security level of a secret key (KeyProperties.SECURITY_LEVEL_*). */
  private fun secretLevel(key: SecretKey): Int {
    val info = SecretKeyFactory.getInstance(key.algorithm, KEYSTORE).getKeySpec(key, KeyInfo::class.java) as KeyInfo
    return info.securityLevel
  }

  private fun entry(alias: String) = "$PREFIX$alias"

  private fun keyStore(): KeyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }

  private fun existing(alias: String): PrivateKey? =
    try {
      keyStore().getKey(entry(alias), null) as PrivateKey?
    } catch (e: Exception) {
      throw DeviceKeyException("DEVICE_KEY_READ_FAILED", e.message ?: e.javaClass.simpleName, e)
    }

  private fun create(alias: String): PrivateKey {
    val key =
      try {
        try {
          generate(alias, strongBox = true)
        } catch (e: Exception) {
          // No StrongBox on this phone — StrongBoxUnavailableException, or a
          // ProviderException on some OEMs: the TEE holds it, still in hardware.
          // Where it ends up is checked below either way.
          keyStore().deleteEntry(entry(alias))
          generate(alias, strongBox = false)
        }
      } catch (e: Exception) {
        throw DeviceKeyException("DEVICE_KEY_UNAVAILABLE", e.message ?: e.javaClass.simpleName, e)
      }
    val level =
      try {
        keyLevel(key)
      } catch (e: Exception) {
        throw DeviceKeyException("DEVICE_KEY_READ_FAILED", e.message ?: e.javaClass.simpleName, e)
      }
    if (hardwareHolder(level) == null) {
      try {
        keyStore().deleteEntry(entry(alias))
      } catch (e: Exception) {
        throw DeviceKeyException("DEVICE_KEY_DELETE_FAILED", e.message ?: e.javaClass.simpleName, e)
      }
      throw DeviceKeyException("DEVICE_KEY_UNAVAILABLE", notHardware(level))
    }
    return key
  }

  private fun generate(alias: String, strongBox: Boolean): PrivateKey {
    val spec =
      KeyGenParameterSpec.Builder(entry(alias), KeyProperties.PURPOSE_SIGN)
        .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
        .setDigests(KeyProperties.DIGEST_SHA256)
        .setIsStrongBoxBacked(strongBox)
        .build()
    val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE)
    generator.initialize(spec)
    return generator.generateKeyPair().private
  }

  private fun generateAttested(name: String, challenge: ByteArray, strongBox: Boolean) {
    val spec =
      KeyGenParameterSpec.Builder(name, KeyProperties.PURPOSE_SIGN)
        .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
        .setDigests(KeyProperties.DIGEST_SHA256)
        .setAttestationChallenge(challenge)
        .setIsStrongBoxBacked(strongBox)
        .build()
    val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE)
    generator.initialize(spec)
    generator.generateKeyPair()
  }

  /** The Keystore's security level of a private key (KeyProperties.SECURITY_LEVEL_*). */
  private fun keyLevel(key: PrivateKey): Int =
    KeyFactory.getInstance(key.algorithm, KEYSTORE).getKeySpec(key, KeyInfo::class.java).securityLevel

  /**
   * Where a key at `level` is held in hardware: "strongbox", "tee", or
   * "unknown_secure" — secure hardware that does not say which kind (refusing
   * it would refuse a phone, such as the Solana Seeker, whose key never
   * leaves its chip). Null for a key in software, and for a
   * level the Keystore does not know (SECURITY_LEVEL_UNKNOWN): neither is
   * hardware we can name. The one rule, for the device key and the PIN keys.
   */
  private fun hardwareHolder(level: Int): String? =
    when (level) {
      KeyProperties.SECURITY_LEVEL_STRONGBOX -> "strongbox"
      KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT -> "tee"
      KeyProperties.SECURITY_LEVEL_UNKNOWN_SECURE -> "unknown_secure"
      else -> null
    }

  /** The refusal of a key not in hardware, naming the level the Keystore reported. */
  private fun notHardware(level: Int): String {
    val name =
      when (level) {
        KeyProperties.SECURITY_LEVEL_SOFTWARE -> "software"
        KeyProperties.SECURITY_LEVEL_UNKNOWN -> "unknown"
        else -> "level $level"
      }
    return "the Keystore holds this key at security level $name, not in secure hardware"
  }

  /** The public point as JWK `x` / `y` (base64url, 32 bytes each), and where the key is held. */
  private fun describe(alias: String, key: PrivateKey): Map<String, String> {
    val (pub, level) =
      try {
        Pair(keyStore().getCertificate(entry(alias))?.publicKey as? ECPublicKey, keyLevel(key))
      } catch (e: Exception) {
        throw DeviceKeyException("DEVICE_KEY_READ_FAILED", e.message ?: e.javaClass.simpleName, e)
      }
    if (pub == null) throw DeviceKeyException("DEVICE_KEY_READ_FAILED", "no public key")
    val held = hardwareHolder(level) ?: throw DeviceKeyException("DEVICE_KEY_UNAVAILABLE", notHardware(level))
    return mapOf(
      "x" to base64url(fixed32(pub.w.affineX)),
      "y" to base64url(fixed32(pub.w.affineY)),
      "holder" to held,
    )
  }

  /** A coordinate as exactly 32 big-endian bytes (BigInteger drops leading zeros and may add a sign byte). */
  private fun fixed32(n: BigInteger): ByteArray {
    val raw = n.toByteArray()
    return when {
      raw.size == 32 -> raw
      raw.size == 33 && raw[0] == 0.toByte() -> raw.copyOfRange(1, 33)
      raw.size < 32 -> ByteArray(32 - raw.size) + raw
      else -> throw DeviceKeyException("DEVICE_KEY_READ_FAILED", "a coordinate is ${raw.size} bytes")
    }
  }

  private fun base64url(bytes: ByteArray): String =
    Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)

  private companion object {
    const val KEYSTORE = "AndroidKeyStore"
    const val PREFIX = "io.anchat.devicekey."
    const val ATTEST_PREFIX = "io.anchat.attest."
    const val PIN_PREFIX = "io.anchat.pinkey."
    const val HISTORY_PREFIX = "io.anchat.history."
    // Its own name, under no prefix a sweep or a listing reads.
    const val UNLOCK_PROBE_ALIAS = "io.anchat.unlockprobe.v1"
    const val LOG_TAG = "AnchatDeviceKey"
    const val HISTORY_CIPHER = "AES/GCM/NoPadding"
    const val GCM_IV_BYTES = 12
    val HISTORY_ID = Regex("^[A-Za-z0-9_-]{1,64}$")
  }
}

/** A refusal with a code the TS side branches on. */
class DeviceKeyException(code: String, message: String, cause: Throwable? = null) :
  CodedException(code, message, cause)
