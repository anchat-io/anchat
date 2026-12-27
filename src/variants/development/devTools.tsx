/**
 * The development app's developer tools (`@variant/dev-tools`, `scripts/metro-variants.cjs`):
 * in its bundle alone. The production app's bundle holds none of this directory.
 */
import React from "react";

import { SettingsCard } from "@/ui";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";

import type { DevTools } from "../devToolsTypes";
import { TierSwitchForTesting } from "./TierSwitchForTesting";

/** One Settings row of a developer screen. */
interface DevRow {
  label: string;
  infoDescription: string;
  route: string;
}

const ROWS: DevRow[] = [
  {
    // Drains a contact's prekey pool to test the low-pool wake.
    label: "Drain a contact's prekeys (testing)",
    infoDescription:
      "Development build only. Fetches a contact's one-time prekeys without opening a session, to push their server pool below its low-water mark.",
    route: "/dev-tools/drain-prekeys",
  },
];

function SettingsRows() {
  const router = useGuardedRouter();
  return (
    <>
      {ROWS.map(row => (
        <SettingsCard
          key={row.route}
          icon="key.fill"
          label={row.label}
          infoDescription={row.infoDescription}
          showChevron
          // The routes are typed by the generated route list, which may be stale until it is
          // generated again.
          onPress={() => router.push(row.route as any)}
          compact
        />
      ))}
    </>
  );
}

export const devTools: DevTools = {
  sentinel: "ANCHAT_VARIANT_SENTINEL_DEVELOPMENT",
  SettingsRows,
  TierSwitch: TierSwitchForTesting,
};
