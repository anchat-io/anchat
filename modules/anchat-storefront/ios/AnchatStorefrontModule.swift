import ExpoModulesCore
import StoreKit

// Exposes the App Store STOREFRONT country (ISO-3166-1 alpha-3, e.g. "USA") of the
// signed-in Apple Account to JS. Used for App Store compliance gating: an external
// "subscribe on the web" link/CTA is permitted ONLY on the US storefront (Apple
// App Store Review Guideline 3.1.1(a)). Reads the StoreKit storefront — NOT device
// locale, region, or IP (those don't match the account's storefront). Returns nil
// when the storefront can't be read, so the JS side fails closed (no link).
public final class AnchatStorefrontModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AnchatStorefront")

    AsyncFunction("getStorefrontCountry") { (promise: Promise) in
      // StoreKit 2 (iOS 15+; the app floors at iOS 18). `Storefront.current` is the
      // account's storefront and needs no IAP products configured.
      Task {
        let storefront = await Storefront.current
        promise.resolve(storefront?.countryCode)
      }
    }
  }
}
