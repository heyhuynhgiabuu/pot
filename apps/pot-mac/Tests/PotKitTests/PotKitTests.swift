// Headless Swift Testing suite for PotKit (LocalPotDaemon and download destination sanitization).
// Never touches NSApplication, NSWindow, NSStatusBar, or WKWebView so it runs reliably in headless CI.
import Darwin
import Foundation
import PotCore
import PotKit
import Testing

@Suite("PotKit")
struct PotKitTests {
	private static func makeTempConfig() throws -> (tempDir: URL, config: PotConfig) {
		let fm = FileManager.default
		let tempDir = fm.temporaryDirectory.appending(path: "pot-kit-test-\(UUID().uuidString)")
		let repoRoot = tempDir.appending(path: "repo")
		let dataDir = tempDir.appending(path: "data")
		let stateDir = dataDir.appending(path: "state")
		let homeDir = tempDir.appending(path: "home")
		try fm.createDirectory(at: repoRoot, withIntermediateDirectories: true)
		try fm.createDirectory(at: stateDir, withIntermediateDirectories: true)
		try fm.createDirectory(at: homeDir, withIntermediateDirectories: true)
		let config = PotConfig(repoRoot: repoRoot, dataDir: dataDir, homeDir: homeDir)
		return (tempDir, config)
	}

	@Test("LocalPotDaemon refresh tracks missing, live, and dead server.json PIDs")
	@MainActor
	func daemonRefreshTracksServerJson() throws {
		let (tempDir, config) = try Self.makeTempConfig()
		defer { try? FileManager.default.removeItem(at: tempDir) }

		let daemon = LocalPotDaemon(config: config, shellPathReader: { nil })
		defer { daemon.shutdownManagedChild() }

		#expect(daemon.refresh() == .stopped)

		let livePid = getpid()
		let liveJSON = Data(#"{"url":"http://127.0.0.1:8787","pid":\#(livePid)}"#.utf8)
		try liveJSON.write(to: config.serverJsonURL)
		let liveInfo = PotServerInfo(url: URL(string: "http://127.0.0.1:8787")!, pid: livePid)
		#expect(daemon.refresh() == .running(liveInfo))

		let deadPid: Int32 = 999_999
		#expect(!PotServerInfo.isProcessAlive(deadPid))
		let deadJSON = Data(#"{"url":"http://127.0.0.1:8787","pid":\#(deadPid)}"#.utf8)
		try deadJSON.write(to: config.serverJsonURL)
		#expect(daemon.refresh() == .stopped)
	}

	@Test("LocalPotDaemon stop emits stopping then stopped and ignores concurrent start")
	@MainActor
	func daemonStopEmitsStoppingAndBlocksStart() async throws {
		let (tempDir, config) = try Self.makeTempConfig()
		defer { try? FileManager.default.removeItem(at: tempDir) }

		let daemon = LocalPotDaemon(config: config, shellPathReader: { nil })
		defer { daemon.shutdownManagedChild() }

		var seen: [LocalPotStatus] = []
		daemon.onStatusChange = { seen.append($0) }

		daemon.stop()
		#expect(daemon.status == .stopping)
		daemon.start()
		#expect(daemon.status == .stopping)

		let deadline = Date().addingTimeInterval(2.0)
		while daemon.status == .stopping && Date() < deadline {
			try await Task.sleep(for: .milliseconds(20))
		}
		#expect(daemon.status == .stopped)
		#expect(seen == [.stopping, .stopped])
	}

	@Test("LocalPotDaemon start fails cleanly when src/server.ts is missing")
	@MainActor
	func daemonStartFailsWithoutServerEntry() async throws {
		let (tempDir, config) = try Self.makeTempConfig()
		defer { try? FileManager.default.removeItem(at: tempDir) }

		let daemon = LocalPotDaemon(config: config, shellPathReader: { nil })
		defer { daemon.shutdownManagedChild() }

		daemon.start()
		#expect(daemon.status == .starting)

		let deadline = Date().addingTimeInterval(3.0)
		while daemon.status == .starting && Date() < deadline {
			try await Task.sleep(for: .milliseconds(25))
		}
		if case .failed(let message) = daemon.status {
			#expect(message.contains("Pot installation not found") || message.contains("Could not find Node.js"))
		} else {
			Issue.record("expected failed status, got \(daemon.status)")
		}
	}

	@Test("PotWebViewDelegates.sanitizedDestinationURL strips traversal and resolves collisions")
	func sanitizedDownloadDestination() throws {
		let fm = FileManager.default
		let tempDir = fm.temporaryDirectory.appending(path: "pot-download-test-\(UUID().uuidString)")
		try fm.createDirectory(at: tempDir, withIntermediateDirectories: true)
		defer { try? fm.removeItem(at: tempDir) }
		let parent = tempDir.standardizedFileURL

		let stripped = PotWebViewDelegates.sanitizedDestinationURL(in: tempDir, suggestedFilename: "../../evil.sh")
		#expect(stripped == parent.appending(path: "evil.sh"))

		for invalid in ["", "   ", ".", "..", "/"] {
			let resolved = PotWebViewDelegates.sanitizedDestinationURL(in: tempDir, suggestedFilename: invalid)
			#expect(resolved == parent.appending(path: "download"))
		}

		let first = parent.appending(path: "report.pdf")
		try Data("a".utf8).write(to: first)
		let second = PotWebViewDelegates.sanitizedDestinationURL(in: tempDir, suggestedFilename: "report.pdf")
		#expect(second == parent.appending(path: "report (1).pdf"))

		let nonexistent = tempDir.appending(path: "missing-downloads")
		let resolvedMissing = PotWebViewDelegates.sanitizedDestinationURL(in: nonexistent, suggestedFilename: "a.txt")
		#expect(resolvedMissing?.path == nonexistent.standardizedFileURL.appending(path: "a.txt").path)
	}

	@Test("PageNavigation.responsePolicy handles downloads, local/remote 401 paths, origin, and subframe guards")
	func pageNavigationResponsePolicyMatrix() {
		let localOrigin = "http://127.0.0.1:8787"
		let remoteOrigin = "https://pot.example.com"

		#expect(
			PageNavigation.responsePolicy(
				canShowMIMEType: false,
				statusCode: 200,
				url: URL(string: "https://pot.example.com/file.zip")!,
				isMainFrame: true,
				allowedOrigin: remoteOrigin,
				autoSignInEnabled: false
			) == .download
		)

		// Local mode: 401 on `/` or empty path cancels and triggers auto-sign-in; `/signin` allows failed page.
		for root in ["http://127.0.0.1:8787/", "http://127.0.0.1:8787"] {
			#expect(
				PageNavigation.responsePolicy(
					canShowMIMEType: true,
					statusCode: 401,
					url: URL(string: root)!,
					isMainFrame: true,
					allowedOrigin: localOrigin,
					autoSignInEnabled: true
				) == .cancelAndNotifySignedOut
			)
		}
		#expect(
			PageNavigation.responsePolicy(
				canShowMIMEType: true,
				statusCode: 401,
				url: URL(string: "http://127.0.0.1:8787/signin?token=bad")!,
				isMainFrame: true,
				allowedOrigin: localOrigin,
				autoSignInEnabled: true
			) == .allow
		)

