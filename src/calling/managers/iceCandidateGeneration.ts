/**
 * Which ICE generation a candidate belongs to.
 *
 * The SFU's candidates arrive over the socket, independently of the SDP steps
 * that replace the remote description. One sent for an earlier generation (an
 * ICE restart, a re-offer that changed the credentials) can land after the
 * description that superseded it; the native side then refuses it with a bare
 * "Error processing ICE candidate", which says nothing about why. Judged
 * against the description it would be added to, a stale candidate is a named
 * fact (dropped, info) and a refused current one is the defect (warn, with the
 * fields that name it).
 */

export type CandidateInit = {
  candidate?: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
};

/** The transport an SDP's m-lines share: what a candidate is judged against. */
export interface SdpTransport {
  /** Every `a=mid`, in m-line order. */
  readonly mids: string[];
  /** The ufrag of each m-line (its own, else the session's), same order; null when none. */
  readonly ufrags: Array<string | null>;
  /** The first mid of `a=group:BUNDLE`, its m-line index and its ufrag; null with no bundle. */
  readonly bundle: { mid: string; index: number; ufrag: string | null } | null;
}

export type CandidateJudgement =
  | {
      verdict: "current";
      ufrag: string | null;
      currentUfrag: string | null;
      remoteMids: string[];
    }
  | { verdict: "stale"; ufrag: string; currentUfrag: string; remoteMids: string[] }
  /** Named for an m-line this description lacks, but of its bundled transport: add it there. */
  | {
      verdict: "remap";
      ufrag: string;
      fromMid: string;
      toMid: string;
      toIndex: number;
      remoteMids: string[];
    }
  /** Named for an m-line this description lacks and not of its transport: not ours. */
  | {
      verdict: "unknown_mid";
      ufrag: string | null;
      mid: string;
      remoteMids: string[];
      bundleUfrag: string | null;
      /** The candidate's ufrag is that of an SFU offer set aside in glare. */
      setAside: boolean;
    };

/** The ufrag a candidate states: the init's field, else the line's `ufrag` attribute. */
export function candidateUfrag(c: CandidateInit): string | null {
  if (c.usernameFragment) return c.usernameFragment;
  const m = /(?:^|\s)ufrag\s+(\S+)/.exec(c.candidate ?? "");
  return m ? m[1] : null;
}

const UFRAG = "a=ice-ufrag:";

/** Read the mids, ufrags and BUNDLE transport out of an SDP. */
export function sdpTransport(sdp: string): SdpTransport {
  const sections: string[][] = [[]];
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith("m=")) sections.push([]);
    sections[sections.length - 1].push(line);
  }
  const ufragOf = (s: string[] | undefined) => {
    const line = s?.find(l => l.startsWith(UFRAG));
    return line ? line.slice(UFRAG.length).trim() || null : null;
  };
  const sessionUfrag = ufragOf(sections[0]);
  const media = sections.slice(1);
  const mids = media.map(
    s =>
      s
        .find(l => l.startsWith("a=mid:"))
        ?.slice("a=mid:".length)
        .trim() ?? "",
  );
  const ufrags = media.map(s => ufragOf(s) ?? sessionUfrag);
  const group = sections[0].find(l => l.startsWith("a=group:BUNDLE"));
  const first = group ? group.slice("a=group:BUNDLE".length).trim().split(/\s+/)[0] : "";
  const index = first ? mids.indexOf(first) : -1;
  return {
    mids: mids.filter(m => m !== ""),
    ufrags,
    bundle: index >= 0 ? { mid: first, index, ufrag: ufrags[index] } : null,
  };
}

/**
 * The remote ufrag a candidate is judged against: the m-line it names by mid
 * (only by mid when one is named), else by index, else the session-level one,
 * else null: absent, not empty.
 */
export function remoteUfragFor(
  sdp: string,
  mid: string | null | undefined,
  mLineIndex: number | null | undefined,
): string | null {
  const t = sdpTransport(sdp);
  if (mid != null) {
    const at = t.mids.indexOf(mid);
    return at >= 0 ? t.ufrags[at] : null;
  }
  return mLineIndex != null ? (t.ufrags[mLineIndex] ?? null) : (t.ufrags[0] ?? null);
}

/**
 * Judge a candidate against the remote description it would be added to.
 * `setAsideUfrag` is the ufrag of an SFU offer this device set aside in glare,
 * so a candidate trickled for it is named for what it is.
 */
export function judgeCandidate(
  candidate: CandidateInit,
  remoteSdp: string,
  setAsideUfrag: string | null = null,
): CandidateJudgement {
  const ufrag = candidateUfrag(candidate);
  const t = sdpTransport(remoteSdp);
  const remoteMids = t.mids;
  const mid = candidate.sdpMid ?? null;
  if (mid !== null && t.mids.length > 0 && !t.mids.includes(mid)) {
    // The SFU named an m-line by ITS mid ("sfu1"); the description we hold is
    // ours ("0", "1"). All bundled m-lines share one ICE transport, so what
    // decides is whether the candidate is for that transport.
    if (t.bundle && ufrag !== null && t.bundle.ufrag !== null && ufrag === t.bundle.ufrag) {
      return {
        verdict: "remap",
        ufrag,
        fromMid: mid,
        toMid: t.bundle.mid,
        toIndex: t.bundle.index,
        remoteMids,
      };
    }
    return {
      verdict: "unknown_mid",
      ufrag,
      mid,
      remoteMids,
      bundleUfrag: t.bundle?.ufrag ?? null,
      setAside: ufrag !== null && setAsideUfrag !== null && ufrag === setAsideUfrag,
    };
  }
  const currentUfrag = remoteUfragFor(remoteSdp, mid, candidate.sdpMLineIndex);
  if (ufrag !== null && currentUfrag !== null && ufrag !== currentUfrag) {
    return { verdict: "stale", ufrag, currentUfrag, remoteMids };
  }
  return { verdict: "current", ufrag, currentUfrag, remoteMids };
}
