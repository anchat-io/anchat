/**
 * Turning "Keyboard suggestions" on. Off is one tap; on first says
 * what it costs, because the keyboard may then learn words from what is typed in
 * AnChat, outside AnChat's protection, and on iPhone AnChat cannot prevent that
 * separately. Pure: the alert and the store are passed in, so the order (warn,
 * then store only on "Turn on") can be tested.
 */

export const SUGGESTIONS_WARNING_TITLE = "Turn on keyboard suggestions?";

export const SUGGESTIONS_WARNING_MESSAGE =
  "With this on, your keyboard may learn words from what you type in AnChat and keep them outside AnChat's protection. On iPhone, AnChat cannot prevent that separately. Your recovery words stay private either way.";

export interface SuggestionsAlertButton {
  text: string;
  style?: "default" | "cancel" | "destructive";
  onPress?: () => void;
}

export interface SuggestionsChangeDeps {
  alert(title: string, message: string, buttons: SuggestionsAlertButton[]): void;
  /** Stores the choice. Nothing is stored by anything else. */
  store(allowed: boolean): void;
}

export function requestSuggestionsChange(next: boolean, deps: SuggestionsChangeDeps): void {
  if (!next) {
    deps.store(false);
    return;
  }
  deps.alert(SUGGESTIONS_WARNING_TITLE, SUGGESTIONS_WARNING_MESSAGE, [
    { text: "Cancel", style: "cancel" },
    { text: "Turn on", onPress: () => deps.store(true) },
  ]);
}
