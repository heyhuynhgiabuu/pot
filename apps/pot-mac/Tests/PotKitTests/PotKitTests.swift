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
}
