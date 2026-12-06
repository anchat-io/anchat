/**
 * The private text input wrapped as a gesture-handler native view, as
 * react-native-gesture-handler's own TextInput wraps React Native's
 * (`createNativeWrapper(TextInput)`). The chat composer uses it on Android,
 * where react-native-keyboard-controller otherwise breaks text selection.
 * Same field, same keyboard privacy.
 */

import { createNativeWrapper } from "react-native-gesture-handler";
import { PrivateTextInput, type PrivateTextInputProps } from "./PrivateTextInput";

export const PrivateGestureTextInput = createNativeWrapper<PrivateTextInputProps>(PrivateTextInput);
