/**
 * Prekey drain route — the development build's test tool. A store
 * build has the file but answers it with a redirect: the screen is never drawn.
 */

import { Redirect } from "expo-router";
import { ENV } from "@/config/env";
import DrainPrekeysScreen from "@/features/settings/screens/DrainPrekeysScreen";

export default function DrainPrekeysRoute() {
  if (!ENV.IS_DEVELOPMENT_VARIANT) return <Redirect href="/" />;
  return <DrainPrekeysScreen />;
}
