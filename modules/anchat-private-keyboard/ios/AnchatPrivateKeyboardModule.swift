import ExpoModulesCore
import UIKit
import UniformTypeIdentifiers

// The "Keyboard suggestions" setting on iPhone: the one place it is
// stored, beside Android's SharedPreferences (KeyboardPrivacy.kt), reached by the
// same two functions. iOS has no per-field "do not learn" flag, so the setting
// only decides the autocorrect and spell-check props of the shared text input in
// JS (src/ui/PrivateTextInput); nothing native reads it. Third-party keyboards
// are refused in the AppDelegate whatever it says (plugins/withPrivateKeyboard.js).
//
// OFF until the owner turns it on. UserDefaults.set cannot fail and is visible to
// the next read at once, so there is no "not stored" outcome to report here.
//
// And the sensitive clipboard: a copied message's text goes on
// the pasteboard local to this device (`.localOnly`: never on Universal
// Clipboard) and ends at `expirationDate`, which iOS applies even while the app
// is suspended (12 h for a message, 60 s for the recovery words).
public final class AnchatPrivateKeyboardModule: Module {
  private static let suggestionsAllowedKey = "anchat.keyboard_privacy.suggestions_allowed"

  public func definition() -> ModuleDefinition {
    Name("AnchatPrivateKeyboard")

    Function("areSuggestionsAllowed") { () -> Bool in
      return UserDefaults.standard.bool(forKey: AnchatPrivateKeyboardModule.suggestionsAllowedKey)
    }

    Function("setSuggestionsAllowed") { (allowed: Bool) in
      UserDefaults.standard.set(allowed, forKey: AnchatPrivateKeyboardModule.suggestionsAllowedKey)
    }

    AsyncFunction("setSensitiveString") { (text: String, expiresInMs: Double) throws in
      guard expiresInMs.isFinite, expiresInMs > 0 else {
        throw InvalidClipboardExpiryException(expiresInMs)
      }
      UIPasteboard.general.setItems(
        [[UTType.utf8PlainText.identifier: text]],
        options: [
          .localOnly: true,
          .expirationDate: Date(timeIntervalSinceNow: expiresInMs / 1000),
        ]
      )
    }.runOnQueue(.main)
  }
}

final class InvalidClipboardExpiryException: GenericException<Double> {
  override var reason: String {
    "setSensitiveString: expiresInMs must be a positive number, got \(param)"
  }
}
