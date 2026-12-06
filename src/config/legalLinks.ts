/**
 * The legal pages every build links from its Plans screen (App Store 3.1.2(c)
 * asks a subscription screen for both; the APK shows the same two). The ONE
 * place their addresses live: a screen that needs one imports it from here.
 */

export interface LegalLink {
  label: string;
  url: string;
}

export const TERMS_OF_USE: LegalLink = {
  label: "Terms of Use",
  url: "https://anchat.io/terms",
};

export const PRIVACY_POLICY: LegalLink = {
  label: "Privacy Policy",
  url: "https://anchat.io/privacy-policy",
};

/** In the order the Plans screen shows them, side by side. */
export const LEGAL_LINKS: readonly LegalLink[] = [TERMS_OF_USE, PRIVACY_POLICY];