		// Remote mode: 401 on `/`, empty path, or `/signin` allows server sign-in HTML and clears cover.
		for target in ["https://pot.example.com/", "https://pot.example.com", "https://pot.example.com/signin?token=bad"] {
			#expect(
				PageNavigation.responsePolicy(
					canShowMIMEType: true,
					statusCode: 401,
					url: URL(string: target)!,
					isMainFrame: true,
					allowedOrigin: remoteOrigin,
					autoSignInEnabled: false
				) == .allowAndNotifySignedOut
			)
		}

		// Non-401, cross-origin, subframe, and nil allowedOrigin always allow without triggering sign-out.
		#expect(
			PageNavigation.responsePolicy(
				canShowMIMEType: true,
				statusCode: 200,
				url: URL(string: "https://pot.example.com/")!,
				isMainFrame: true,
				allowedOrigin: remoteOrigin,
				autoSignInEnabled: false
			) == .allow
		)
		#expect(
			PageNavigation.responsePolicy(
				canShowMIMEType: true,
				statusCode: 401,
				url: URL(string: "https://evil.example/")!,
				isMainFrame: true,
				allowedOrigin: remoteOrigin,
				autoSignInEnabled: false
			) == .allow
		)
		#expect(
			PageNavigation.responsePolicy(
				canShowMIMEType: true,
				statusCode: 401,
				url: URL(string: "https://pot.example.com/")!,
				isMainFrame: false,
				allowedOrigin: remoteOrigin,
				autoSignInEnabled: false
			) == .allow
		)
		#expect(
			PageNavigation.responsePolicy(
				canShowMIMEType: true,
				statusCode: 401,
				url: URL(string: "https://pot.example.com/")!,
				isMainFrame: true,
				allowedOrigin: nil,
				autoSignInEnabled: false
			) == .allow
		)
	}

	@Test("PageNavigation.isNonUIDocument accepts only allowed 2xx non-HTML documents from Pot's origin")
	func pageNavigationNonUIDocumentMatrix() {
		let origin = "http://127.0.0.1:8787"
		let file = URL(string: "http://127.0.0.1:8787/api/bots/scout/library/file?path=a.pdf")!
		func classify(
			decision: NavigationResponseDecision = .allow,
			statusCode: Int? = 200,
			url: URL? = file,
			mimeType: String? = "application/pdf",
			allowedOrigin: String? = origin
		) -> Bool {
			PageNavigation.isNonUIDocument(
				decision: decision,
				statusCode: statusCode,
				url: url,
				mimeType: mimeType,
				allowedOrigin: allowedOrigin
			)
		}

		for mimeType in ["application/pdf", "text/plain", "image/png"] {
			#expect(classify(mimeType: mimeType))
		}
		#expect(classify(statusCode: 206))

		for mimeType in ["text/html", "TEXT/HTML", "application/xhtml+xml", "", nil] {
			#expect(!classify(mimeType: mimeType))
		}
		for statusCode in [199, 300, 401, 404, 500, nil] {
			#expect(!classify(statusCode: statusCode))
		}
		for decision: NavigationResponseDecision in [.download, .cancelAndNotifySignedOut, .allowAndNotifySignedOut] {
			#expect(!classify(decision: decision))
		}
		#expect(!classify(url: URL(string: "https://evil.example/a.pdf")!))
		#expect(!classify(url: nil))
		#expect(!classify(allowedOrigin: nil))
	}

	@Test("PageNavigation reports the current main-frame document and forgets it on the next navigation")
	@MainActor
	func pageNavigationRemembersMainFrameDocument() {
		let navigation = PageNavigation()
		navigation.allowedOrigin = "http://127.0.0.1:8787"
		var finished: [Bool] = []
		navigation.onFinished = { finished.append($0) }
		func respond(_ path: String, mimeType: String, isMainFrame: Bool) {
			navigation.recordResponse(
				decision: .allow,
				statusCode: 200,
				url: URL(string: "http://127.0.0.1:8787\(path)")!,
				mimeType: mimeType,
				isMainFrame: isMainFrame
			)
		}

		navigation.navigationStarted()
		respond("/a.pdf", mimeType: "application/pdf", isMainFrame: true)
		respond("/frame", mimeType: "text/html", isMainFrame: false)
		navigation.navigationFinished()

		navigation.navigationStarted()
		navigation.navigationFinished()

		navigation.navigationStarted()
		respond("/", mimeType: "text/html", isMainFrame: true)
		respond("/a.txt", mimeType: "text/plain", isMainFrame: false)
		navigation.navigationFinished()

		#expect(finished == [true, false, false])
	}

	@Test("GlobalHotKeyController handles start, preset switch order, conflicts, disable, trigger, and idempotent stop")
	@MainActor
	func globalHotKeyControllerLifecycle() {
		final class MemoryBox: @unchecked Sendable {
			var value: String?
		}
		@MainActor
		final class FakeHotKeyBackend: GlobalHotKeyBackend {
			var events: [String] = []
			var statusForPreset: (GlobalHotKeyPreset) -> Int32 = { _ in 0 }
			var lastTrigger: (@MainActor () -> Void)?

			func register(preset: GlobalHotKeyPreset, onTrigger: @escaping @MainActor () -> Void) -> Int32 {
				events.append("register:\(preset.rawValue)")
				let status = statusForPreset(preset)
				lastTrigger = status == 0 ? onTrigger : nil
				return status
			}

			func unregister() {
				events.append("unregister")
				lastTrigger = nil
			}
		}

		let box = MemoryBox()
		let store = GlobalHotKeyStore(read: { _ in box.value }, write: { value, _ in box.value = value })
		let backend = FakeHotKeyBackend()
		var triggerCount = 0
		var statuses: [GlobalHotKeyStatus] = []

		let controller = GlobalHotKeyController(store: store, backend: backend) {
			triggerCount += 1
		}
		controller.onStatusChange = { statuses.append($0) }

		#expect(controller.preference == .enabled(.optionCommandP))
		#expect(controller.status == .disabled)
		#expect(backend.events.isEmpty)

		// Selecting before start persists preference without touching the system backend.
		controller.select(.enabled(.optionSpace))
		#expect(box.value == "option+space")
		#expect(backend.events.isEmpty)

		controller.start()
		#expect(backend.events == ["unregister", "register:option+space"])
		#expect(controller.status == .registered(.optionSpace))
		backend.lastTrigger?()
		#expect(triggerCount == 1)

		// Switching presets unregisters the previous shortcut before registering the new one.
		backend.events.removeAll()
		controller.select(.enabled(.controlOptionSpace))
		#expect(backend.events == ["unregister", "register:control+option+space"])
		#expect(controller.status == .registered(.controlOptionSpace))
		#expect(box.value == "control+option+space")

		// A conflicting preset unregisters the old one first and surfaces unavailable honestly.
		backend.events.removeAll()
		backend.statusForPreset = { $0 == .controlShiftP ? -9876 : 0 }
		controller.select(.enabled(.controlShiftP))
		#expect(backend.events == ["unregister", "register:control+shift+p"])
		#expect(controller.status == .unavailable(.controlShiftP, status: -9876))
		#expect(controller.preference == .enabled(.controlShiftP))
		#expect(box.value == "control+shift+p")
		#expect(backend.lastTrigger == nil)

		// Disabling unregisters and persists "disabled".
		backend.events.removeAll()
		controller.select(.disabled)
		#expect(backend.events == ["unregister"])
		#expect(controller.status == .disabled)
		#expect(box.value == "disabled")

		// Re-enabling and stopping twice is idempotent and preserves the saved preference.
		backend.statusForPreset = { _ in 0 }
		controller.select(.enabled(.optionCommandP))
		#expect(controller.status == .registered(.optionCommandP))
		let statusCountBeforeStop = statuses.count
		controller.stop()
		controller.stop()
		#expect(controller.status == .disabled)
		#expect(statuses.count == statusCountBeforeStop + 1)
		#expect(box.value == "option+command+p")
	}
}
