/**
 * Phone store key break route — in the development app's bundle alone: the production app's
 * bundle leaves this directory out (`scripts/metro-variants.cjs`), so the route does not exist
 * there.
 */
import BreakPhoneStoreKeyScreen from "@/variants/development/BreakPhoneStoreKeyScreen";

export default function BreakPhoneStoreKeyRoute() {
  return <BreakPhoneStoreKeyScreen />;
}
