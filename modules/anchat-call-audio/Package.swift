// swift-tools-version:5.9
//
// The call ledger's own tests, on the Mac: `pnpm call-audio:ledger:test` (part of
// `pnpm verify`), or `swift test` in this directory.
// Only the Foundation-only ledger is built here; the rest of the module needs
// the app (WebRTC, Expo) and is built by CocoaPods.

import PackageDescription

let package = Package(
  name: "AnchatCallLedger",
  platforms: [.macOS(.v13)],
  targets: [
    .target(
      name: "CallLedger",
      path: "ios",
      // The rest of the module is the app's (CocoaPods): only the ledger is built here.
      exclude: [
        "AnchatCallAudio.podspec",
        "AnchatCallAudioAppDelegateSubscriber.swift",
        "AnchatCallAudioModule.swift",
        "CallAudioSession.swift",
        "Resources",
      ],
      sources: ["CallLedger.swift"]
    ),
    .testTarget(
      name: "CallLedgerTests",
      dependencies: ["CallLedger"],
      path: "ledger-tests"
    ),
  ]
)
