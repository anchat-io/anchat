package expo.modules.anchatnotify

import java.security.GeneralSecurityException
import java.security.MessageDigest
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * The ring seal `r` of an incoming call's push, opened on Android.
 *
 * WHY IT IS HERE. The ring push is opened in the wake dispatch, where no JS runs and the Rust core is
 * not loaded, to post the full-screen call with the caller's name at once. So the seal is built from
 * `javax.crypto` alone: ChaCha20-Poly1305 (RFC 8439; Conscrypt's `ChaCha20/Poly1305/NoPadding`,
 * API 28+, minSdk 34).
 *
 *   plain (768 B) = canonicalBytes(["anchat-ring-v1", phase, caller_user_id, caller_device_id, call_id,
 *                                   media, started_at_ms, ring_deposit_id, call_kind, ring_id,
 *                                   party_user_ids]) ‖ zero bytes to exactly 768
 *   r             = 0x01 ‖ nonce(12) ‖ ChaCha20-Poly1305(K_ring, nonce,
 *                                   aad = "anchat-ring-v1" ‖ hex-decoded mailbox_id (16), plain)  (797 B)
 *
 * The TypeScript twin is `src/data/crypto/v2/ringSeal.ts`; `tests/vectors/ring-seal.json` holds all of
 * them, and [RingSealSelfTest] runs case 0 at module start in a debug build. The app's JS seals and
 * opens through [aeadSeal] / [aeadOpen] (`anchat-notify`'s `ringAeadSeal` / `ringAeadOpen`), so one AEAD
 * implementation serves the phone.
 */
object RingSeal {
  const val LABEL = "anchat-ring-v1"
  const val VERSION: Byte = 1
  const val PLAIN_BYTES = 768
  const val NONCE_BYTES = 12
  const val TAG_BYTES = 16
  const val SEALED_BYTES = 1 + NONCE_BYTES + PLAIN_BYTES + TAG_BYTES
  private const val FIELD_COUNT = 11
  private const val TRANSFORMATION = "ChaCha20/Poly1305/NoPadding"
  private const val KEY_ALGORITHM = "ChaCha20"
  private const val LOCKED_UUID_LABEL = "anchat-callkit-ring-locked-v1"
  private const val MAX_SAFE_INTEGER = 9_007_199_254_740_991L

  /** One key the account opens rings with (the notification directory's `ringKeys`). */
  data class Key(val peerUserId: String, val key: ByteArray, val generation: Int)

  /** What an opened ring says. */
  data class Opened(
    val phase: String,
    val callerUserId: String,
    val callerDeviceId: String,
    val callId: String,
    val media: String,
    val startedAtMs: Long,
    val ringDepositId: String,
    val callKind: String,
    val ringId: String,
    val partyUserIds: List<String>,
  ) {
    val hasVideo: Boolean get() = media == "VIDEO"
  }

  /** Why a ring did not open. The message never carries an id. */
  sealed class Failure(message: String) : Exception(message) {
    /** Not a version 1 ring of 797 bytes, or a mailbox id that is not 32 lowercase hex. */
    class BadEnvelope(why: String) : Failure("ring-bad-envelope: $why")
    /** No key of the account opens it (`ring.unopened`). */
    class NoKeyOpens : Failure("ring.unopened: no key of the account opens it")
    /** A key opened it and what it holds is not a ring. */
    class PlainMalformed(why: String) : Failure("ring-plain-malformed: $why")
    /** A key opened it and it names a caller the key was not made for. */
    class CallerMismatch : Failure("ring-caller-mismatch")
  }

  // --- The AEAD ---------------------------------------------------------------------------------

  /** ChaCha20-Poly1305: ciphertext ‖ 16-byte tag. A fresh Cipher each call (Conscrypt refuses a reused nonce). */
  fun aeadSeal(key: ByteArray, nonce: ByteArray, aad: ByteArray, plain: ByteArray): ByteArray {
    require(key.size == 32) { "the key must be 32 bytes" }
    require(nonce.size == NONCE_BYTES) { "the nonce must be 12 bytes" }
    val cipher = Cipher.getInstance(TRANSFORMATION)
    cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, KEY_ALGORITHM), IvParameterSpec(nonce))
    cipher.updateAAD(aad)
    return cipher.doFinal(plain)
  }

  /** The plaintext, or null when the tag does not verify. Any other failure of the provider is thrown. */
  fun aeadOpen(key: ByteArray, nonce: ByteArray, aad: ByteArray, sealed: ByteArray): ByteArray? {
    if (key.size != 32 || nonce.size != NONCE_BYTES || sealed.size < TAG_BYTES) return null
    val cipher = Cipher.getInstance(TRANSFORMATION)
    cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, KEY_ALGORITHM), IvParameterSpec(nonce))
    cipher.updateAAD(aad)
    return try {
      cipher.doFinal(sealed)
    } catch (_: AEADBadTagException) {
      null
    }
  }

  // --- Opening ----------------------------------------------------------------------------------

  /** `"anchat-ring-v1" ‖ the 16 bytes of the mailbox id`. */
  fun aad(mailboxId: String): ByteArray {
    val bytes = hexBytes(mailboxId)
    if (mailboxId.length != 32 || bytes == null) {
      throw Failure.BadEnvelope("the mailbox id is not 32 lowercase hex")
    }
    return LABEL.toByteArray(Charsets.UTF_8) + bytes
  }

  /** Opens [r] with every key of the account; the opened caller must be the key's peer. */
  fun open(r: ByteArray, mailboxId: String, keys: List<Key>): Opened {
    if (r.size != SEALED_BYTES || r[0] != VERSION) {
      throw Failure.BadEnvelope("not a version 1 ring of 797 bytes")
    }
    val boundTo = aad(mailboxId)
    val nonce = r.copyOfRange(1, 1 + NONCE_BYTES)
    val sealed = r.copyOfRange(1 + NONCE_BYTES, r.size)
    for (entry in keys) {
      val plain = try {
        aeadOpen(entry.key, nonce, boundTo, sealed)
      } catch (e: GeneralSecurityException) {
        // The provider itself failed (not a bad tag): that is not "no key", it is said.
        throw Failure.BadEnvelope("the AEAD failed: ${e.javaClass.simpleName}")
      } ?: continue
      val opened = parse(plain)
      if (opened.callerUserId != entry.peerUserId) throw Failure.CallerMismatch()
      return opened
    }
    throw Failure.NoKeyOpens()
  }

  /** Eleven length-framed fields, then zeros; every field checked as `ringSeal.ts` checks it. */
  internal fun parse(p: ByteArray): Opened {
    if (p.size != PLAIN_BYTES) throw Failure.PlainMalformed("not 768 bytes")
    val fields = ArrayList<String>(FIELD_COUNT)
    var o = 0
    val decoder = Charsets.UTF_8.newDecoder()
    repeat(FIELD_COUNT) {
      if (o + 4 > p.size) throw Failure.PlainMalformed("truncated frame header")
      val len = ((p[o].toInt() and 0xff) shl 24) or ((p[o + 1].toInt() and 0xff) shl 16) or
        ((p[o + 2].toInt() and 0xff) shl 8) or (p[o + 3].toInt() and 0xff)
      o += 4
      if (len < 0 || len > p.size - o) throw Failure.PlainMalformed("a frame runs past the end")
      val text = try {
        decoder.decode(java.nio.ByteBuffer.wrap(p, o, len)).toString()
      } catch (_: java.nio.charset.CharacterCodingException) {
        throw Failure.PlainMalformed("a field is not UTF-8")
      }
      fields.add(text)
      o += len
    }
    for (i in o until p.size) if (p[i] != 0.toByte()) throw Failure.PlainMalformed("the padding is not zero")
    val (label, phase, caller, device, callId) = fields
    val media = fields[5]
    val startedAt = fields[6]
    val depositId = fields[7]
    val kind = fields[8]
    val ringId = fields[9]
    val parties = fields[10]
    fun id(s: String) = s.isNotEmpty() && !s.contains(',')
    val partyIds = if (parties.isEmpty()) emptyList() else parties.split(",")
    if (label != LABEL) throw Failure.PlainMalformed("label")
    if (phase != "start" && phase != "end") throw Failure.PlainMalformed("phase")
    if (!id(caller) || !id(device) || !id(callId)) throw Failure.PlainMalformed("an id")
    if (media != "AUDIO" && media != "VIDEO") throw Failure.PlainMalformed("media")
    val started = if (isDecimal(startedAt)) startedAt.toLongOrNull() else null
    if (started == null || started > MAX_SAFE_INTEGER) throw Failure.PlainMalformed("started_at_ms")
    if (depositId.length != 32 || hexBytes(depositId) == null) throw Failure.PlainMalformed("ring_deposit_id")
    when (kind) {
      "p2p" -> {
        // The call id names the call to the system: a canonical lower-case
        // UUID, never the nil one, as on the iPhone. Anything else is not rung.
        if (!isP2pCallId(callId)) throw Failure.PlainMalformed("p2p call_id")
        if (ringId.isNotEmpty() || partyIds.isNotEmpty()) throw Failure.PlainMalformed("p2p ring_id")
      }
      "mesh" -> if (ringId.isEmpty() || !partyIds.all { id(it) }) throw Failure.PlainMalformed("mesh ring_id")
      else -> throw Failure.PlainMalformed("call_kind")
    }
    return Opened(phase, caller, device, callId, media, started, depositId, kind, ringId, partyIds)
  }

  /** A 1:1 call's id: 8-4-4-4-12 lower-case hex, not the nil UUID (ringSeal.ts `isP2pCallId`). */
  fun isP2pCallId(s: String): Boolean =
    P2P_CALL_ID.matches(s) && s != "00000000-0000-0000-0000-000000000000"

  private val P2P_CALL_ID = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

  // --- Names ------------------------------------------------------------------------------------

  /**
   * The id a ring that could not be opened (the phone not unlocked since boot) is shown under: the
   * first 16 bytes of SHA-256("anchat-callkit-ring-locked-v1" ‖ r), version 8 and the RFC 9562
   * variant, lower case. The iPhone's CallKit UUID of the same ring (`lockedRingCallUuid`, ringSeal.ts).
   */
  fun lockedCallId(r: ByteArray): String {
    val d = MessageDigest.getInstance("SHA-256")
    d.update(LOCKED_UUID_LABEL.toByteArray(Charsets.UTF_8))
    val b = d.digest(r).copyOf(16)
    b[6] = ((b[6].toInt() and 0x0f) or 0x80).toByte()
    b[8] = ((b[8].toInt() and 0x3f) or 0x80).toByte()
    val h = b.joinToString("") { "%02x".format(it.toInt() and 0xff) }
    return "${h.substring(0, 8)}-${h.substring(8, 12)}-${h.substring(12, 16)}-${h.substring(16, 20)}-${h.substring(20)}"
  }

  /** `r_hash`: lowercase hex SHA-256 of `r`. */
  fun hash(r: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(r).joinToString("") { "%02x".format(it.toInt() and 0xff) }

  // --- Helpers ----------------------------------------------------------------------------------

  private fun isDecimal(s: String): Boolean =
    s.isNotEmpty() && s.all { it in '0'..'9' } && (s == "0" || !s.startsWith("0"))

  /** The bytes of lowercase hex, or null. */
  internal fun hexBytes(s: String): ByteArray? {
    if (s.length % 2 != 0) return null
    val out = ByteArray(s.length / 2)
    for (i in out.indices) {
      val hi = nibble(s[i * 2]) ?: return null
      val lo = nibble(s[i * 2 + 1]) ?: return null
      out[i] = ((hi shl 4) or lo).toByte()
    }
    return out
  }

  private fun nibble(c: Char): Int? = when (c) {
    in '0'..'9' -> c - '0'
    in 'a'..'f' -> c - 'a' + 10
    else -> null
  }
}
