// WKNavigationDelegate keeping navigation pinned to Pot's origin, routing external links to the system browser,
// detecting HTTP 401 responses on `/` so the window triggers automatic one-time sign-in, and telling the window when a
// finished main-frame document is not the web UI (PDF, text, image).
import AppKit
import Foundation
import PotCore
import WebKit

/// Pure decision returned for a `WKNavigationResponse` (unit-tested headlessly in `PotKitTests`).
public enum NavigationResponseDecision: Sendable, Equatable {
	case allow
	case download
	case cancelAndNotifySignedOut
	case allowAndNotifySignedOut
}

@MainActor
public final class PageNavigation: NSObject, WKNavigationDelegate {
	public var allowedOrigin: String?
	public var autoSignInEnabled: Bool = true
	public weak var downloadDelegate: (any WKDownloadDelegate)?
	public var onSignedOut: (() -> Void)?
	public var onFinished: ((_ isNonUIDocument: Bool) -> Void)?
	public var onFailed: ((String) -> Void)?
	public var onCrashed: (() -> Void)?
	private var showingNonUIDocument = false

	/// Evaluate how to handle a navigation response without touching WebKit objects.
	nonisolated public static func responsePolicy(
		canShowMIMEType: Bool,
		statusCode: Int?,
		url: URL?,
		isMainFrame: Bool,
		allowedOrigin: String?,
		autoSignInEnabled: Bool
	) -> NavigationResponseDecision {
		if !canShowMIMEType {
			return .download
		}
		if statusCode == 401,
			isMainFrame,
			let url,
			let allowedOrigin,
			PotServerInfo.canonicalOrigin(of: url) == allowedOrigin
		{
			let isRoot = url.path == "/" || url.path.isEmpty
			if autoSignInEnabled && isRoot {
				return .cancelAndNotifySignedOut
			}
			if !autoSignInEnabled && (isRoot || url.path == "/signin") {
				return .allowAndNotifySignedOut
			}
		}
		return .allow
	}

	/// True for a document from Pot's origin that is not HTML, so no web UI will ever signal `ready` for it.
	nonisolated public static func isNonUIDocument(
		decision: NavigationResponseDecision,
		statusCode: Int?,
		url: URL?,
		mimeType: String?,
		allowedOrigin: String?
	) -> Bool {
		guard decision == .allow,
			let statusCode, (200..<300).contains(statusCode),
			let url,
			let allowedOrigin,
			PotServerInfo.canonicalOrigin(of: url) == allowedOrigin,
			let mimeType = mimeType?.lowercased(), !mimeType.isEmpty
		else {
			return false
		}
		return mimeType != "text/html" && mimeType != "application/xhtml+xml"
	}

	/// Forget the previous main-frame document when a new main-frame navigation starts.
	public func navigationStarted() {
		showingNonUIDocument = false
	}

	/// Remember what a main-frame response is about to show; subframe responses are ignored.
	public func recordResponse(
		decision: NavigationResponseDecision,
		statusCode: Int?,
		url: URL?,
		mimeType: String?,
		isMainFrame: Bool
	) {
		guard isMainFrame else { return }
		showingNonUIDocument = Self.isNonUIDocument(
			decision: decision,
			statusCode: statusCode,
			url: url,
			mimeType: mimeType,
			allowedOrigin: allowedOrigin
		)
	}

	/// Report the finished main-frame navigation together with its document kind.
	public func navigationFinished() {
		onFinished?(showingNonUIDocument)
	}

	private func isSameOrigin(_ url: URL) -> Bool {
		guard let allowedOrigin else { return false }
		return PotServerInfo.canonicalOrigin(of: url) == allowedOrigin
	}

	public func webView(
		_ webView: WKWebView,
		decidePolicyFor navigationAction: WKNavigationAction,
		decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
	) {
		guard let url = navigationAction.request.url else {
			decisionHandler(.cancel)
			return
		}
		let scheme = url.scheme?.lowercased() ?? ""
		if scheme == "about" {
			decisionHandler(.allow)
			return
		}
		if isSameOrigin(url) {
			decisionHandler(navigationAction.shouldPerformDownload ? .download : .allow)
			return
		}
		if (scheme == "http" || scheme == "https" || scheme == "mailto") && navigationAction.targetFrame?.isMainFrame != false {
			NSWorkspace.shared.open(url)
		}
		decisionHandler(.cancel)
	}

	public func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
		download.delegate = downloadDelegate
	}

	public func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
		download.delegate = downloadDelegate
	}

	public func webView(
		_ webView: WKWebView,
		decidePolicyFor navigationResponse: WKNavigationResponse,
		decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void
	) {
		let http = navigationResponse.response as? HTTPURLResponse
		let decision = Self.responsePolicy(
			canShowMIMEType: navigationResponse.canShowMIMEType,
			statusCode: http?.statusCode,
			url: http?.url,
			isMainFrame: navigationResponse.isForMainFrame,
			allowedOrigin: allowedOrigin,
			autoSignInEnabled: autoSignInEnabled
		)
		recordResponse(
			decision: decision,
			statusCode: http?.statusCode,
			url: http?.url,
			mimeType: navigationResponse.response.mimeType,
			isMainFrame: navigationResponse.isForMainFrame
		)
		switch decision {
		case .allow:
			decisionHandler(.allow)
		case .download:
			decisionHandler(.download)
		case .cancelAndNotifySignedOut:
			decisionHandler(.cancel)
			onSignedOut?()
		case .allowAndNotifySignedOut:
			decisionHandler(.allow)
			onSignedOut?()
		}
	}

	public func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
		navigationStarted()
	}

	public func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
		navigationFinished()
	}

	public func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
		let nsError = error as NSError
		if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
			return
		}
		onFailed?(error.localizedDescription)
	}

	public func webView(
		_ webView: WKWebView,
		didFailProvisionalNavigation navigation: WKNavigation!,
		withError error: any Error
	) {
		let nsError = error as NSError
		if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
			return
		}
		if nsError.domain == "WebKitErrorDomain" && nsError.code == 102 {
			// Frame load interrupted by policy change (e.g., 401 sign-in handoff or external link).
			return
		}
		onFailed?(error.localizedDescription)
	}

	public func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
		onCrashed?()
	}
}
