/**
 * `x-google-start-bitrate` on every video codec of a 1:1 call's local SDP: libwebrtc starts its estimate at 300 kbps otherwise, and the first
 * seconds of a relayed call went out QVGA-sized. Real offer/answer shapes, as
 * libwebrtc M124 writes them.
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - "rtx" dropped from NOT_MEDIA_CODECS                → "gives it to every video codec and to nothing else"
 *   - the existing parameter not filtered out            → "replaces an existing start bitrate, never duplicates it"
 *   - no fmtp line inserted for a codec without one      → "adds an fmtp line to a codec that has none"
 *   - the section test widened to every m= line          → "leaves the audio section alone"
 */
import { withVideoStartBitrate } from "@/calling/media/sdpStartBitrate";

const OFFER = [
  "v=0",
  "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0 1",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111 63 9",
  "c=IN IP4 0.0.0.0",
  "a=mid:0",
  "a=rtpmap:111 opus/48000/2",
  "a=rtcp-fb:111 transport-cc",
  "a=fmtp:111 minptime=10;useinbandfec=1",
  "a=rtpmap:63 red/48000/2",
  "a=fmtp:63 111/111",
  "a=rtpmap:9 G722/8000",
  "m=video 9 UDP/TLS/RTP/SAVPF 96 97 102 103 104 105 106 107 45 46 98 99 116 117 118",
  "c=IN IP4 0.0.0.0",
  "a=mid:1",
  "a=sendrecv",
  "a=rtcp-mux",
  "a=rtpmap:96 VP8/90000",
  "a=rtcp-fb:96 goog-remb",
  "a=rtcp-fb:96 transport-cc",
  "a=rtcp-fb:96 nack",
  "a=rtpmap:97 rtx/90000",
  "a=fmtp:97 apt=96",
  "a=rtpmap:102 H264/90000",
  "a=rtcp-fb:102 nack pli",
  "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
  "a=rtpmap:103 rtx/90000",
  "a=fmtp:103 apt=102",
  "a=rtpmap:104 H264/90000",
  "a=fmtp:104 level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42e01f",
  "a=rtpmap:105 rtx/90000",
  "a=fmtp:105 apt=104",
  "a=rtpmap:106 H264/90000",
  "a=fmtp:106 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640c1f",
  "a=rtpmap:107 rtx/90000",
  "a=fmtp:107 apt=106",
  "a=rtpmap:45 AV1/90000",
  "a=rtpmap:46 rtx/90000",
  "a=fmtp:46 apt=45",
  "a=rtpmap:98 VP9/90000",
  "a=fmtp:98 profile-id=0",
  "a=rtpmap:99 rtx/90000",
  "a=fmtp:99 apt=98",
  "a=rtpmap:116 red/90000",
  "a=rtpmap:117 rtx/90000",
  "a=fmtp:117 apt=116",
  "a=rtpmap:118 ulpfec/90000",
  "a=ssrc-group:FID 1 2",
  "",
].join("\r\n");

const fmtp = (sdp: string, pt: number) =>
  sdp.split("\r\n").filter(l => l.startsWith(`a=fmtp:${pt} `));

describe("withVideoStartBitrate", () => {
  const out = withVideoStartBitrate(OFFER, 600);

  it("gives it to every video codec and to nothing else", () => {
    expect(fmtp(out, 102)).toEqual([
      "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f;x-google-start-bitrate=600",
    ]);
    expect(fmtp(out, 104)).toEqual([
      "a=fmtp:104 level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42e01f;x-google-start-bitrate=600",
    ]);
    expect(fmtp(out, 106)).toEqual([
      "a=fmtp:106 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640c1f;x-google-start-bitrate=600",
    ]);
    expect(fmtp(out, 98)).toEqual(["a=fmtp:98 profile-id=0;x-google-start-bitrate=600"]);
    for (const pt of [97, 103, 105, 107, 46, 99, 117]) {
      expect(fmtp(out, pt)).toEqual([expect.stringMatching(new RegExp(`^a=fmtp:${pt} apt=\\d+$`))]);
    }
    expect(fmtp(out, 116)).toEqual([]);
    expect(fmtp(out, 118)).toEqual([]);
    expect(out.match(/x-google-start-bitrate/g)).toHaveLength(6); // VP8 H264x3 AV1 VP9
  });

  it("adds an fmtp line to a codec that has none, after its rtpmap", () => {
    const lines = out.split("\r\n");
    const vp8 = lines.indexOf("a=rtpmap:96 VP8/90000");
    expect(lines[vp8 + 1]).toBe("a=fmtp:96 x-google-start-bitrate=600");
    const av1 = lines.indexOf("a=rtpmap:45 AV1/90000");
    expect(lines[av1 + 1]).toBe("a=fmtp:45 x-google-start-bitrate=600");
  });

  it("leaves the audio section alone", () => {
    const audio = (s: string) => s.slice(0, s.indexOf("m=video"));
    expect(audio(out)).toBe(audio(OFFER));
  });

  it("replaces an existing start bitrate, never duplicates it", () => {
    const twice = withVideoStartBitrate(withVideoStartBitrate(OFFER, 300), 600);
    expect(twice).toBe(out);
    const answer = OFFER.replace(
      "a=fmtp:98 profile-id=0",
      "a=fmtp:98 x-google-start-bitrate=1000;profile-id=0",
    );
    expect(fmtp(withVideoStartBitrate(answer, 600), 98)).toEqual([
      "a=fmtp:98 profile-id=0;x-google-start-bitrate=600",
    ]);
  });

  it("keeps the line endings and the rest of the description byte for byte", () => {
    const stripped = out
      .split("\r\n")
      .filter(l => !/^a=fmtp:\d+ x-google-start-bitrate=600$/.test(l))
      .join("\r\n")
      .replace(/;x-google-start-bitrate=600/g, "");
    expect(stripped).toBe(OFFER);
    const lf = OFFER.replace(/\r\n/g, "\n");
    expect(withVideoStartBitrate(lf, 600)).toBe(out.replace(/\r\n/g, "\n"));
  });

  it("works on an answer with one H264 profile and leaves a voice SDP unchanged", () => {
    const answer = [
      "v=0",
      "m=video 9 UDP/TLS/RTP/SAVPF 102 103",
      "a=rtpmap:102 H264/90000",
      "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
      "a=rtpmap:103 rtx/90000",
      "a=fmtp:103 apt=102",
      "",
    ].join("\r\n");
    expect(fmtp(withVideoStartBitrate(answer, 600), 102)[0]).toMatch(
      /;x-google-start-bitrate=600$/,
    );
    const voice = OFFER.slice(0, OFFER.indexOf("m=video"));
    expect(withVideoStartBitrate(voice, 600)).toBe(voice);
  });

  it("refuses a start that is not a positive whole number of kbps", () => {
    expect(() => withVideoStartBitrate(OFFER, 0)).toThrow();
    expect(() => withVideoStartBitrate(OFFER, 600.5)).toThrow();
  });
});
