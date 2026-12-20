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
	case loading
	case ready
	case failed(String)

	/// True when the WKWebView should be uncovered and interactive.
	public var isShown: Bool {
		self == .ready
	}
}

/// Inputs driving `WindowState`.
public enum WindowEvent: Sendable, Equatable {
	case serverOnline(URL)
	case serverOffline
	case serverStopping
	case startRequested
	case startFailed(String)
	case signInLinkReady(URL)
	case signInFailed(String)
	case navigationFinished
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

/// Pure state container tracking the window's active server URL, phase, and crash-recovery budget.
public struct WindowState: Sendable, Equatable {
	public private(set) var phase: WindowPhase
	public private(set) var serverURL: URL?
	private var crashRecoveriesUsed: Int = 0
	private var authRetriesUsed: Int = 0

	public init(phase: WindowPhase = .connecting, serverURL: URL? = nil) {
		self.phase = phase
		self.serverURL = serverURL
	}

	/// Advance the state machine by `event` and return the ordered effects to execute.
	public mutating func handle(_ event: WindowEvent) -> [WindowEffect] {
		switch event {
		case .serverOnline(let url):
			if serverURL == url && (phase == .ready || phase == .signingIn || phase == .loading) {
				return []
			}
			serverURL = url
			authRetriesUsed = 0
			crashRecoveriesUsed = 0
			phase = .loading
			return [.loadURL(url)]

		case .serverOffline:
			serverURL = nil
			phase = .stopped
			return []

		case .serverStopping:
			serverURL = nil
			phase = .stopping
			return []

		case .startRequested:
			phase = .starting
			return [.startDaemon]

		case .startFailed(let message):
			phase = .failed(message)
			return []

		case .pageSignedOut:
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
			guard phase == .signingIn,
				let serverURL,
				PotServerInfo.hasSameCanonicalOrigin(signInURL, serverURL)
			else {
				return []
			}
			phase = .loading
			return [.loadURL(signInURL)]

		case .signInFailed(let message):
			guard phase == .signingIn || phase == .loading else { return [] }
			phase = .failed(message)
			return []

		case .navigationFinished:
			if phase == .signingIn || phase == .loading {
				// Stay covered until bridgeReady (or showAnyway fallback) so there is no white/theme flash.
				return []
			}
			return []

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
			phase = .starting
			return [.startDaemon]

		case .showAnyway:
			guard serverURL != nil else { return [] }
			phase = .ready
			return [.clearCover]
		}
	}
}
