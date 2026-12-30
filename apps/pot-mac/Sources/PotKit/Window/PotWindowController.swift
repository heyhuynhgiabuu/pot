// NSWindowController composing Pot's WKWebView, WindowState machine, HostBridge, and native cover overlay.
// Supports both Local (auto-sign-in via callbacks) and Remote HTTPS servers without holding a LocalPotDaemon.
import AppKit
import Foundation
import PotCore
import WebKit

@MainActor
public final class PotWindowController: NSWindowController, NSWindowDelegate {
	public var onClose: ((PotWindowController) -> Void)?
	public var onBecomeMain: ((PotWindowController) -> Void)?
	public var onAppearanceChange: ((HostAppearance) -> Void)?
	public var onBadgeChange: ((Int) -> Void)?
	public var onOpenInNewWindow: ((URL) -> Void)?
	public var onOpenLog: (() -> Void)?
	public var onStartDaemon: (() -> Void)?
	public var onMintSignInURL: ((URL) async throws -> URL)?
	public var onConnectServer: (() -> Void)?

	private let container: NSView
	private var webView: WKWebView
	private let navigation = PageNavigation()
	private let uiDelegates = PotWebViewDelegates()
	private let bridge = HostBridge()
	private let cover = WindowCoverView(frame: .zero)
	private var state: WindowState
	private var escapeTimer: Timer?
	private var showEscapeActions = false
	private var signInTask: Task<Void, Never>?
	private var pendingInitialURL: URL?

	public init(
		target: ServerTarget,
		initialLocalStatus: LocalPotStatus? = nil,
		initialURL: URL? = nil,
		oneTimeSignInURL: URL? = nil,
		failureMessage: String? = nil,
		failureMode: WindowMode? = nil
	) {
		let initialMode = failureMode ?? target.mode
		self.state = WindowState(phase: .connecting, mode: initialMode)

		let initialWebView = Self.makeWebView()
		self.webView = initialWebView

		let window = NSWindow(
			contentRect: NSRect(x: 0, y: 0, width: 1120, height: 760),
			styleMask: [.titled, .closable, .miniaturizable, .resizable],
			backing: .buffered,
			defer: false
		)
		window.title = "Pot"
		window.minSize = NSSize(width: 480, height: 480)
		window.setFrameAutosaveName("PotMainWindow")
		window.center()

		let container = NSView(frame: window.contentView?.bounds ?? .zero)
		container.autoresizingMask = [.width, .height]
		self.container = container

		super.init(window: window)
		window.delegate = self

		initialWebView.frame = container.bounds
		initialWebView.autoresizingMask = [.width, .height]
		cover.frame = container.bounds
		cover.autoresizingMask = [.width, .height]
		container.addSubview(initialWebView)
		container.addSubview(cover)
		window.contentView = container

		navigation.downloadDelegate = uiDelegates
		initialWebView.navigationDelegate = navigation
		initialWebView.uiDelegate = uiDelegates

		wireCallbacks()
		bridge.attach(to: initialWebView)

		if let failureMessage {
			applyFailure(message: failureMessage, mode: initialMode, origin: target.remoteOrigin)
		} else {
			applyTarget(
				target,
				localStatus: initialLocalStatus,
				initialURL: initialURL,
				oneTimeSignInURL: oneTimeSignInURL,
				resetView: false
			)
		}
	}

	required init?(coder: NSCoder) {
		fatalError("init(coder:) has not been implemented")
	}

	/// Canonical URL safe for menus and browser handoff (never exposes `/signin?token=...` or query strings).
	public var currentURL: URL? {
		RemoteServer.safeDisplayURL(webViewURL: webView.url, canonicalOrigin: state.serverURL)
	}

	/// Switch this window cleanly to a new Local/Remote target, wiping history and prior-origin bridge state.
	public func switchTarget(
		_ target: ServerTarget,
		localStatus: LocalPotStatus? = nil,
		oneTimeSignInURL: URL? = nil,
		failureMessage: String? = nil,
		failureMode: WindowMode? = nil
	) {
		if let failureMessage {
			resetWebView()
			applyFailure(message: failureMessage, mode: failureMode ?? target.mode, origin: target.remoteOrigin)
			return
		}
		applyTarget(
			target,
			localStatus: localStatus,
			initialURL: nil,
			oneTimeSignInURL: oneTimeSignInURL,
			resetView: true
		)
	}

