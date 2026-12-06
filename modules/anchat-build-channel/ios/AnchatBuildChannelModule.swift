import ExpoModulesCore

// The distribution channel this build was prebuilt for: the Info.plist key
// `AnChatChannel` that plugins/withChannel.js writes. The JS side compares it
// with the channel of the bundle Metro serves and refuses to run on a mismatch
// (src/infrastructure/buildChannel). Nil when the key is absent: a project
// prebuilt before channels existed, which the JS side refuses by name too.
public final class AnchatBuildChannelModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AnchatBuildChannel")

    Function("channel") { () -> String? in
      Bundle.main.object(forInfoDictionaryKey: "AnChatChannel") as? String
    }
  }
}
