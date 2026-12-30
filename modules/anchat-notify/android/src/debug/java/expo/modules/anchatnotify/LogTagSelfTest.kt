package expo.modules.anchatnotify

/**
 * The log tag's self-test, in the debug source set: case 0 of tests/vectors/log-tag.json under this
 * phone's javax.crypto ([LogTag.tag]). log-tag-native-source.test.ts holds these equal to the JSON.
 */
internal object LogTagSelfTest {
  private const val SELFTEST_KEY_HEX = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
  private const val SELFTEST_ID = "53179d38-91f7-4714-8242-b02ceb97b3e6"
  private const val SELFTEST_TAG = "#22dbaf777c"

  /** True when this phone's tag of the vector's id is the vector's, in either case. */
  fun run(): Boolean {
    val k = ByteArray(SELFTEST_KEY_HEX.length / 2) { i ->
      SELFTEST_KEY_HEX.substring(i * 2, i * 2 + 2).toInt(16).toByte()
    }
    return LogTag.tag(k, SELFTEST_ID) == SELFTEST_TAG &&
      LogTag.tag(k, SELFTEST_ID.uppercase()) == SELFTEST_TAG
  }
}
