/**
 * Where libwebrtc's bandwidth estimate starts on a 1:1 call.
 *
 * Its default start is 300 kbps: the first frames of a call are encoded for
 * that rate (QVGA-sized) and the first probes are small, so a relayed call took
 * seconds to reach what its link carries. `x-google-start-bitrate` (kbps) on a
 * video codec's fmtp line is libwebrtc's own parameter for the start
 * (`kCodecParamStartBitrate`). Each side writes it into its LOCAL description,
 * offer or answer, and the other side reads it from the description it is sent.
 *
 * Every video codec's payload type gets it, and nothing else: rtx, red, ulpfec
 * and flexfec carry no media of their own. An fmtp line that already has the
 * parameter has it replaced, never duplicated; a codec with no fmtp line gets
 * one, after its rtpmap line. Pure: a string in, a string out, line endings kept.
 */

const NOT_MEDIA_CODECS: ReadonlySet<string> = new Set(["rtx", "red", "ulpfec", "flexfec-03"]);

const PARAM = "x-google-start-bitrate";

export function withVideoStartBitrate(sdp: string, kbps: number): string {
  if (!Number.isInteger(kbps) || kbps <= 0) {
    throw new Error(`x-google-start-bitrate must be a positive integer of kbps, got ${kbps}`);
  }
  const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
  const lines = sdp.split(eol);
  // A trailing line ending leaves an empty last element; it is put back as is.
  const out: string[] = [];
  let section: string[] = [];
  const flush = () => {
    out.push(...(section[0]?.startsWith("m=video ") ? videoSection(section, kbps) : section));
    section = [];
  };
  for (const line of lines) {
    if (line.startsWith("m=")) flush();
    section.push(line);
  }
  flush();
  return out.join(eol);
}

function videoSection(lines: string[], kbps: number): string[] {
  const media = new Set<string>();
  for (const line of lines) {
    const m = /^a=rtpmap:(\d+) ([^/\s]+)\//.exec(line);
    if (m && !NOT_MEDIA_CODECS.has(m[2].toLowerCase())) media.add(m[1]);
  }
  const withFmtp = new Set<string>();
  const out = lines.map(line => {
    const m = /^a=fmtp:(\d+) (.*)$/.exec(line);
    if (!m || !media.has(m[1])) return line;
    withFmtp.add(m[1]);
    const kept = m[2]
      .split(";")
      .map(p => p.trim())
      .filter(p => p !== "" && !p.startsWith(`${PARAM}=`));
    return `a=fmtp:${m[1]} ${[...kept, `${PARAM}=${kbps}`].join(";")}`;
  });
  return out.flatMap(line => {
    const m = /^a=rtpmap:(\d+) /.exec(line);
    if (!m || !media.has(m[1]) || withFmtp.has(m[1])) return [line];
    return [line, `a=fmtp:${m[1]} ${PARAM}=${kbps}`];
  });
}
