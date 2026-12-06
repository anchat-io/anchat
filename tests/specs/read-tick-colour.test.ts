/**
 * A read message's double check is a light teal: the bubbles hand
 * the status indicator READ_TICK_ON_OWN_BUBBLE as the read colour, never the
 * text's own colour, which drew a read message exactly like any other (and the
 * theme's teal did not show on the own blue bubble).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (rel: string) => readFileSync(join(__dirname, "..", "..", "src", rel), "utf8");

it.each(["ui/MessageBubble/MessageBubble.tsx", "ui/VoiceMemoBubble/VoiceMemoBubble.tsx"])(
  "%s draws read in the light teal",
  rel => {
    const src = read(rel);
    expect(src).toContain("primaryColor={READ_TICK_ON_OWN_BUBBLE}");
    // MUTATION: the read colour handed back the text's colour (or plain white).
    expect(src).not.toMatch(/primaryColor=\{color\}|primaryColor="#FFFFFF"/);
  },
);
