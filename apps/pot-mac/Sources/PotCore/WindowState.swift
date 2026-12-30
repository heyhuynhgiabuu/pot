// Deterministic window lifecycle state machine (modeled on upstream apps/p4-mac WindowState.swift).
// Pure value types: returns next state + side effects so every transition is unit-tested without AppKit or WebKit.
import Foundation

/// High-level phase shown by a Pot window and its native cover overlay.
public enum WindowPhase: Sendable, Equatable {
	case stopped
	case starting
	case stopping
	case connecting
	case signingIn
	case awaitingSignIn
	case loading
	case ready
	case failed(String)

	/// True when the WKWebView should be uncovered and interactive.
	public var isShown: Bool {
		self == .ready || self == .awaitingSignIn
	}
}

/// Inputs driving `WindowState`.
public enum WindowEvent: Sendable, Equatable {
	case connectTarget(mode: WindowMode, origin: URL?, initialURL: URL? = nil)
	case serverOnline(URL)
	case serverOffline
	case serverStopping
	case startRequested
	case startFailed(String)
	case signInLinkReady(URL)
	case signInFailed(String)
	case navigationFinished(isNonUIDocument: Bool)
	case bridgeReady
	case pageSignedOut
	case pageCrashed
	case retryRequested
	case showAnyway
}

/// Side effects requested by a transition.
public enum WindowEffect: Sendable, Equatable {
	case startDaemon
	case requestSignInLink(serverURL: URL)
	case loadURL(URL)
	case reloadRoot(serverURL: URL)
	case clearCover
}

/// Pure state container tracking the window's active mode, canonical origin, phase, and crash-recovery budget.
public struct WindowState: Sendable, Equatable {
	public private(set) var phase: WindowPhase
	public private(set) var mode: WindowMode
	/// Canonical server origin (never holds a one-time `/signin?token=` URL).
	public private(set) var serverURL: URL?
	private var crashRecoveriesUsed: Int = 0
	private var authRetriesUsed: Int = 0

	public init(phase: WindowPhase = .connecting, mode: WindowMode = .local, serverURL: URL? = nil) {
		self.phase = phase
		self.mode = mode
		self.serverURL = serverURL
	}

	/// Advance the state machine by `event` and return the ordered effects to execute.
	public mutating func handle(_ event: WindowEvent) -> [WindowEffect] {
		switch event {
		case .connectTarget(let nextMode, let origin, let initialURL):
			mode = nextMode
			authRetriesUsed = 0
			crashRecoveriesUsed = 0
			guard let origin else {
				serverURL = nil
				phase = nextMode == .remote ? .failed("No remote server configured.") : .connecting
				return []
			}
			serverURL = origin
			let validInitial = initialURL.flatMap { candidate in
				PotServerInfo.hasSameCanonicalOrigin(candidate, origin)
					&& candidate.user == nil
					&& candidate.password == nil
					? candidate
					: nil
			}
			phase = .loading
			return [.loadURL(validInitial ?? origin)]

		case .serverOnline(let url):
			guard mode == .local else { return [] }
			if serverURL == url && (phase == .ready || phase == .signingIn || phase == .loading) {
				return []
			}
			serverURL = url
			authRetriesUsed = 0
			crashRecoveriesUsed = 0
			phase = .loading
			return [.loadURL(url)]

		case .serverOffline:
			guard mode == .local else { return [] }
			serverURL = nil
			phase = .stopped
			return []

		case .serverStopping:
			guard mode == .local else { return [] }
			serverURL = nil
			phase = .stopping
			return []

		case .startRequested:
			guard mode == .local else { return [] }
			phase = .starting
			return [.startDaemon]

		case .startFailed(let message):
			guard mode == .local else { return [] }
			phase = .failed(message)
			return []

		case .pageSignedOut:
			if mode == .remote {
				guard serverURL != nil else {
					phase = .failed("No remote server configured.")
					return []
				}
				phase = .awaitingSignIn
				return [.clearCover]
			}
			if phase == .stopping {
				return []
			}
			guard let serverURL else {
				phase = .stopped
				return []
			}
			if authRetriesUsed >= 1 {
				phase = .failed("Could not sign in to Pot automatically. Try again or check server logs.")
				return []
			}
			authRetriesUsed += 1
			phase = .signingIn
			return [.requestSignInLink(serverURL: serverURL)]

		case .signInLinkReady(let signInURL):
			guard mode == .local,
				phase == .signingIn,
				let serverURL,
				PotServerInfo.hasSameCanonicalOrigin(signInURL, serverURL)
			else {
				return []
			}
			phase = .loading
			return [.loadURL(signInURL)]

		case .signInFailed(let message):
			let acceptsFailure = phase == .signingIn || phase == .loading || (mode == .remote && phase == .awaitingSignIn)
			guard acceptsFailure else { return [] }
			phase = .failed(message)
			return []

		case .navigationFinished(let isNonUIDocument):
			// The web UI stays covered until bridgeReady so there is no white/theme flash; other documents never send it.
			// Not a bridgeReady: the retry budgets only refill once the web UI itself has run.
			guard isNonUIDocument, phase == .loading, serverURL != nil else { return [] }
			phase = .ready
			return [.clearCover]

		case .bridgeReady:
			guard serverURL != nil else { return [] }
			authRetriesUsed = 0
			crashRecoveriesUsed = 0
			phase = .ready
			return [.clearCover]

		case .pageCrashed:
			if phase == .stopping {
				return []
			}
			guard let serverURL else {
				phase = .failed("The Pot page crashed.")
				return []
			}
			if crashRecoveriesUsed < 1 {
				crashRecoveriesUsed += 1
				phase = .loading
				return [.reloadRoot(serverURL: serverURL)]
			}
			phase = .failed("The Pot page crashed repeatedly. Click Retry to reload.")
			return []

		case .retryRequested:
			authRetriesUsed = 0
			crashRecoveriesUsed = 0
			if let serverURL {
				phase = .loading
				return [.reloadRoot(serverURL: serverURL)]
			}
			if mode == .local {
				phase = .starting
				return [.startDaemon]
			}
			if case .failed = phase {
				return []
			}
			phase = .failed("No remote server configured.")
			return []

		case .showAnyway:
			guard serverURL != nil else { return [] }
			phase = .ready
			return [.clearCover]
		}
	}
}
