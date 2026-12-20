// WKNavigationDelegate keeping navigation pinned to Pot's origin, routing external links to the system browser,
// and detecting HTTP 401 responses on `/` so the window triggers automatic one-time sign-in.
import AppKit
import Foundation
import PotCore
import WebKit

@MainActor
public final class PageNavigation: NSObject, WKNavigationDelegate {
	public var allowedOrigin: String?
	public weak var downloadDelegate: (any WKDownloadDelegate)?
	public var onSignedOut: (() -> Void)?
	public var onFinished: (() -> Void)?
	public var onFailed: ((String) -> Void)?
	public var onCrashed: (() -> Void)?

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
		if navigationResponse.canShowMIMEType == false {
			decisionHandler(.download)
			return
		}
		if let http = navigationResponse.response as? HTTPURLResponse,
			navigationResponse.isForMainFrame,
			http.statusCode == 401,
			let url = http.url,
			isSameOrigin(url),
			url.path == "/"
		{
			decisionHandler(.cancel)
			onSignedOut?()
			return
		}
		decisionHandler(.allow)
	}

	public func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
		onFinished?()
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
