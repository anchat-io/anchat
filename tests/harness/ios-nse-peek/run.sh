#!/bin/sh
# Compiles the extension's pure parts for the Mac and runs them: the peek signature against
# tests/vectors/mailbox-peek.json, the decision over a page against
# tests/fixtures/deposit-tell-cases.json, the orchestration over fake steps, the share parser
# and the told_through file. No Xcode project, no simulator, no Rust core (a stub stands in for
# the generated binding, which only CoreDepositPeek.swift touches).
set -eu
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT
node -e 'const p=require(process.argv[1]);require("fs").writeFileSync(process.argv[2],p.compositionTableSwift(process.argv[3]))' \
  "$ROOT/plugins/withNotificationServiceExtension.js" "$OUT/WakeCompositionTable.swift" "$ROOT"
swiftc -o "$OUT/ios-nse-peek" \
  "$ROOT/native/ios-nse/WakeComposer.swift" \
  "$ROOT/native/ios-nse/DepositTeller.swift" \
  "$ROOT/native/ios-nse/DepositTelling.swift" \
  "$ROOT/native/ios-nse/MailboxPeek.swift" \
  "$ROOT/native/ios-nse/PeekShare.swift" \
  "$OUT/WakeCompositionTable.swift" \
  "$ROOT/modules/anchat-notify/ios/NotificationDirectory.swift" \
  "$ROOT/modules/anchat-notify/ios/NotificationDirectoryStore.swift" \
  "$ROOT/modules/anchat-notify/ios/PeekShareStore.swift" \
  "$ROOT/modules/anchat-notify/ios/LogTag.swift" \
  "$ROOT/tests/harness/ios-nse-peek/main.swift"
"$OUT/ios-nse-peek" "$ROOT"
