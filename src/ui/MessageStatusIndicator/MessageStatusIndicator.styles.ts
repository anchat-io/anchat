import { StyleSheet } from "react-native";

export const styles = StyleSheet.create({
  /** The fixed box every mark is drawn in; its width and height come from `statusSlotOf`. */
  slot: {
    marginLeft: 4,
    flexDirection: "row",
    justifyContent: "flex-start",
    alignItems: "center",
  },
  doubleCheck: {
    flexDirection: "row",
    alignItems: "center",
  },
});
