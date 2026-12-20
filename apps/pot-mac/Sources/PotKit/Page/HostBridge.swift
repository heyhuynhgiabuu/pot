// Weak-proxy WKScriptMessageHandler bridge for `potHost` (v1) preventing WKUserContentController retain cycles.
import Foundation
import PotCore
import WebKit

private final class WeakScriptMessageProxy: NSObject, WKScriptMessageHandler {
	weak var target: HostBridge?

	init(target: HostBridge) {
		self.target = target
	}

	func userContentController(
		_ userContentController: WKUserContentController,
		didReceive message: WKScriptMessage
	) {
		let body = message.body
		let isMainFrame = message.frameInfo.isMainFrame
		let origin = message.frameInfo.securityOrigin
		let originString = PotServerInfo.canonicalOrigin(
			scheme: origin.protocol,
			host: origin.host,
			port: origin.port
		) ?? ""
		let target = self.target
		MainActor.assumeIsolated {
			target?.receive(body, isMainFrame: isMainFrame, origin: originString)
		}
	}
}

@MainActor
public final class HostBridge {
	public var allowedOrigin: String?
	public var onMessage: ((PageMessage) -> Void)?
	private weak var contentController: WKUserContentController?
	private weak var webView: WKWebView?

	public init() {}

	/// Register the `potHost` script message handler on `webView` using a weak proxy.
	public func attach(to webView: WKWebView) {
		detach()
		self.webView = webView
		let controller = webView.configuration.userContentController
		self.contentController = controller
		controller.add(WeakScriptMessageProxy(target: self), name: HostBridgeWire.handlerName)
	}

	/// Remove the handler cleanly when tearing down a window.
	public func detach() {
		contentController?.removeScriptMessageHandler(forName: HostBridgeWire.handlerName)
		contentController = nil
		webView = nil
	}

	/// Send a validated host message to the loaded Pot page via `CustomEvent("pot-host", { detail })`.
	public func send(_ message: HostMessage) {
		guard let webView, let json = HostBridgeWire.encodeHostMessageJSON(message) else { return }
		let js = "window.dispatchEvent(new CustomEvent(\"\(HostBridgeWire.eventName)\",{detail:\(json)}));"
		webView.evaluateJavaScript(js) { _, _ in }
	}

	fileprivate func receive(_ body: Any, isMainFrame: Bool, origin: String) {
		guard isMainFrame, let allowedOrigin, origin == allowedOrigin else { return }
		guard let decoded = HostBridgeWire.decodePageMessage(body) else { return }
		onMessage?(decoded)
	}
}
