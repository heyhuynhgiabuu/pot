// WKWebView UI and download delegates: file picker, mic/camera permission for Pot's origin, JS dialogs,
// target="_blank" routing, and non-colliding downloads into ~/Downloads.
import AppKit
import Foundation
import PotCore
import WebKit

@MainActor
public final class PotWebViewDelegates: NSObject, WKUIDelegate, WKDownloadDelegate {
	public var allowedOrigin: String?
	public var onOpenInNewWindow: ((URL) -> Void)?

	private func isSameOrigin(_ url: URL) -> Bool {
		guard let allowedOrigin else { return false }
		return PotServerInfo.canonicalOrigin(of: url) == allowedOrigin
	}

	public func webView(
		_ webView: WKWebView,
		createWebViewWith configuration: WKWebViewConfiguration,
		for navigationAction: WKNavigationAction,
		windowFeatures: WKWindowFeatures
	) -> WKWebView? {
		guard let url = navigationAction.request.url else { return nil }
		if isSameOrigin(url) {
			if let onOpenInNewWindow {
				onOpenInNewWindow(url)
			} else {
				webView.load(URLRequest(url: url))
			}
			return nil
		}
		let scheme = url.scheme?.lowercased() ?? ""
		if scheme == "http" || scheme == "https" || scheme == "mailto" {
			NSWorkspace.shared.open(url)
		}
		return nil
	}

	public func webView(
		_ webView: WKWebView,
		requestMediaCapturePermissionFor origin: WKSecurityOrigin,
		initiatedByFrame frame: WKFrameInfo,
		type: WKMediaCaptureType,
		decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void
	) {
		guard frame.isMainFrame,
			let allowedOrigin,
			let originString = PotServerInfo.canonicalOrigin(
				scheme: origin.protocol,
				host: origin.host,
				port: origin.port
			),
			originString == allowedOrigin
		else {
			decisionHandler(.deny)
			return
		}
		decisionHandler(.grant)
	}

	public func webView(
		_ webView: WKWebView,
		runOpenPanelWith parameters: WKOpenPanelParameters,
		initiatedByFrame frame: WKFrameInfo,
		completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void
	) {
		let panel = NSOpenPanel()
		panel.allowsMultipleSelection = parameters.allowsMultipleSelection
		panel.canChooseDirectories = parameters.allowsDirectories
		panel.canChooseFiles = true
		if let window = webView.window {
			panel.beginSheetModal(for: window) { response in
				completionHandler(response == .OK ? panel.urls : nil)
			}
		} else {
			let response = panel.runModal()
			completionHandler(response == .OK ? panel.urls : nil)
		}
	}

	public func webView(
		_ webView: WKWebView,
		runJavaScriptAlertPanelWithMessage message: String,
		initiatedByFrame frame: WKFrameInfo,
		completionHandler: @escaping @MainActor @Sendable () -> Void
	) {
		let alert = NSAlert()
		alert.messageText = "Pot"
		alert.informativeText = message
		alert.addButton(withTitle: "OK")
		if let window = webView.window {
			alert.beginSheetModal(for: window) { _ in completionHandler() }
		} else {
			alert.runModal()
			completionHandler()
		}
	}

	public func webView(
		_ webView: WKWebView,
		runJavaScriptConfirmPanelWithMessage message: String,
		initiatedByFrame frame: WKFrameInfo,
		completionHandler: @escaping @MainActor @Sendable (Bool) -> Void
	) {
		let alert = NSAlert()
		alert.messageText = "Pot"
		alert.informativeText = message
		alert.addButton(withTitle: "OK")
		alert.addButton(withTitle: "Cancel")
		if let window = webView.window {
			alert.beginSheetModal(for: window) { response in
				completionHandler(response == .alertFirstButtonReturn)
			}
		} else {
			completionHandler(alert.runModal() == .alertFirstButtonReturn)
		}
	}

	public func download(
		_ download: WKDownload,
		decideDestinationUsing response: URLResponse,
		suggestedFilename: String,
		completionHandler: @escaping @MainActor @Sendable (URL?) -> Void
	) {
		let downloads = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
			?? FileManager.default.homeDirectoryForCurrentUser.appending(path: "Downloads", directoryHint: .isDirectory)
		completionHandler(Self.sanitizedDestinationURL(in: downloads, suggestedFilename: suggestedFilename))
	}

	/// Resolve a safe, non-colliding download path strictly inside `directory`.
	nonisolated public static func sanitizedDestinationURL(
		in directory: URL,
		suggestedFilename: String,
		fileManager: FileManager = .default
	) -> URL? {
		let parent = directory.standardizedFileURL
		let rawBase = (suggestedFilename as NSString).lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
		let baseName = (rawBase.isEmpty || rawBase == "." || rawBase == ".." || rawBase == "/") ? "download" : rawBase
		let destination = uniqueDestinationURL(in: parent, filename: baseName, fileManager: fileManager).standardizedFileURL
		guard destination.deletingLastPathComponent().path == parent.path else {
			return nil
		}
		return destination
	}

	nonisolated private static func uniqueDestinationURL(in directory: URL, filename: String, fileManager: FileManager) -> URL {
		let candidate = directory.appending(path: filename)
		if !fileManager.fileExists(atPath: candidate.path) {
			return candidate
		}
		let ext = (filename as NSString).pathExtension
		let stem = (filename as NSString).deletingPathExtension
		for index in 1...999 {
			let nextName = ext.isEmpty ? "\(stem) (\(index))" : "\(stem) (\(index)).\(ext)"
			let next = directory.appending(path: nextName)
			if !fileManager.fileExists(atPath: next.path) {
				return next
			}
		}
		return directory.appending(path: "\(UUID().uuidString)-\(filename)")
	}
}
