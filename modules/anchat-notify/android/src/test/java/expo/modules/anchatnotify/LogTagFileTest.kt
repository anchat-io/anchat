package expo.modules.anchatnotify

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.nio.file.Files

/** The log tag's key file as it is replaced: on the disk before the rename, never half-written. */
class LogTagFileTest {
  private val dir: File = Files.createTempDirectory("log-tag").toFile()
  private val target = File(dir, "log-tag.bin")
  private val temp = File(dir, "log-tag.bin.tmp")

  @Test
  fun `the new bytes are forced to the disk before they replace the old file`() {
    target.writeBytes(byteArrayOf(1))
    var atSync: ByteArray? = null
    replaceKeyFile(target, temp, byteArrayOf(2, 2), sync = { out ->
      out.flush()
      atSync = target.readBytes()
    })
    // MUTATION: no sync — the rename runs over bytes the disk may not hold.
    assertArrayEquals(byteArrayOf(1), atSync)
    assertArrayEquals(byteArrayOf(2, 2), target.readBytes())
    assertFalse(temp.exists())
  }

  @Test
  fun `a sync that fails throws, and the old file and no temp are left`() {
    target.writeBytes(byteArrayOf(1))
    val thrown = runCatching {
      replaceKeyFile(target, temp, byteArrayOf(2), sync = { throw IOException("eio") })
    }.exceptionOrNull()
    assertTrue(thrown is IOException)
    assertArrayEquals(byteArrayOf(1), target.readBytes())
    assertFalse(temp.exists())
  }

  @Test
  fun `the real sync runs on a real file`() {
    replaceKeyFile(target, temp, byteArrayOf(3))
    assertArrayEquals(byteArrayOf(3), target.readBytes())
  }
}
