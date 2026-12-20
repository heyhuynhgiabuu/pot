// NSWindowController composing Pot's WKWebView, WindowState machine, HostBridge, and native cover overlay.
import AppKit
import Foundation
import PotCore
import WebKit

@MainActor
public final class PotWindowController: NSWindowController, NSWindowDelegate {
	public var onClose: ((PotWindowController) -> Void)?
	public var onAppearanceChange: ((HostAppearance) -> Void)?
	public var onBadgeChange: ((Int) -> Void)?
	public var onOpenInNewWindow: ((URL) -> Void)?
	public var onOpenLog: (() -> Void)?

	private unowned let daemon: LocalPotDaemon
	private let webView: WKWebView
	private let navigation = PageNavigation()
	private let uiDelegates = PotWebViewDelegates()
	private let bridge = HostBridge()
	private let cover = WindowCoverView(frame: .zero)
	private var state = WindowState(phase: .connecting)
	private var escapeTimer: Timer?
	private var showEscapeActions = false
	private var signInTask: Task<Void, Never>?
	private var pendingInitialURL: URL?

	public init(daemon: LocalPotDaemon, initialURL: URL? = nil) {
		self.daemon = daemon

		let config = WKWebViewConfiguration()
		config.websiteDataStore = .default()
		config.applicationNameForUserAgent = "PotMac/1.0"
		config.preferences.isElementFullscreenEnabled = true
		config.mediaTypesRequiringUserActionForPlayback = []
		let webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 1120, height: 760), configuration: config)
		webView.allowsBackForwardNavigationGestures = true
		self.webView = webView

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

		super.init(window: window)
		window.delegate = self

		let container = NSView(frame: window.contentView?.bounds ?? .zero)
		container.autoresizingMask = [.width, .height]
		webView.frame = container.bounds
		webView.autoresizingMask = [.width, .height]
		cover.frame = container.bounds
		cover.autoresizingMask = [.width, .height]
		container.addSubview(webView)
		container.addSubview(cover)
		window.contentView = container

		navigation.downloadDelegate = uiDelegates
		webView.navigationDelegate = navigation
		webView.uiDelegate = uiDelegates

		wireCallbacks()
		bridge.attach(to: webView)

		if let initialURL {
			if case .running(let info) = daemon.status {
				applyOrigin(from: info.url)
				let sameOrigin = PotServerInfo.hasSameCanonicalOrigin(initialURL, info.url)
				let target = sameOrigin ? initialURL : info.url
				state = WindowState(phase: .loading, serverURL: info.url)
				syncCover()
				webView.load(URLRequest(url: target))
			} else {
				pendingInitialURL = initialURL
				syncDaemonStatus(daemon.status)
			}
		} else {
			syncDaemonStatus(daemon.status)
		}
	}

	required init?(coder: NSCoder) {
		fatalError("init(coder:) has not been implemented")
	}

	/// Current Pot URL shown in the WebView, if loaded.
	public var currentURL: URL? {
		webView.url ?? state.serverURL
	}

	/// Reflect updates from `LocalPotDaemon`.
	public func syncDaemonStatus(_ status: LocalPotStatus) {
		switch status {
		case .running(let info):
			applyOrigin(from: info.url)
			if let pending = pendingInitialURL,
				PotServerInfo.hasSameCanonicalOrigin(pending, info.url)
			{
				pendingInitialURL = nil
				state = WindowState(phase: .loading, serverURL: info.url)
				syncCover()
				webView.load(URLRequest(url: pending))
			} else {
				pendingInitialURL = nil
				applyEffects(state.handle(.serverOnline(info.url)))
			}
		case .starting:
			if state.phase != .ready {
				state = WindowState(phase: .starting, serverURL: state.serverURL)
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

	public func windowWillClose(_ notification: Notification) {
		escapeTimer?.invalidate()
		escapeTimer = nil
		signInTask?.cancel()
		signInTask = nil
		bridge.detach()
		onClose?(self)
	}

	private func wireCallbacks() {
		navigation.onSignedOut = { [weak self] in
			guard let self else { return }
			self.applyEffects(self.state.handle(.pageSignedOut))
		}
		navigation.onFinished = { [weak self] in
			guard let self else { return }
			self.applyEffects(self.state.handle(.navigationFinished))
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

	private func applyEffects(_ effects: [WindowEffect]) {
		for effect in effects {
			switch effect {
			case .startDaemon:
				daemon.start()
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
		signInTask?.cancel()
		signInTask = Task { @MainActor [weak self] in
			guard let self else { return }
			do {
				let signInURL = try await self.daemon.mintSignInURL(for: serverURL)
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
		cover.apply(phase: phase, showEscapeActions: showEscapeActions)
		webView.setAccessibilityHidden(phase != .ready)
	}

	private func scheduleEscapeTimer() {
		guard escapeTimer == nil, !showEscapeActions else { return }
		let timer = Timer.scheduledTimer(withTimeInterval: 8.0, repeats: false) { [weak self] _ in
			Task { @MainActor [weak self] in
				guard let self else { return }
				let phase = self.state.phase
				guard phase == .loading || phase == .signingIn || phase == .connecting else { return }
				self.showEscapeActions = true
				self.cover.apply(phase: phase, showEscapeActions: true)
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