	/// Reflect updates from `LocalPotDaemon` (ignored while targeting a remote server).
	public func syncDaemonStatus(_ status: LocalPotStatus) {
		guard state.mode == .local else { return }
		switch status {
		case .running(let info):
			applyOrigin(from: info.url)
			if let pending = pendingInitialURL,
				PotServerInfo.hasSameCanonicalOrigin(pending, info.url)
			{
				pendingInitialURL = nil
				applyEffects(state.handle(.connectTarget(mode: .local, origin: info.url, initialURL: pending)))
			} else {
				pendingInitialURL = nil
				applyEffects(state.handle(.serverOnline(info.url)))
			}
		case .starting:
			if state.phase != .ready {
				state = WindowState(phase: .starting, mode: .local, serverURL: state.serverURL)
				syncCover()
			}
		case .stopping:
			applyEffects(state.handle(.serverStopping))
		case .stopped:
			applyEffects(state.handle(.serverOffline))
		case .failed(let message):
			applyEffects(state.handle(.startFailed(message)))
		}
	}

	public func reloadPage() {
		if webView.url != nil, state.phase == .ready {
			webView.reload()
			return
		}
		applyEffects(state.handle(.retryRequested))
	}

	public func zoomIn() {
		webView.pageZoom = min(2.0, webView.pageZoom + 0.1)
	}

	public func zoomOut() {
		webView.pageZoom = max(0.7, webView.pageZoom - 0.1)
	}

	public func resetZoom() {
		webView.pageZoom = 1.0
	}

	public func openTarget(_ target: String) {
		bridge.send(.open(target: target))
	}

	public func windowDidBecomeMain(_ notification: Notification) {
		onBecomeMain?(self)
	}

	public func windowWillClose(_ notification: Notification) {
		escapeTimer?.invalidate()
		escapeTimer = nil
		signInTask?.cancel()
		signInTask = nil
		bridge.detach()
		onClose?(self)
	}

