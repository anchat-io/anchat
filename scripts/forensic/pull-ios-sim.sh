#!/usr/bin/env bash
# Pull what AnChat leaves on an iOS SIMULATOR, for scan.mjs.
#
#   scripts/forensic/pull-ios-sim.sh <out-dir> [label]
#   SIM=<udid|booted> BUNDLE=<app id>.dev scripts/forensic/pull-ios-sim.sh …
#
# What it takes:
#   data/      the app's data container (`simctl get_app_container … data`):
#              Documents/profiles/<account>/db.sqlite(-wal,-shm), Documents/
#              picker-avatars, Library/Caches (accounts/, plain/, the image cache),
#              Library/Preferences (NSUserDefaults), Library/Application Support
#              (AsyncStorage: RCTAsyncLocalStorage_V1), Library/SplashBoard
#              (the app-switcher snapshots), tmp/
#   group/     the App Group container (group.<bundle>): notify-directory/,
#              notify-peek/, push-tags.table, the share extension's inbox
#   system/    pasteboard.txt (`simctl pbpaste`), keyboard/ (the simulated
#              device's Library/Keyboard: learned words), notifications/ (its
#              Library/UserNotifications: delivered notifications), unified-log.txt
#
# NOT taken: the simulator's keychain (data/Library/Keychains). On a simulator it
# is a file any process of the Mac can read, which a phone's is not; pulling it
# would put the wrap key next to the database and measure nothing about a phone.
#
# WHAT A SIMULATOR CANNOT TELL. It has no Secure Enclave and no Data Protection:
# every file reads as if the phone were unlocked, so file protection classes
# (NSFileProtectionComplete on plain/, CompleteUntilFirstUserAuthentication on the
# group files), AFU against BFU and the keychain's accessibility classes are NOT
# measured here. It measures what the app WRITES and in what form.
#
# A REAL IPHONE needs a full-filesystem extraction (a checkm8-class bootrom
# exploit on A11 and older, or a commercial agent-based extractor such as
# Cellebrite Premium / GrayKey / Elcomsoft iOS Forensic Toolkit on a supported
# iOS version). We have none of these. An iTunes/Finder backup is not a
# substitute: Documents is excluded from backup (plugins/withExcludeDbFromBackup.js),
# so a backup measures only that exclusion. What can be checked on a real iPhone
# without extraction: the app-switcher card, the lock-screen notification, the
# clipboard (Universal Clipboard to a Mac), keyboard suggestions, Spotlight and
# Settings > Notifications.

set -uo pipefail

SIM="${SIM:-booted}"
# The bundle is the deployment's (the config overlay's app-identity.json): named, never assumed.
BUNDLE="${BUNDLE:?set BUNDLE to the development app id, <app id>.dev}"
GROUP="group.$BUNDLE"
OUT="${1:-}"
LABEL="${2:-pull}"
if [[ -z "$OUT" ]]; then
  echo "usage: $0 <out-dir> [label]   (env: SIM=$SIM, BUNDLE=$BUNDLE)" >&2
  exit 2
fi

command -v xcrun >/dev/null || { echo "xcrun is not available (Xcode command line tools)" >&2; exit 2; }

if [[ "$SIM" == "booted" ]]; then
  UDID="$(xcrun simctl list devices booted | grep -Eo '[0-9A-F]{8}-([0-9A-F]{4}-){3}[0-9A-F]{12}' | head -1)"
  [[ -n "$UDID" ]] || { echo "no booted simulator" >&2; exit 2; }
  if [[ "$(xcrun simctl list devices booted | grep -Ec '[0-9A-F]{8}-([0-9A-F]{4}-){3}[0-9A-F]{12}')" -gt 1 ]]; then
    echo "several simulators are booted: name one with SIM=<udid>" >&2
    exit 2
  fi
else
  UDID="$SIM"
fi
DEVICE_DATA="$HOME/Library/Developer/CoreSimulator/Devices/$UDID/data"

DATA="$(xcrun simctl get_app_container "$UDID" "$BUNDLE" data 2>/dev/null)"
[[ -n "$DATA" && -d "$DATA" ]] || { echo "$BUNDLE is not installed on $UDID" >&2; exit 2; }

DEST="$OUT/ios-sim-$LABEL-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$DEST"/{data,group,system}
STEPS="$DEST/steps.txt"
: >"$STEPS"

step() {
  local name="$1"
  shift
  if "$@"; then
    echo "ok      $name" | tee -a "$STEPS"
  else
    echo "FAILED  $name (exit $?)" | tee -a "$STEPS"
  fi
}

{
  echo "pulled_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "label=$LABEL"
  echo "bundle=$BUNDLE"
  echo "udid=$UDID"
  xcrun simctl list devices | grep "$UDID" | sed 's/^ */device=/'
  echo "app_version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' \
    "$(xcrun simctl get_app_container "$UDID" "$BUNDLE" app)/Info.plist" 2>/dev/null)"
} >"$DEST/device.txt"

# The data container, without the simulator's keychain should a future layout put one there.
step "data container" rsync -a --exclude 'Library/Keychains/' "$DATA/" "$DEST/data/"

GROUP_DIR="$(xcrun simctl get_app_container "$UDID" "$BUNDLE" "$GROUP" 2>/dev/null)"
if [[ -n "$GROUP_DIR" && -d "$GROUP_DIR" ]]; then
  step "app group container ($GROUP)" rsync -a "$GROUP_DIR/" "$DEST/group/"
else
  echo "none    app group container ($GROUP not found)" | tee -a "$STEPS"
fi

step "pasteboard" sh -c "xcrun simctl pbpaste '$UDID' >'$DEST/system/pasteboard.txt'"
if [[ -d "$DEVICE_DATA/Library/Keyboard" ]]; then
  step "keyboard store" rsync -a "$DEVICE_DATA/Library/Keyboard/" "$DEST/system/keyboard/"
fi
if [[ -d "$DEVICE_DATA/Library/UserNotifications" ]]; then
  step "delivered notifications store" rsync -a "$DEVICE_DATA/Library/UserNotifications/" "$DEST/system/notifications/"
fi
step "unified log (last 3 h, AnChat and its extensions)" \
  sh -c "xcrun simctl spawn '$UDID' log show --last 3h --style compact \
    --predicate 'processImagePath CONTAINS \"AnChat\" OR senderImagePath CONTAINS \"anchat\" OR subsystem CONTAINS \"anchat\"' \
    >'$DEST/system/unified-log.txt'"

cat <<EOF

Pulled to: $DEST
Scan it:   node scripts/forensic/scan.mjs "$DEST" --canary-file <canaries.txt> --json "$DEST/scan.json"

Look at, by eye (the scan names them as media in the clear; they are the app-switcher
snapshots and should show the privacy shield, not a chat):
  find "$DEST/data/Library/SplashBoard" -type f
EOF
