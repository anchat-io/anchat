import { StyleSheet, Dimensions } from "react-native";

const { width, height } = Dimensions.get("window");

export const styles = StyleSheet.create({
  starsBackground: {
    position: "absolute",
    top: 0,
    left: 0,
    width: width,
    height: height,
    zIndex: -1,
  },
  star: {
    position: "absolute",
  },
  glowInner: {
    position: "absolute",
  },
  starCore: {
    position: "absolute",
  },
});
