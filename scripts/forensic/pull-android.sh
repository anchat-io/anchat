#!/usr/bin/env bash
# Pull what a forensic extraction of an Android phone would find of AnChat, from a DEBUGGABLE build (the development app,
# `<app id>.dev`), for scan.mjs.
#
#   PKG=<app id>.dev scripts/forensic/pull-android.sh <out-dir> [label]
#   ANDROID_SERIAL=<serial> PKG=<app id>.dev scripts/forensic/pull-android.sh …
#
# What it takes, each step on its own (a step that fails is written to
# steps.txt and the next one still runs: before the first unlock, BFU, the
# credential-encrypted directory is expected to refuse and that refusal IS the
# measurement):
#
#   ce/        the app's credential-encrypted data dir, /data/data/<pkg>
#              (`run-as <pkg> tar`): the SQLCipher databases and their -wal/-shm,
#              files/, cache/ (accounts/, plain/, the image cache), shared_prefs/
#              (expo-secure-store's sealed values), databases/RKStorage
#              (AsyncStorage), no_backup/ (notification directory, push tags)
#   de/        the device-encrypted data dir, /data/user_de/0/<pkg> (readable BFU)
#   external/  /sdcard/Android/data/<pkg>, if the app wrote any
#   system/    notification.txt (`dumpsys notification --noredact`: titles and
#              texts of the posted notifications and of the recently removed ones
#              the service still archives),
#              logcat.txt (dev builds keep console.* lines; release strips them),
#              recents.txt (`dumpsys activity recents`), lock.txt
#   device.txt build, Android version, security patch, and the time of the pull
#
# What it does NOT take, said here so nobody reads its absence as a result:
#   - the Keystore (hardware-backed; no extraction short of a chip attack); the
#     wrap key in shared_prefs is sealed under a Keystore key, so ce/ holds it
#     as ciphertext;
#   - the recents task snapshot (/data/system_ce/0/snapshots/, root only): see
#     the manual step printed at the end;
#   - the clipboard and the keyboard's own stores (Gboard keeps its clipboard
#     and learned words in ITS data dir, root only): manual steps at the end;
#   - Android 11+ notification history (/data/system/notification_history, root
#     only, and only when the user turned history on): manual step 4.
#
# A dev build is debuggable, so run-as reaches the app's own files without root;
# that is the same view a full-filesystem extraction (AFU) has of the app's data,
# not more. A release build refuses run-as: use the dev build.

set -uo pipefail

# The package is the deployment's (the config overlay's app-identity.json): named, never assumed.
PKG="${PKG:?set PKG to the development app id, <app id>.dev}"
OUT="${1:-}"
LABEL="${2:-pull}"
if [[ -z "$OUT" ]]; then
  echo "usage: $0 <out-dir> [label]   (env: ANDROID_SERIAL, PKG=$PKG)" >&2
  exit 2
fi

command -v adb >/dev/null || { echo "adb is not on PATH" >&2; exit 2; }
if [[ "$(adb get-state 2>/dev/null)" != "device" ]]; then
  echo "no device (adb get-state); set ANDROID_SERIAL when several are attached" >&2
  exit 2
fi

DEST="$OUT/android-$LABEL-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$DEST"/{ce,de,external,system}
STEPS="$DEST/steps.txt"
: >"$STEPS"

step() { # step <name> <command…>: run, record ok/FAILED with the exit code
  local name="$1"
  shift
  if "$@"; then
    echo "ok      $name" | tee -a "$STEPS"
  else
    echo "FAILED  $name (exit $?)" | tee -a "$STEPS"
  fi
}

pull_tar() { # pull_tar <remote dir> <local dir>: run-as tar, then unpack
  local remote="$1" local_dir="$2" tarfile="$DEST/.$(basename "$2").tar"
  adb exec-out run-as "$PKG" tar -cf - -C "$remote" . >"$tarfile" || return 1
  [[ -s "$tarfile" ]] || { rm -f "$tarfile"; return 1; }
  tar -xf "$tarfile" -C "$local_dir" 2>>"$STEPS" || return 1
  rm -f "$tarfile"
}

{
  echo "pulled_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "label=$LABEL"
  echo "package=$PKG"
  echo "model=$(adb shell getprop ro.product.model | tr -d '\r')"
  echo "android=$(adb shell getprop ro.build.version.release | tr -d '\r')"
  echo "patch=$(adb shell getprop ro.build.version.security_patch | tr -d '\r')"
  echo "fingerprint=$(adb shell getprop ro.build.fingerprint | tr -d '\r')"
  echo "app_version=$(adb shell dumpsys package "$PKG" | grep -m1 versionName | tr -d '\r ' )"
} >"$DEST/device.txt"

if ! adb shell run-as "$PKG" true 2>/dev/null; then
  echo "run-as $PKG refused: not installed or not a debuggable build" | tee -a "$STEPS"
fi

step "ce data dir (/data/data/$PKG)" pull_tar "/data/data/$PKG" "$DEST/ce"
step "de data dir (/data/user_de/0/$PKG)" pull_tar "/data/user_de/0/$PKG" "$DEST/de"
if adb shell ls "/sdcard/Android/data/$PKG" >/dev/null 2>&1; then
  step "external app dir" adb pull "/sdcard/Android/data/$PKG" "$DEST/external/"
else
  echo "none    external app dir (the app wrote nothing to /sdcard/Android/data)" | tee -a "$STEPS"
fi

step "notifications (dumpsys notification --noredact)" \
  sh -c "adb shell dumpsys notification --noredact >'$DEST/system/notification.txt'"
step "logcat (all buffers)" sh -c "adb logcat -d -b all >'$DEST/system/logcat.txt'"
step "recents (dumpsys activity recents)" sh -c "adb shell dumpsys activity recents >'$DEST/system/recents.txt'"
step "lock state (dumpsys window policy)" \
  sh -c "adb shell dumpsys window policy | grep -iE 'showing|occluded|keyguard|dreaming' >'$DEST/system/lock.txt'"

cat <<EOF

Pulled to: $DEST
Scan it:   node scripts/forensic/scan.mjs "$DEST" --canary-file <canaries.txt> --json "$DEST/scan.json"

Manual steps (record the result in the test report):
  1. Recents card: press Recents with AnChat second in the list, then
       adb exec-out screencap -p > "$DEST/system/recents.png"
     Expected: AnChat's card is a flat colour (setRecentsScreenshotEnabled(false)).
     On a rooted/userdebug phone also: adb shell su -c 'ls -la /data/system_ce/0/snapshots/'
     (no snapshot file for AnChat's task).
  2. Clipboard: after the "copy a message" step, open another app's text field and
     long-press → Paste; on Gboard open its clipboard panel. Note whether the canary
     is offered and for how long.
  3. Keyboard learning: in another app's field type the first 4 letters of a canary
     word that exists only in the canaries: is it suggested?
  4. Lock screen: lock the phone, send a canary from the other phone, photograph the
     lock screen notification. With Settings > Notifications > Notification history
     on, open it and note what it lists for AnChat (title = the sender's name).
EOF
