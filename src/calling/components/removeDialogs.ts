/**
 * The two dialogs of the host's "Remove from call" (`offerRemoveFromCall`): the tile's
 * action as the platform's action sheet, then the confirmation as the app's alert.
 */

// ActionSheetIOS is an IMPERATIVE API called inside an `if (Platform.OS === "ios")` branch
// with an explicit Android path beside it, not an iOS-only component rendered: the rule
// targets the latter and cannot see the guard.
// eslint-disable-next-line react-native/split-platform-components
import { ActionSheetIOS, Platform } from "react-native";
import { showAlert } from "@/shared/alert";
import type { RemoveDialogs } from "../mesh/removeFromCall";

export const removeDialogs: RemoveDialogs = {
  sheet: (action, cancel, onChoose) => {
    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions(
        { options: [action, cancel], destructiveButtonIndex: 0, cancelButtonIndex: 1 },
        index => {
          if (index === 0) onChoose();
        },
      );
      return;
    }
    showAlert("", undefined, [
      { text: action, style: "destructive", onPress: onChoose },
      { text: cancel, style: "cancel" },
    ]);
  },
  confirm: (title, confirm, cancel, onConfirm) =>
    showAlert(title, undefined, [
      { text: cancel, style: "cancel" },
      { text: confirm, style: "destructive", onPress: onConfirm },
    ]),
};
