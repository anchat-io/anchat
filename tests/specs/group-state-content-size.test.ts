/**
 * A private group's log controls that carry a signed link or roster links are sized as CONTENT:
 * a removal notice carries the removal's signed link (~70 B per member, up
 * to 256), a rejoin request its claim with roster links, a relayed leave its link. At the
 * control size such a notice of a large group would be refused before it left. An invitation
 * (it carries a door token of up to 586 characters) is content-sized too, and so
 * is the signed recovery re-announce (group.rejoin-ask). The
 * others carry a few fixed fields and stay control-sized.
 */
import { ControlTooLargeError } from "@/data/crypto/v2/padding";
import { openLabelledText, sealLabelled } from "@/data/crypto/v2/boundPlaintext";
import { groupEventLabel } from "@/data/crypto/v2/groupEvent";
import { openDmEventLayer } from "@/data/crypto/v2/dmEvent";

const big = (n: number) => JSON.stringify({ event_id: "a".repeat(32), state: "x".repeat(n) });

describe("a group log's link-carrying controls are content-sized", () => {
  it.each([
    "glog.notice",
    "glog.invite",
    "group.rejoin-request",
    "group.leave-request",
    // The recovery re-announce: it carries the announcing admin's signature and the
    // whole door it hands, past the control size, as an invitation does.
    "group.rejoin-ask",
  ] as const)("%s is content-sized: a large one opens to the same bytes", type => {
    const label = groupEventLabel(type);
    const payload = big(20_000);
    // MUTATION: the label left at the control size — it throws "chunk it".
    const sealed = sealLabelled(label, payload, 1);
    expect(openLabelledText(sealed, label, 1)).toBe(payload);
  });

  it.each(["glog.slot", "group.secret", "group.secret-want"] as const)(
    "%s stays at the control size: a large one is refused by name",
    type => {
      expect(() => sealLabelled(groupEventLabel(type), big(4_000), 1)).toThrow(
        ControlTooLargeError,
      );
    },
  );
});

it("the DM event layer opens a content-sized group control: one rule for sealer and opener", () => {
  const sealed = sealLabelled(groupEventLabel("glog.notice"), big(10), 1);
  // MUTATION: a second copy of the rule in the DM layer — a removed member's device reads the
  // notice at the control size and refuses it (pad-length).
  expect(() => openDmEventLayer(sealed)).not.toThrow();
});
