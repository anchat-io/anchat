/**
 * DrainPrekeysScreen — the DEVELOPMENT BUILD's prekey drain.
 *
 * Pick an accepted DM contact (and, if their roster lists several, a device),
 * pick the pool, and claim their one-time prekeys one by one through the
 * contact's door, without opening a session, so the contact's phone is left with
 * a server pool below its low-water mark. The door's claim budget stops a run
 * after a set number of claims an hour; the screen keeps the count claimed so far
 * for the chosen device and pool (in memory, for as long as it is open), so the
 * next run claims only what is left. The route (`settings/drain-prekeys`) and the
 * Settings row exist for the development variant alone.
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { Stack } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useAuthUser } from "@/shared/hooks";
import { useTheme } from "@/ui/theme";
import { CardWrapper, InnerGlassHeader } from "@/ui";
import { peerDisplayName } from "@/shared/formatters/userDisplay";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { logger } from "@/infrastructure/logger";
import {
  drainPrekeys,
  fetchesToCrossLowWater,
  type DrainOutcome,
  type DrainPool,
} from "@/core/use-cases/devTools/drainPrekeys";
import { listDrainTargets } from "@/core/use-cases/devTools/drainTargets";

const POOLS: DrainPool[] = ["msg", "call"];
const HEADER_CLEARANCE = 72;

interface Contact {
  userId: string;
  name: string;
  deviceIds: string[];
}

function describe(o: DrainOutcome, asked: number): string {
  switch (o.kind) {
    case "done":
      return `Done: ${o.claimed} of ${asked} claimed.`;
    case "exhausted":
      return `The pool ran out after ${o.claimed} claims (the server had no key left).`;
    case "refused": {
      const reason = typeof o.details?.reason === "string" ? ` (${o.details.reason})` : "";
      const wait =
        typeof o.details?.retry_after === "number"
          ? ` Try again in ${o.details.retry_after} s.`
          : "";
      return `Stopped after ${o.claimed} claims. The server refused: ${o.code}${reason}: ${o.message}.${wait}`;
    }
    case "no-door":
      return `Stopped after ${o.claimed} claims: this phone holds no open door of the contact to read through.`;
    case "not-published":
      return `Stopped after ${o.claimed} claims: the device serves no bundle (${o.detail}).`;
    case "cancelled":
      return `Cancelled after ${o.claimed} claims.`;
  }
}

export default function DrainPrekeysScreen() {
  const router = useGuardedRouter();
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const { userId } = useAuthUser();
  const infra = useInfra();
  const [contacts, setContacts] = useState<Contact[] | null>(null);
  const [contact, setContact] = useState<Contact | null>(null);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [pool, setPool] = useState<DrainPool>("msg");
  const [status, setStatus] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const abort = useRef<AbortController | null>(null);

  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!infra || !userId) return;
    let stale = false;
    setLoadError(null);
    void (async () => {
      const targets = await listDrainTargets(userId, {
        conversations: infra.conversationRepo,
        peerTrust: infra.peerTrustRepo,
        nowMs: () => infra.serverClock.nowMs(),
      });
      const named = await Promise.all(
        targets.map(async t => ({
          ...t,
          name: peerDisplayName(await infra.userRepo.findById(t.userId)),
        })),
      );
      if (!stale) setContacts(named);
    })().catch(err => {
      logger.error("prekey_drain.load_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      if (!stale) setLoadError(err instanceof Error ? err.message : String(err));
    });
    return () => {
      stale = true;
    };
  }, [infra, userId, attempt]);

  // A run leaves with the screen: nothing else would stop its fetches, and no
  // state is set once the screen is gone (`alive`).
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      abort.current?.abort();
    };
  }, []);

  const total = fetchesToCrossLowWater(pool);
  // The keys claimed so far from this device's pool, across runs while the screen
  // is open: a refusal (the door's hourly claim budget) ends a run, and the next
  // one claims only what is left. A new device or pool starts again at 0.
  const target = contact && deviceId ? `${contact.userId}:${deviceId}:${pool}` : null;
  const [tally, setTally] = useState<{ target: string; claimed: number } | null>(null);
  const claimedSoFar = tally && tally.target === target ? tally.claimed : 0;
  const remaining = total - claimedSoFar;

  const pick = useCallback((c: Contact) => {
    setContact(c);
    setDeviceId(c.deviceIds.length === 1 ? c.deviceIds[0] : null);
  }, []);

  const run = useCallback(async () => {
    if (!contact || !deviceId || !target || remaining < 1) return;
    const controller = new AbortController();
    abort.current = controller;
    const before = claimedSoFar;
    setRunning(true);
    setStatus(`${before} of ${total} claimed…`);
    try {
      const outcome = await drainPrekeys(
        { peerUserId: contact.userId, deviceId, pool, count: remaining },
        {
          claim: (peer, device, p) => getLocalFirstInfra().doorPrekeyClaimOnly(peer, device, p),
          onProgress: n => {
            if (!alive.current) return;
            setTally({ target, claimed: before + n });
            setStatus(`${before + n} of ${total} claimed…`);
          },
          signal: controller.signal,
        },
      );
      logger.info("prekey_drain.finished", {
        pool,
        deviceId,
        claimedBefore: before,
        total,
        ...outcome,
      });
      if (alive.current) setStatus(describe(outcome, remaining));
    } catch (err) {
      logger.error("prekey_drain.failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      if (alive.current) {
        setStatus(`Failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      if (alive.current) setRunning(false);
    }
  }, [contact, deviceId, pool, total, target, remaining, claimedSoFar]);

  const chip = (on: boolean) => [
    styles.chip,
    { borderColor: on ? theme.colors.primary : theme.colors.border },
    on && { backgroundColor: theme.colors.primary },
  ];
  const chipText = (on: boolean) => [
    styles.chipText,
    { color: on ? theme.colors.background : theme.colors.text },
  ];

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.background }}>
      <Stack.Screen options={{ headerShown: false }} />
      <InnerGlassHeader title="Drain prekeys (testing)" onBackPress={() => router.back()} />
      <ScrollView
        contentContainerStyle={{
          paddingTop: insets.top + HEADER_CLEARANCE,
          paddingHorizontal: 16,
          paddingBottom: insets.bottom + 24,
        }}
      >
        <CardWrapper style={styles.card}>
          <Text style={[styles.label, { color: theme.colors.textSecondary }]}>CONTACT</Text>
          {loadError !== null ? (
            <>
              <Text style={{ color: theme.colors.text }}>Could not list contacts: {loadError}</Text>
              <TouchableOpacity onPress={() => setAttempt(n => n + 1)}>
                <Text style={{ color: theme.colors.primary }}>Retry</Text>
              </TouchableOpacity>
            </>
          ) : contacts === null ? (
            <Text style={{ color: theme.colors.textSecondary }}>Loading…</Text>
          ) : contacts.length === 0 ? (
            <Text style={{ color: theme.colors.textSecondary }}>No accepted direct chats.</Text>
          ) : (
            <View style={styles.row}>
              {contacts.map(c => (
                <TouchableOpacity
                  key={c.userId}
                  disabled={running}
                  onPress={() => pick(c)}
                  style={chip(contact?.userId === c.userId)}
                >
                  <Text style={chipText(contact?.userId === c.userId)}>{c.name}</Text>
                </TouchableOpacity>
              ))}
            </View>
          )}
          {contact && contact.deviceIds.length === 0 && (
            <Text style={{ color: theme.colors.textSecondary }}>
              This phone holds no verified roster for them: open the chat once, then come back.
            </Text>
          )}
          {contact && contact.deviceIds.length > 1 && (
            <>
              <Text style={[styles.label, { color: theme.colors.textSecondary }]}>DEVICE</Text>
              <View style={styles.row}>
                {contact.deviceIds.map(d => (
                  <TouchableOpacity
                    key={d}
                    disabled={running}
                    onPress={() => setDeviceId(d)}
                    style={chip(deviceId === d)}
                  >
                    <Text style={chipText(deviceId === d)}>{d.slice(0, 8)}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            </>
          )}

          <Text style={[styles.label, { color: theme.colors.textSecondary }]}>POOL</Text>
          <View style={styles.row}>
            {POOLS.map(p => (
              <TouchableOpacity
                key={p}
                disabled={running}
                onPress={() => setPool(p)}
                style={chip(pool === p)}
              >
                <Text style={chipText(pool === p)}>{p === "msg" ? "Message" : "Call"}</Text>
              </TouchableOpacity>
            ))}
          </View>
          <Text style={[styles.hint, { color: theme.colors.textSecondary }]}>
            {total} claims through the contact&apos;s door take a full pool just below its low-water
            mark. Nothing claimed is kept; no session is opened. The door allows a set number of
            claims an hour: a run that meets it stops, and the next one claims what is left.
          </Text>
          {target !== null && claimedSoFar > 0 && (
            <>
              <Text style={{ color: theme.colors.text }}>
                Claimed so far: {claimedSoFar} of {total}.
              </Text>
              <TouchableOpacity
                disabled={running}
                onPress={() => {
                  setTally(null);
                  setStatus(null);
                }}
              >
                <Text style={{ color: theme.colors.primary }}>Start again from 0</Text>
              </TouchableOpacity>
            </>
          )}

          <TouchableOpacity
            disabled={running || !contact || !deviceId || remaining < 1}
            onPress={() => void run()}
            style={[
              styles.drain,
              { backgroundColor: theme.colors.primary },
              (running || !contact || !deviceId || remaining < 1) && { opacity: 0.4 },
            ]}
          >
            <Text style={[styles.drainText, { color: theme.colors.background }]}>
              {claimedSoFar > 0 && remaining > 0 ? `Drain the remaining ${remaining}` : "Drain"}
            </Text>
          </TouchableOpacity>
          {running && (
            <TouchableOpacity onPress={() => abort.current?.abort()}>
              <Text style={{ color: theme.colors.text }}>Stop</Text>
            </TouchableOpacity>
          )}
          {status && <Text style={{ color: theme.colors.text }}>{status}</Text>}
        </CardWrapper>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { padding: 16, gap: 8 },
  label: { fontSize: 11, fontWeight: "600", letterSpacing: 1, marginTop: 4 },
  row: { flexDirection: "row", gap: 8, flexWrap: "wrap" },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: "center",
  },
  chipText: { fontSize: 13, fontWeight: "600" },
  hint: { fontSize: 11, lineHeight: 15 },
  drain: { paddingVertical: 12, borderRadius: 10, alignItems: "center", marginTop: 8 },
  drainText: { fontSize: 15, fontWeight: "700" },
});
