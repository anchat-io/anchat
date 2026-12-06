/**
 * The pure half of scripts/ios-rncore-marker.mjs: whether the markers that
 * decide the Debug/Release swap of iOS's prebuilt frameworks tell the truth about what is in place.
 */
"use strict";

/** A class only React Native's Debug core carries (React/DevSupport, `RCT_DEV`). */
const DEBUG_ONLY_SYMBOL = "_OBJC_CLASS_$_RCTPackagerConnection";

/** The configuration React Native's core is, from its exported symbols (`nm -gU`). Pure. */
function configurationOf(exportedSymbols) {
  return exportedSymbols.split("\n").some(line => line.trim().endsWith(DEBUG_ONLY_SYMBOL))
    ? "Debug"
    : "Release";
}

/**
 * The marker React Native's core should carry: the configuration it holds, when the marker is
 * missing or names the other one (`replace-rncore-version.js` trusts the marker, and with none
 * assumes Debug). `null`: the marker is right, leave it. Pure.
 */
function rncoreMarkerFix(marker, held) {
  return marker === held ? null : held;
}

/**
 * Whether an Expo precompiled pod's marker (`<Pod>/artifacts/.last_build_configuration`,
 * `debug`/`release`) must go: it names a configuration whose tarball's binary is NOT the one in
 * place (`installed` against `markedHash`, the hash of that binary in the marked tarball). Expo's
 * `replace-xcframework.js` skips the swap when the marker equals the configuration built; with no
 * marker it extracts. `false` when the marker is missing (Expo extracts anyway) or true. Pure.
 */
function expoMarkerLies(marker, installed, markedHash) {
  if (marker === null) return false;
  return installed !== markedHash;
}

module.exports = { DEBUG_ONLY_SYMBOL, configurationOf, rncoreMarkerFix, expoMarkerLies };
