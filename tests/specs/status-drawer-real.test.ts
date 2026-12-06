/**
 * The status drawer says what the phone knows, and its globe.
 *
 * - The rows follow the socket's state; the last sync is the newest `last_synced_at`, and
 *   absent stays absent ("Not synced yet", never a time of 0).
 * - The pill says "Connected to the Orama network" only while connected, the header's words
 *   for the state otherwise (two facts never share one look); the fake node count is gone.
 * - The globe does not turn: about ten thin arcs between any two points of its visible side,
 *   about 3.6 s a trip, each trip a different pair; reanimated on the UI thread, paused while
 *   the drawer is hidden.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  ARC_ANCHORS,
  ARC_COUNT,
  ARC_TRIP_MS,
  GLOBE_DOTS,
  GLOBE_RADIUS,
  GLOBE_SIZE,
  RECONNECTING_ARC_COUNT,
  arcEnds,
  NETWORK_NODES,
  arcFrame,
  arcStartMs,
  arcTripMs,
} from "@/features/chats/components/networkArcs";
import { connectionRow, networkPillText } from "@/features/chats/components/networkStatusRows";
import { lastSyncLabel, lastSyncOf } from "@/presentation/hooks/lastSync";

const SRC = path.join(__dirname, "..", "..", "src");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

describe("the rows", () => {
  it("the connection row follows the socket; a catch-up is connected", () => {
    expect(connectionRow("ok")).toEqual({ value: "CONNECTED", status: "active" });
    expect(connectionRow("updating")).toEqual({ value: "CONNECTED", status: "active" });
    expect(connectionRow("reconnecting")).toEqual({ value: "RECONNECTING…", status: "warning" });
    expect(connectionRow("offline")).toEqual({ value: "OFFLINE", status: "inactive" });
  });

  it("the last sync is the newest time, and none synced is absent, not zero", () => {
    expect(lastSyncOf([])).toBeNull();
    expect(lastSyncOf([{ last_synced_at: null }])).toBeNull();
    const newest = "2026-11-24T10:00:00.000Z";
    expect(
      lastSyncOf([
        { last_synced_at: "2026-11-24T09:00:00.000Z" },
        { last_synced_at: null },
        { last_synced_at: newest },
      ]),
    ).toBe(Date.parse(newest));
    expect(() => lastSyncOf([{ last_synced_at: "not a time" }])).toThrow();
  });

  it("says the last sync in words", () => {
    const now = Date.parse("2026-11-24T10:00:00.000Z");
    expect(lastSyncLabel(null, now)).toBe("Not synced yet");
    expect(lastSyncLabel(now - 5_000, now)).toBe("Last sync: just now");
    expect(lastSyncLabel(now - 5 * 60_000, now)).toBe("Last sync: 5 min ago");
    expect(lastSyncLabel(now - 2 * 3_600_000, now)).toBe("Last sync: 2 hours ago");
  });

  it("the pill says connected only while connected, the header's words otherwise", () => {
    expect(networkPillText("ok", "")).toBe("Connected to the Orama network");
    expect(networkPillText("updating", "Updating…")).toBe("Connected to the Orama network");
    // MUTATION: an always-"Connected" pill fails here.
    expect(networkPillText("reconnecting", "Reconnecting…")).toBe("Reconnecting…");
    expect(networkPillText("offline", "No Internet Connection")).toBe("No Internet Connection");
  });

  it("the drawer: the pill follows the state, no node count, the globe runs while shown", () => {
    const drawer = read("features/chats/components/NetworkStatusDrawer.tsx");
    expect(drawer).toMatch(/\{networkPillText\(mode, statusLabel\)\}/);
    // The clock the label is read against ticks while the drawer is shown.
    expect(drawer).toMatch(/setInterval\(\(\) => setNow\(Date\.now\(\)\), LAST_SYNC_REREAD_MS\)/);
    // MUTATION: the old made-up count (`onlineCount = 3`, "nodes connected") fails here.
    expect(drawer).not.toMatch(/onlineCount|nodes connected|NODE CONNECTIONS/);
    expect(drawer).toMatch(/<NetworkGraph state=\{graphStateOf\(mode\)\} active=\{visible\} \/>/);
    expect(drawer).toMatch(/useLastSync\(visible\)/);
    // No waiting row, and no waiting badge on the pill.
    expect(drawer).not.toMatch(/WAITING TO SEND|useOutboxPendingCount/);
    expect(read("ui/GlassHeader/GlassHeader.tsx")).not.toMatch(
      /useOutboxPendingCount|showsWaitingCount/,
    );
    // The last sync line is absent until read, never a made-up time.
    expect(drawer).toMatch(/lastSync === undefined \? undefined : lastSyncLabel\(lastSync, now\)/);
  });
});

describe("the globe", () => {
  it("about ten lights, about 3.6 s a trip, four while reconnecting", () => {
    expect(ARC_COUNT).toBe(10);
    expect(RECONNECTING_ARC_COUNT).toBe(4);
    const trips = Array.from({ length: ARC_COUNT }, (_, i) => arcTripMs(i));
    const mean = trips.reduce((a, b) => a + b, 0) / trips.length;
    expect(Math.abs(mean - ARC_TRIP_MS) / ARC_TRIP_MS).toBeLessThan(0.1);
    expect(ARC_TRIP_MS).toBe(3600);
    // They start one after another.
    for (let i = 1; i < ARC_COUNT; i++) expect(arcStartMs(i)).toBeGreaterThan(arcStartMs(i - 1));
  });

  it("every trip runs between two points of the visible side, and the next trip another pair", () => {
    const visible = new Set(GLOBE_DOTS.map(d => `${d.cx},${d.cy}`));
    for (let i = 0; i < ARC_COUNT; i++) {
      const pairs = new Set<string>();
      for (let trip = 0; trip < 20; trip++) {
        const { from, to } = arcEnds(i, trip, ARC_ANCHORS);
        expect(visible.has(`${from.cx},${from.cy}`)).toBe(true);
        expect(visible.has(`${to.cx},${to.cy}`)).toBe(true);
        expect(Math.hypot(to.cx - from.cx, to.cy - from.cy)).toBeGreaterThanOrEqual(40);
        pairs.add(`${from.cx},${from.cy}>${to.cx},${to.cy}`);
      }
      // "every time different ones": twenty trips are not one pair repeating.
      expect(pairs.size).toBeGreaterThan(15);
    }
  });

  it("a light is not drawn before its start, fades in and out, and stays on the globe's square", () => {
    expect(arcFrame(3, arcStartMs(3) - 1, ARC_ANCHORS).d).toBe("");
    const trip = arcTripMs(2);
    const start = arcStartMs(2);
    const mid = arcFrame(2, start + trip * 0.5, ARC_ANCHORS);
    expect(mid.opacity).toBe(1);
    expect(mid.d).toMatch(/^M[\d.]+,[\d.]+ Q[\d.]+,[\d.]+ [\d.]+,[\d.]+$/);
    expect(arcFrame(2, start + trip * 0.02, ARC_ANCHORS).opacity).toBeLessThan(1);
    expect(arcFrame(2, start + trip * 0.95, ARC_ANCHORS).opacity).toBeLessThan(1);
    for (let t = 0; t < 20_000; t += 137) {
      for (let i = 0; i < ARC_COUNT; i++) {
        const f = arcFrame(i, t, ARC_ANCHORS);
        expect(f.headX).toBeGreaterThanOrEqual(0);
        expect(f.headX).toBeLessThanOrEqual(GLOBE_SIZE);
        expect(f.headY).toBeGreaterThanOrEqual(0);
        expect(f.headY).toBeLessThanOrEqual(GLOBE_SIZE);
      }
    }
    expect(GLOBE_RADIUS * 2).toBeLessThan(GLOBE_SIZE);
  });

  it("is drawn on the UI thread, does not turn, and runs only while shown", () => {
    const graph = read("features/chats/components/NetworkGraph.tsx");
    // MUTATION: the RN Animated (JS thread) loop back fails here.
    expect(graph).not.toMatch(/import \{[^}]*\bAnimated\b[^}]*\} from "react-native"/);
    expect(graph).not.toMatch(/Animated\.loop|useNativeDriver/);
    expect(graph).toMatch(/useAnimatedProps/);
    expect(graph).toMatch(/useFrameCallback\([\s\S]*?, false\)/);
    expect(graph).toMatch(/const running = active && state !== "offline" && !reduced;/);
    expect(graph).toMatch(/frame\.setActive\(running\)/);
    // The globe does not turn.
    expect(graph).not.toMatch(/rotate/);
    // Only the signals move: no animated circle, the nodes drawn fixed.
    expect(graph).not.toMatch(/AnimatedCircle/);
    expect(graph).toMatch(/arcFrame\(index, clock\.value, NETWORK_NODES\)/);
  });

  it("twelve fixed nodes, spread over the visible side; a signal leaves one and enters another", () => {
    expect(NETWORK_NODES).toHaveLength(12);
    const anchors = new Set(ARC_ANCHORS.map(d => `${d.cx},${d.cy}`));
    for (const n of NETWORK_NODES) expect(anchors.has(`${n.cx},${n.cy}`)).toBe(true);
    for (let i = 0; i < NETWORK_NODES.length; i++)
      for (let j = i + 1; j < NETWORK_NODES.length; j++)
        expect(
          Math.hypot(
            NETWORK_NODES[i].cx - NETWORK_NODES[j].cx,
            NETWORK_NODES[i].cy - NETWORK_NODES[j].cy,
          ),
        ).toBeGreaterThan(20);
    // The signal starts at its start node and ends in its end node.
    const trip = arcTripMs(4);
    const { from, to } = arcEnds(4, 0, NETWORK_NODES);
    const first = arcFrame(4, arcStartMs(4) + 1, NETWORK_NODES);
    expect(first.d.startsWith(`M${from.cx.toFixed(1)},${from.cy.toFixed(1)}`)).toBe(true);
    const last = arcFrame(4, arcStartMs(4) + trip * 0.999, NETWORK_NODES);
    expect(last.headX).toBeCloseTo(to.cx, 1);
    expect(last.headY).toBeCloseTo(to.cy, 1);
    expect(last.opacity).toBeLessThan(0.05);
  });
});