	private static func makeWebView() -> WKWebView {
		let config = WKWebViewConfiguration()
		config.websiteDataStore = .default()
		config.applicationNameForUserAgent = "PotMac/1.0"
		config.preferences.isElementFullscreenEnabled = true
		config.mediaTypesRequiringUserActionForPlayback = []
		let webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 1120, height: 760), configuration: config)
		webView.allowsBackForwardNavigationGestures = true
		return webView
	}

	private func resetWebView() {
		cancelEscapeTimer()
		signInTask?.cancel()
		signInTask = nil
		clearOrigin()
		webView.stopLoading()
		webView.navigationDelegate = nil
		webView.uiDelegate = nil
		bridge.detach()
		webView.removeFromSuperview()

		let replacement = Self.makeWebView()
		replacement.frame = container.bounds
		replacement.autoresizingMask = [.width, .height]
		replacement.navigationDelegate = navigation
		replacement.uiDelegate = uiDelegates
		container.addSubview(replacement, positioned: .below, relativeTo: cover)
		webView = replacement
		bridge.attach(to: replacement)
	}

	private func applyFailure(message: String, mode: WindowMode, origin: URL?) {
		pendingInitialURL = nil
		navigation.autoSignInEnabled = (mode == .local)
		clearOrigin()
		window?.title = "Pot"
		state = WindowState(phase: .failed(message), mode: mode, serverURL: origin)
		syncCover()
	}

	private func applyTarget(
		_ target: ServerTarget,
		localStatus: LocalPotStatus?,
		initialURL: URL?,
		oneTimeSignInURL: URL?,
		resetView: Bool
	) {
		if resetView {
			resetWebView()
		}
		pendingInitialURL = nil
		switch target {
		case .remote(let origin):
			navigation.autoSignInEnabled = false
			applyOrigin(from: origin)
			window?.title = target.displayHost.map { "Pot — \($0)" } ?? "Pot"
			let loadURL = oneTimeSignInURL ?? initialURL
			applyEffects(state.handle(.connectTarget(mode: .remote, origin: origin, initialURL: loadURL)))
		case .local:
			navigation.autoSignInEnabled = true
			window?.title = "Pot"
			state = WindowState(phase: .connecting, mode: .local)
			if let localStatus {
				if case .running(let info) = localStatus, let initialURL {
					applyOrigin(from: info.url)
					applyEffects(state.handle(.connectTarget(mode: .local, origin: info.url, initialURL: initialURL)))
				} else {
					pendingInitialURL = initialURL
					syncDaemonStatus(localStatus)
				}
			} else {
				pendingInitialURL = initialURL
				syncCover()
			}
		}
	}

	private func wireCallbacks() {
		navigation.onSignedOut = { [weak self] in
			guard let self else { return }
			self.applyEffects(self.state.handle(.pageSignedOut))
		}
		navigation.onFinished = { [weak self] isNonUIDocument in
			guard let self else { return }
			self.applyEffects(self.state.handle(.navigationFinished(isNonUIDocument: isNonUIDocument)))
		}
		navigation.onFailed = { [weak self] message in
			guard let self, self.state.phase != .stopped, self.state.phase != .stopping, self.state.phase != .ready else { return }
			self.applyEffects(self.state.handle(.signInFailed(message)))
		}
		navigation.onCrashed = { [weak self] in
			guard let self else { return }
			self.applyEffects(self.state.handle(.pageCrashed))
		}

		uiDelegates.onOpenInNewWindow = { [weak self] url in
			self?.onOpenInNewWindow?(url)
		}

		bridge.onMessage = { [weak self] message in
			guard let self else { return }
			switch message {
			case .hello(let appearance):
				self.onAppearanceChange?(appearance)
			case .appearance(let preference):
				self.onAppearanceChange?(preference)
			case .badge(let count):
				self.onBadgeChange?(count)
			case .ready:
				self.applyEffects(self.state.handle(.bridgeReady))
			}
		}

		cover.onStart = { [weak self] in
			guard let self else { return }
			self.applyEffects(self.state.handle(.startRequested))
		}
		cover.onRetry = { [weak self] in
			guard let self else { return }
			self.applyEffects(self.state.handle(.retryRequested))
		}
		cover.onShowAnyway = { [weak self] in
			guard let self else { return }
			self.applyEffects(self.state.handle(.showAnyway))
		}
		cover.onConnectServer = { [weak self] in
			self?.onConnectServer?()
		}
		cover.onOpenLog = { [weak self] in
			self?.onOpenLog?()
		}
	}

	private func applyOrigin(from url: URL) {
		guard let origin = PotServerInfo.canonicalOrigin(of: url) else { return }
		navigation.allowedOrigin = origin
		uiDelegates.allowedOrigin = origin
		bridge.allowedOrigin = origin
	}

	private func clearOrigin() {
		navigation.allowedOrigin = nil
		uiDelegates.allowedOrigin = nil
		bridge.allowedOrigin = nil
	}

	private func applyEffects(_ effects: [WindowEffect]) {
		for effect in effects {
			switch effect {
			case .startDaemon:
				onStartDaemon?()
			case .requestSignInLink(let serverURL):
				requestSignInLink(for: serverURL)
			case .loadURL(let url):
				webView.load(URLRequest(url: url))
			case .reloadRoot(let serverURL):
				webView.load(URLRequest(url: serverURL))
			case .clearCover:
				cancelEscapeTimer()
			}
		}
		syncCover()
	}

	private func requestSignInLink(for serverURL: URL) {
		guard let onMintSignInURL else {
			applyEffects(state.handle(.signInFailed("Local Pot sign-in is unavailable.")))
			return
		}
		signInTask?.cancel()
		signInTask = Task { @MainActor [weak self] in
			guard let self else { return }
			do {
				let signInURL = try await onMintSignInURL(serverURL)
				if Task.isCancelled { return }
				self.applyEffects(self.state.handle(.signInLinkReady(signInURL)))
			} catch {
				if Task.isCancelled { return }
				self.applyEffects(self.state.handle(.signInFailed(error.localizedDescription)))
			}
		}
	}

	private func syncCover() {
		let phase = state.phase
		if phase != .signingIn {
			signInTask?.cancel()
			signInTask = nil
		}
		if phase == .loading || phase == .signingIn || phase == .connecting {
			scheduleEscapeTimer()
		} else {
			cancelEscapeTimer()
		}
		let canRetry = state.serverURL != nil || state.mode == .local
		cover.apply(phase: phase, mode: state.mode, showEscapeActions: showEscapeActions, canRetry: canRetry)
		webView.setAccessibilityHidden(!phase.isShown)
	}

	private func scheduleEscapeTimer() {
		guard escapeTimer == nil, !showEscapeActions else { return }
		let timer = Timer.scheduledTimer(withTimeInterval: 8.0, repeats: false) { [weak self] _ in
			Task { @MainActor [weak self] in
				guard let self else { return }
				let phase = self.state.phase
				guard phase == .loading || phase == .signingIn || phase == .connecting else { return }
				self.showEscapeActions = true
				let canRetry = self.state.serverURL != nil || self.state.mode == .local
				self.cover.apply(phase: phase, mode: self.state.mode, showEscapeActions: true, canRetry: canRetry)
			}
		}
		escapeTimer = timer
	}

	private func cancelEscapeTimer() {
		escapeTimer?.invalidate()
		escapeTimer = nil
		showEscapeActions = false
	}
}
