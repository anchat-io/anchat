package expo.modules.anchatntfy

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.security.InvalidKeyException
import java.security.ProviderException
import java.security.UnrecoverableKeyException
import java.security.KeyStoreException

/**
 * A sealed record's file as [SealedFile] writes it, on the JVM: which seal failures replace the
 * record's key, and the file replaced only once the new sealed bytes are on the disk.
 */
class SealedFileTest {
  private val dir: File = Files.createTempDirectory("sealed-file").toFile()
  private val target = File(dir, "record.bin")
  private val temp = File(dir, "record.bin.tmp")

  @Test
  fun `a dead key is replaced once and the record sealed under the fresh one`() {
    for (dead in listOf(InvalidKeyException("invalidated"), UnrecoverableKeyException("gone"))) {
      val order = mutableListOf<String>()
      var seals = 0
      val sealed = sealReplacingDeadKey(
        seal = {
          seals++
          order.add("seal")
          if (seals == 1) throw dead
          byteArrayOf(7)
        },
        eraseKey = { order.add("erase") },
      )
      assertArrayEquals(byteArrayOf(7), sealed)
      assertEquals(listOf("seal", "erase", "seal"), order)
    }
  }

  @Test
  fun `any other seal failure leaves the key as it is and seals nothing`() {
    for (other in listOf<Exception>(ProviderException("busy"), KeyStoreException("busy"), IllegalStateException("x"))) {
      var erased = 0
      // MUTATION: any failure replaces the key — a Keystore failing once destroys a key that
      //   still opens the record, and the record with it.
      val sealed = sealReplacingDeadKey(seal = { throw other }, eraseKey = { erased++ })
      assertNull(sealed)
      assertEquals(0, erased)
    }
  }

  @Test
  fun `a fresh key that fails as well seals nothing`() {
    var erased = 0
    val sealed = sealReplacingDeadKey(seal = { throw InvalidKeyException("x") }, eraseKey = { erased++ })
    assertNull(sealed)
    assertEquals(1, erased)
  }

  @Test
  fun `the new bytes are on the disk before they replace the old file, which is never deleted first`() {
    target.writeBytes(byteArrayOf(1, 1))
    var atSync: ByteArray? = null
    val replaced = replaceFileSynced(target, temp, byteArrayOf(2, 2, 2), sync = { out ->
      out.flush()
      // At the sync the old file is still there as it was; the new bytes are in the temp.
      atSync = target.readBytes()
      assertArrayEquals(byteArrayOf(2, 2, 2), temp.readBytes())
    })
    assertTrue(replaced)
    assertArrayEquals(byteArrayOf(1, 1), atSync)
    assertArrayEquals(byteArrayOf(2, 2, 2), target.readBytes())
    assertFalse(temp.exists())
  }

  @Test
  fun `a sync that fails replaces nothing, the old file stays and the temp goes`() {
    target.writeBytes(byteArrayOf(1))
    // MUTATION: no sync — the rename runs over bytes the disk may not hold.
    val replaced = replaceFileSynced(target, temp, byteArrayOf(2), sync = { throw IOException("eio") })
    assertFalse(replaced)
    assertArrayEquals(byteArrayOf(1), target.readBytes())
    assertFalse(temp.exists())
  }

  @Test
  fun `the real sync runs on a real file`() {
    assertTrue(replaceFileSynced(target, temp, byteArrayOf(3)))
    assertArrayEquals(byteArrayOf(3), target.readBytes())
  }
}
