/**
 * The config overlay a deployment builds and deploys with, held to the readers
 * that will read it (`pnpm config:check`, scripts/config-check.mjs). Not part of
 * the suite: the repository holds no overlay (it names no environment), so this
 * runs only against the directory `ANCHAT_CONFIG_DIR` names, with
 * `@deployment/<name>` mapped to that directory exactly as Metro maps it for a
 * bundle (tests/jest.overlay.config.cjs). The suite's own specs hold the same
 * readers against the example overlay in tests/fixtures/config.
 */
import { resolve } from "node:path";

import directoryKeys from "@deployment/directoryKeys";
import glogKeys from "@deployment/glogKeys";
import glogReceiptKeys from "@deployment/glogReceiptKeys";
import introKeys from "@deployment/introKeys";
import tierKeys from "@deployment/tierKeys";
import reportKeys from "@deployment/reportKeys";

import { readDirectoryKeyPins } from "@/data/crypto/v2/directoryLookup";
import { readGlogReceiptPins } from "@/data/crypto/v2/glogReceiptPin";
import { readGlogKeyPins } from "@/data/crypto/v2/glogToken";
import { readIntroKeyPins } from "@/data/crypto/v2/introToken";
import { readTierKeyPins } from "@/data/crypto/v2/tierKeyPin";
import { reportKeyFor } from "@/features/reports/reportSeal";
import { NETWORKS } from "@/shared/oramaNetwork";

const ROOT = resolve(__dirname, "../..");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { appIdentity } = require("../../scripts/app-identity.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const keysLib = require("../../scripts/namespace-keys-lib.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const guardLib = require("../../scripts/deploy-guard-lib.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const attestLib = require("../../scripts/attest-policy-lib.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const deployment = require("../../scripts/deployment-config.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const deploymentArgs = require("../../scripts/deployment-args.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const oramaNetwork = require("../../scripts/orama-network.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const releaseLib = require("../../scripts/release-lib.cjs");

describe(`the config overlay ${deployment.configDir()}`, () => {
  it("names a well-formed app identity", () => {
    expect(() => appIdentity()).not.toThrow();
  });

  it("pins keys every reader of the app accepts", () => {
    expect(() => readDirectoryKeyPins(directoryKeys)).not.toThrow();
    expect(() => readIntroKeyPins(introKeys)).not.toThrow();
    expect(() => readGlogKeyPins(glogKeys)).not.toThrow();
    expect(() => readGlogReceiptPins(glogReceiptKeys)).not.toThrow();
    expect(() => readTierKeyPins(tierKeys)).not.toThrow();
  });

  it("names its networks and deployments, the app's copy and the scripts' alike", () => {
    expect(oramaNetwork.networkTable().names).toEqual([...NETWORKS.names]);
    const { deployments } = deploymentArgs.readDeployments();
    // MUTATION: an overlay with no target — every operator command needs its flags by hand.
    expect(Object.keys(deployments).length).toBeGreaterThan(0);
  });

  it("names, for each deployment, the Firebase project app-identity.json names for its variant", () => {
    // MUTATION: push:fcm --deployment sends a credential for another project than
    // the Play build registers its tokens with (SENDER_ID_MISMATCH for every push).
    const projects = appIdentity().firebaseProjects as Record<string, string | null>;
    const all = deploymentArgs.readDeployments().deployments as Record<
      string,
      { variant: string; firebase_project: string | null }
    >;
    for (const [name, d] of Object.entries(all)) {
      if (d.firebase_project === null) continue;
      expect([name, d.firebase_project]).toEqual([name, projects[d.variant]]);
    }
  });

  it("pins every key for the namespace each variant's env file names", () => {
    // A build reads its env file: its namespace must be pinned, or the app refuses
    // every token, certificate, lookup and report of it at run time.
    for (const variant of ["development", "production"]) {
      const t = deployment.envTarget(variant);
      if (t === undefined) continue;
      const id = oramaNetwork.namespaceIdOfGateway(t.gateway, t.namespace);
      expect(() => deployment.requirePinsFor(id)).not.toThrow();
      expect(() => reportKeyFor(id, reportKeys as Record<string, unknown>)).not.toThrow();
    }
  });

  it("says which named deployment is not pinned yet (no build may talk to it until it is)", () => {
    const unpinned: string[] = [];
    const all = deploymentArgs.readDeployments().deployments as Record<
      string,
      { namespaceId: string }
    >;
    for (const [name, d] of Object.entries(all)) {
      try {
        deployment.requirePinsFor(d.namespaceId);
      } catch {
        unpinned.push(`${name} (${d.namespaceId})`);
      }
    }
    // Said, not failed: a deployment is named before its keys exist (pinning
    // needs the namespace's seeds). app.config.js refuses a build against it.
    if (unpinned.length > 0) console.warn(`not pinned yet: ${unpinned.join(", ")}`);
    expect(unpinned.length).toBeLessThan(Object.keys(all).length);
  });

  it("lists the namespace keys it owns in a manifest the guard reads", () => {
    expect(() => keysLib.readKeyManifest()).not.toThrow();
  });

  it("names the development namespace of this repository's development-only functions", () => {
    const developmentOnly = guardLib.readDevelopmentOnly(ROOT);
    const repo = guardLib.readRepo(ROOT);
    expect(guardLib.judgeDevelopmentOnly({ repo, developmentOnly })).toEqual([]);
  });

  it("names the production signing keys, as the release builds hold them", () => {
    const policy = deployment.readConfigJson("attestationPolicy");
    if (!Object.hasOwn(policy, "production")) return;
    const signing = deployment.readConfigJson("releaseSigning");
    for (const channel of ["direct", "play"]) {
      expect(() =>
        releaseLib.signingExpectation(policy, signing, "production", channel),
      ).not.toThrow();
    }
    expect(() => releaseLib.VARIANTS).not.toThrow();
  });

  it("holds an attestation policy for the app it builds, fit to monitor and to enforce", () => {
    const manifest = deployment.readConfigJson("attestationPolicy");
    const ids = appIdentity().ids;
    const none = { ios: 0, android: 0 };
    for (const variant of Object.keys(manifest)) {
      expect(attestLib.identityProblems(manifest, variant, ids)).toEqual([]);
      // A public signing key (React Native's debug keystore) is refused under enforce.
      expect(attestLib.policyFor(manifest, variant, "monitor", none).problems).toEqual([]);
      expect(attestLib.policyFor(manifest, variant, "enforce", none).problems).toEqual([]);
    }
  });
});
