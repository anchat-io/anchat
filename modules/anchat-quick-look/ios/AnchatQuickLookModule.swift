import ExpoModulesCore
import QuickLook
import UIKit

/**
 * AnchatQuickLookModule — Expo bridge for native iOS document preview.
 *
 * Exposes `preview(uri)` to JS, which presents a `QLPreviewController` for a
 * local file URL. This is the system's own inline preview:
 * PDFs, Office docs, images, text, archives, etc. render natively with a
 * built-in share button, no app-switch.
 *
 * The file MUST already be decrypted to a local path with the correct
 * extension (QuickLook infers the UTI from the path extension). The JS side
 * (DocumentBubble) downloads + decrypts + names the file before calling this.
 *
 * The promise resolves when the preview is DISMISSED: the file it
 * shows is a decrypted copy that exists only while it is shown, and the JS side
 * deletes it when this resolves. It rejects if the URL is invalid / missing /
 * unsupported / there is no view controller to present from.
 *
 * `protect(path)` gives a file or directory iOS's strictest data-protection
 * class (NSFileProtectionComplete): unreadable while the device is locked. The
 * decrypted copies in the app's `plain/` directory carry it.
 */
public final class AnchatQuickLookModule: Module {
  // Held for the lifetime of the presented controller (QLPreviewController only
  // keeps a weak reference to its data source).
  private var dataSource: PreviewDataSource?
  private var protectedDataObserver: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("AnchatQuickLook")

    // Whether files of class `complete` can be written and read now: a ring wakes the app on a locked phone, and a decrypted copy cannot
    // be made in `plain/` until the first unlock after that. The JS side waits for
    // this, never reads the refusal as a broken file.
    Events("protectedDataAvailable")

    OnStartObserving("protectedDataAvailable") {
      self.protectedDataObserver = NotificationCenter.default.addObserver(
        forName: UIApplication.protectedDataDidBecomeAvailableNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        self?.sendEvent("protectedDataAvailable", [:])
      }
    }

    OnStopObserving("protectedDataAvailable") {
      if let observer = self.protectedDataObserver {
        NotificationCenter.default.removeObserver(observer)
        self.protectedDataObserver = nil
      }
    }

    AsyncFunction("isProtectedDataAvailable") { (promise: Promise) in
      DispatchQueue.main.async {
        promise.resolve(UIApplication.shared.isProtectedDataAvailable)
      }
    }

    AsyncFunction("preview") { (uri: String, promise: Promise) in
      DispatchQueue.main.async {
        guard let url = Self.fileURL(from: uri) else {
          promise.reject("E_QL_URL", "Invalid file URL: \(uri)")
          return
        }
        guard FileManager.default.fileExists(atPath: url.path) else {
          promise.reject("E_QL_NOTFOUND", "File does not exist: \(url.path)")
          return
        }
        guard QLPreviewController.canPreview(url as QLPreviewItem) else {
          promise.reject("E_QL_UNSUPPORTED", "QuickLook cannot preview this file type")
          return
        }
        guard let presenter = Self.topViewController() else {
          promise.reject("E_QL_NO_VC", "No view controller available to present from")
          return
        }

        let ds = PreviewDataSource(url: url)
        // Resolved when the user closes the preview, not when it appears: the
        // caller deletes the decrypted copy at that moment.
        ds.onDismiss = { [weak self] in
          self?.dataSource = nil
          promise.resolve(nil)
        }
        self.dataSource = ds

        let controller = QLPreviewController()
        controller.dataSource = ds
        controller.delegate = ds
        controller.modalPresentationStyle = .pageSheet

        presenter.present(controller, animated: true)
      }
    }

    // Data protection class `complete` on a file or a directory (new files made
    // inside a protected directory inherit it; the JS side also protects each
    // file it writes). Rejects when iOS refuses: a decrypted copy that could not
    // be protected must not be shown.
    AsyncFunction("protect") { (uri: String, promise: Promise) in
      guard let url = Self.fileURL(from: uri), FileManager.default.fileExists(atPath: url.path) else {
        promise.reject("E_QL_NOTFOUND", "Nothing to protect at: \(uri)")
        return
      }
      do {
        try FileManager.default.setAttributes(
          [.protectionKey: FileProtectionType.complete],
          ofItemAtPath: url.path
        )
        promise.resolve(nil)
      } catch {
        promise.reject("E_QL_PROTECT", error.localizedDescription)
      }
    }

    // Generate a thumbnail (first page / representative image) for a local file
    // — PDFs, Office docs, images, etc. — and return it as base64 PNG, written
    // nowhere (it used to land in the temporary directory as a
    // plaintext rendering of the document). Resolves null when no representation
    // is available (callers then fall back to a type icon).
    AsyncFunction("thumbnail") { (uri: String, maxPixel: Double, promise: Promise) in
      guard let url = Self.fileURL(from: uri), FileManager.default.fileExists(atPath: url.path) else {
        promise.reject("E_QL_NOTFOUND", "File does not exist for thumbnail: \(uri)")
        return
      }
      let side = maxPixel > 0 ? maxPixel : 240
      let request = QLThumbnailGenerator.Request(
        fileAt: url,
        size: CGSize(width: side, height: side),
        scale: UIScreen.main.scale,
        representationTypes: .thumbnail
      )
      QLThumbnailGenerator.shared.generateBestRepresentation(for: request) { (representation, error) in
        guard let representation = representation else {
          // No thumbnail available (e.g. plain .zip) — not an error, resolve null.
          promise.resolve(nil)
          return
        }
        guard let data = representation.uiImage.pngData() else {
          promise.reject("E_QL_PNG", "Failed to encode thumbnail PNG")
          return
        }
        promise.resolve(data.base64EncodedString())
      }
    }
  }

  private static func fileURL(from uri: String) -> URL? {
    if uri.hasPrefix("file://") {
      return URL(string: uri)
    }
    return URL(fileURLWithPath: uri)
  }

  private static func topViewController() -> UIViewController? {
    let windowScenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let keyWindow = windowScenes
      .flatMap { $0.windows }
      .first { $0.isKeyWindow } ?? windowScenes.first?.windows.first
    var top = keyWindow?.rootViewController
    while let presented = top?.presentedViewController {
      top = presented
    }
    return top
  }
}

private final class PreviewDataSource: NSObject, QLPreviewControllerDataSource, QLPreviewControllerDelegate {
  private let url: URL
  var onDismiss: (() -> Void)?

  init(url: URL) {
    self.url = url
  }

  func previewControllerDidDismiss(_ controller: QLPreviewController) {
    onDismiss?()
    onDismiss = nil
  }

  func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }

  func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
    return url as QLPreviewItem
  }
}
