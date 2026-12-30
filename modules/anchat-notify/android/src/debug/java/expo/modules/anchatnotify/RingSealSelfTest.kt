package expo.modules.anchatnotify

import android.util.Base64

/**
 * The ring seal's self-test: case 0 of `tests/vectors/ring-seal.json`,
 * embedded below by `scripts/ring-vectors-native.mjs` (`ring-seal-native-source.test.ts` holds it equal
 * to the JSON), run at module start in a debug build. It proves on the phone what Node cannot: that
 * this Android's `ChaCha20/Poly1305/NoPadding` takes the 12-byte nonce and the separate AAD as RFC 8439
 * does, and that this opener reads the TypeScript sealer's bytes. A failure is logged
 * as `ring.selftest_failed` with its step; it never names a key.
 */
object RingSealSelfTest {
  // BEGIN ring-seal-vector (scripts/ring-vectors-native.mjs, from tests/vectors/ring-seal.json case 0; never edit by hand)
  private val vector: Map<String, String> = mapOf(
    "call_id" to "53179d38-91f7-4714-8242-b02ceb97b3e6",
    "call_kind" to "p2p",
    "caller_device_id" to "dev-alice-phone",
    "caller_user_id" to "alice-7f3a",
    "key_b64" to "3zfFQ8sfIwHyJVhHXQndNl2zVn3kjsV4y5WVGFDYLY0=",
    "key_generation" to "1",
    "key_peer" to "alice-7f3a",
    "locked_uuid" to "d0a7920c-3145-8f19-98ac-fbb465bf077a",
    "mailbox_id" to "9f1c2b8e6a3d4e1f9b2a1c0d3e5f7a90",
    "media" to "VIDEO",
    "party_user_ids" to "",
    "phase" to "start",
    "r_b64" to "AQABAgMEBQYHCAkKCxb+6O+eAQogq4hMYQhwMo/XeKdnz3Rigf0jk0wFvbLWxuHALrRrWCQeZj3yV2xH7n+h7EvVVTP+46qeV0VZIb49DMfSY4uXcoGKGbU42ZcquGJlaHpVyMVUvB6RoBvWV4A4qJvPQeNFz95zaTnFhNk52uLvPcvuAqQqnf1Zh/oXPPR/SEokPQasJconNPSfE8cvDPEcrdyqrVNHsFGhR6M2ceUtzyHQ0Og0yp7x06VsMqIIOnVkPXlPaacaOnJ50hpAKIRHwCm/OX84lUQkZwHacTOkNjJ56ffNMr3L11NQU6w861NvMXWacPFIOZIfCDFiPMAU4fwR/pnEWkJ4OcWTS3A14WQqht69cWcGcEWOr0lMCeBinyC3KHO4O4Rd7Q3vM03V2ZQQHSwFWWBHjTgVqNo4QzQF09Z2yJxLSqCsj06zvQL2hQIloAZVWs0GT/xG28tv2sVrJxZIfcMN1OmEP2HgPvlsjd5iSiqYbls/Nhu2Rj99STeApIMUtp+yLBYJfKuRHoRZS+FE0DyE+85xAjsMF2PxZto7DUeGxKBq66zmYKXk+zU6gPVL8/ZOGLqIeKbAcQiZ2JdhA7DQg5zd7w3VxVVFRIePM2RWfOfFCzEIccmrh/NRfcZstCeQDPy02beqP4nbGScFiaAAXTriK8WQpb36xHQAFVdtsnw+VmofkYgrO72IjdbyNdcKzIcpwXzo9oOWaBIyDG0VcknX5ZqcHuC/3/I0axzAoEvLpiS5fs4MklAxQgQgan/jPxKk9fmBgyn7ZXck+iUXvByhEGTlho08Nc4+BI8R1NGfEstWe1AT7DVs5Qmte+jKG8hX0PP9O1BKPl9oAhcrB7fvs4m7ebYCQyLr71Q/ag9C3ZGArET1L7r8OSR2QPrPyh3/x5gBuvsQJKj2WrKSO4N7n7W7XlMmH1I+1pSiHJyVOiQge+25zYU1xxx2BjbkSbUqa1+V3E/sU8xe2RMpSkitN9QtI7/yswnjdWx07IKf1cz7yCIGmqhNT2b8aPUX6CvVJ10fCD+0cz6w/wJV3pE=",
    "r_hash" to "92800430707e0c274c90076d3e75040a1d765a791ed3e48d4f4f6b1d803e7034",
    "ring_deposit_id" to "0123456789abcdef0123456789abcdef",
    "ring_id" to "",
    "started_at_ms" to "1763390000123",
  )
  // END ring-seal-vector

  sealed class Outcome {
    object Passed : Outcome()
    data class Failed(val step: String) : Outcome()
  }

  /** Runs every check; the first that fails names its step. */
  fun run(): Outcome {
    fun v(k: String) = vector[k] ?: ""
    val key: ByteArray
    val r: ByteArray
    try {
      key = Base64.decode(v("key_b64"), Base64.NO_WRAP)
      r = Base64.decode(v("r_b64"), Base64.NO_WRAP)
    } catch (_: IllegalArgumentException) {
      return Outcome.Failed("decode")
    }
    if (key.size != 32 || r.size != RingSeal.SEALED_BYTES) return Outcome.Failed("decode")
    // A key that is not the ring's comes first: the opener must try the next one.
    val keys = listOf(
      RingSeal.Key("not-the-caller", ByteArray(32) { 7 }, 0),
      RingSeal.Key(v("key_peer"), key, v("key_generation").toIntOrNull() ?: -1),
    )
    val opened = try {
      RingSeal.open(r, v("mailbox_id"), keys)
    } catch (e: Exception) {
      return Outcome.Failed("open: ${e.message}")
    }
    val parties = v("party_user_ids")
    val expected = RingSeal.Opened(
      v("phase"), v("caller_user_id"), v("caller_device_id"), v("call_id"), v("media"),
      v("started_at_ms").toLongOrNull() ?: -1L, v("ring_deposit_id"), v("call_kind"), v("ring_id"),
      if (parties.isEmpty()) emptyList() else parties.split(","),
    )
    if (opened != expected) return Outcome.Failed("fields")

    // The other direction: javax.crypto seals the opened plaintext to the very bytes of the vector.
    return try {
      val aad = RingSeal.aad(v("mailbox_id"))
      val nonce = r.copyOfRange(1, 1 + RingSeal.NONCE_BYTES)
      val sealed = r.copyOfRange(1 + RingSeal.NONCE_BYTES, r.size)
      val plain = RingSeal.aeadOpen(key, nonce, aad, sealed) ?: return Outcome.Failed("seal")
      if (!RingSeal.aeadSeal(key, nonce, aad, plain).contentEquals(sealed)) return Outcome.Failed("seal")
      // Another mailbox's AAD does not open it.
      if (RingSeal.aeadOpen(key, nonce, RingSeal.aad("0".repeat(32)), sealed) != null) {
        return Outcome.Failed("aad-binding")
      }
      if (RingSeal.lockedCallId(r) != v("locked_uuid")) return Outcome.Failed("locked-uuid")
      if (RingSeal.hash(r) != v("r_hash")) return Outcome.Failed("r-hash")
      Outcome.Passed
    } catch (e: Exception) {
      Outcome.Failed("seal: ${e.javaClass.simpleName}")
    }
  }
}
