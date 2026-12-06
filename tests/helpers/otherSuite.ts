/**
 * A second cipher suite OF EVERY OBJECT, for the specs that prove a suite is BOUND.
 *
 * A swap tested into a suite the build refuses by name proves the refusal and not
 * the binding. Suite 2 is real now and a SESSION suite: on a
 * credential, a roster link or a payload it is refused (`SuiteScopeError`) before
 * any signature is read. So these specs register a suite of every object for
 * their duration — 255, a byte no registered suite takes — and an object signed
 * or sealed under suite 1 can be presented under it and fail for the right
 * reason: the bytes the signature covers, or the key the seal was derived
 * through, are not the ones it was made over. The Go twin is
 * `serverless/oramahost/suitetestsupport.go`.
 *
 * Jest isolates modules per spec file, so the registry is the spec's own.
 */
import { CURRENT_SUITE, KNOWN_SUITES } from "@/data/crypto/v2/cipherSuite";

export const OTHER_SUITE = 255;

/**
 * Make OTHER_SUITE known to this build, as a suite of every object; returns the
 * call that forgets it. `controlBytes` sets the control size it fixes: a spec that
 * proves the opener takes the size from the suite a plaintext is bound to gives
 * it one that is not suite 1's.
 */
export function registerOtherSuite(controlBytes: number = CURRENT_SUITE.controlBytes): () => void {
  const list = KNOWN_SUITES as unknown as Array<typeof CURRENT_SUITE>;
  const spec = { ...CURRENT_SUITE, id: OTHER_SUITE, name: "TEST-255", controlBytes };
  list.push(spec);
  return () => {
    const at = list.indexOf(spec);
    if (at >= 0) list.splice(at, 1);
  };
}
