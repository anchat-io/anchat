/**
 * The client's private directory against `tests/vectors/directory.json`
 * (S3's, written by an implementation independent of the client and read by the
 * Go server too). The client must compute the same input, `y`, tag and record
 * key as the server stores, finalize the server's evaluations under the pinned
 * directory key, seal and open the same 2048-byte records, and refuse the stated
 * refusals by the stated names. (The lookup tokens are POPRF:
 * tests/vectors/poprf.json, intro-token.test.ts.)
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import * as core from "@/data/crypto/core";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import {
  directoryInput,
  finishDirectoryEvaluation,
  introRecordSigBytes,
  normalizeDirectoryValue,
  openIntroRecord,
  sealIntroRecord,
  verifyIntroRecord,
  type DirectoryForm,
  type PendingDirectoryEvaluation,
} from "@/data/crypto/v2/directoryLookup";

jest.mock("@deployment/directoryKeys", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const v = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../vectors/directory.json"), "utf8"),
  );
  return { "devnet/vectors": { public_key: Buffer.from(v.key.pk, "hex").toString("base64") } };
});

const V = JSON.parse(
  readFileSync(resolve(__dirname, "../vectors/directory.json"), "utf8"),
) as Record<string, any>;
const h = (s: string) => Uint8Array.from(Buffer.from(s, "hex"));
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

beforeAll(() => core.rngHealthCheck());

/** A request as `prepareDirectoryEvaluation` would have made it, with the vectors' blinds. */
function pendingOf(items: Array<{ form: DirectoryForm; normalized: string; blind: string }>) {
  const forms = items.map(it => {
    const input = directoryInput(it.form, it.normalized);
    const st = core.voprfBlindDerand(input, h(it.blind));
    return {
      form: it.form,
      normalized: it.normalized,
      input,
      blind: st.blind,
      blindedElement: st.blindedElement,
    };
  });
  const pending: PendingDirectoryEvaluation = { namespace: "devnet/vectors", forms };
  return pending;
}

describe("directory.json, read by the client", () => {
  it("states the labels this client builds with", () => {
    const c = V.constants;
    expect(c.directory_input_label).toBe("anchat-directory-v1");
    expect(c.directory_tag_label).toBe("anchat-directory-tag-v1");
    expect(c.record_label).toBe("anchat-intro-record-v2");
    expect(c.record_sig_label).toBe("anchat-intro-record-sig-v2");
    expect(c.record_bytes).toBe(2048);
  });

  it("normalises as the server does", () => {
    for (const n of V.normalization.usernames) {
      expect(normalizeDirectoryValue("username", n.typed)).toBe(n.normalized);
    }
    for (const bad of V.normalization.invalid_usernames) {
      expect(normalizeDirectoryValue("username", bad)).toBeNull();
    }
    for (const n of V.normalization.codes)
      expect(normalizeDirectoryValue("code", n.typed)).toBe(n.normalized);
    for (const bad of V.normalization.invalid_codes)
      expect(normalizeDirectoryValue("code", bad)).toBeNull();
  });

  it("finalizes each name's evaluation to the stated y, tag and record key", () => {
    // MUTATION: any drift in x, the tag transcript or the record key's HKDF info and the
    // client looks up a tag the server never stored.
    for (const n of V.names) {
      expect(hex(directoryInput(n.form, n.normalized))).toBe(n.input);
      const pending = pendingOf([n]);
      expect(hex(pending.forms[0].blindedElement)).toBe(n.blinded);
      const [s] = finishDirectoryEvaluation(pending, {
        evaluated: [toBase64(h(n.evaluated))],
        proof: toBase64(h(n.proof)),
      });
      expect(hex(s.y)).toBe(n.y);
      expect(s.tag).toBe(n.tag);
      expect(hex(s.recordKey)).toBe(n.record_key);
    }
  });

  it("finalizes both readings of one text under one proof", () => {
    const b = V.both_forms;
    const items = (b.forms as DirectoryForm[]).map((form, i) => {
      const n = V.names.find(
        (x: any) => x.form === form && x.normalized.toLowerCase() === b.normalized,
      );
      expect(n.blinded).toBe(b.blinded[i]);
      return n;
    });
    const secrets = finishDirectoryEvaluation(pendingOf(items), {
      evaluated: b.evaluated.map((e: string) => toBase64(h(e))),
      proof: toBase64(h(b.proof)),
    });
    expect(secrets.map(s => s.tag)).toEqual(items.map((n: any) => n.tag));
  });

  it("seals each record to the stated bytes, opens it to its fields, and its device signed it", () => {
    for (const r of V.records) {
      const fields = {
        suite: r.suite,
        form: r.form,
        userId: r.user_id,
        introDoorId: r.intro_door_id,
        introDoorToken: r.intro_door_token,
        doorExpiresMin: r.door_expires_min,
        publishedMin: r.published_min,
        deviceId: r.device_id,
      };
      expect(hex(introRecordSigBytes(fields))).toBe(r.signed);
      const blob = sealIntroRecord({ ...fields, sig: h(r.sig) }, h(r.record_key), h(r.nonce));
      expect(toBase64(blob)).toBe(r.blob);
      const opened = openIntroRecord(fromBase64(r.blob), h(r.record_key), r.form);
      expect(opened).toMatchObject(fields);
      expect(() =>
        verifyIntroRecord(opened, {
          userId: r.user_id,
          identityKeyOf: d => (d === r.device_id ? h(r.device_ed25519_pub) : null),
        }),
      ).not.toThrow();
    }
  });

  it("refuses each stated refusal by its name", () => {
    for (const x of V.refusals) {
      const run = () => {
        const opened = openIntroRecord(fromBase64(x.blob), h(x.record_key), "username");
        verifyIntroRecord(opened, {
          userId: opened.userId,
          identityKeyOf: () => h(x.device_ed25519_pub),
        });
      };
      expect(run).toThrow(expect.objectContaining({ code: x.expect }));
    }
  });
});
