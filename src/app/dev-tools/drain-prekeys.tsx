/**
 * Prekey drain route — in the development app's bundle alone: the production app's bundle
 * leaves this directory out (`scripts/metro-variants.cjs`), so the route does not exist there.
 */
import DrainPrekeysScreen from "@/variants/development/DrainPrekeysScreen";

export default function DrainPrekeysRoute() {
  return <DrainPrekeysScreen />;
}
