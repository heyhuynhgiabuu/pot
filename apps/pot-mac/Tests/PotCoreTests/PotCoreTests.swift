// Swift Testing suite for PotCore (pure nonisolated state machines, config, server.json parsing, IPC builders, host bridge).
// Uses Swift Testing (bundled with Swift 6 / CommandLineTools) so tests run without full Xcode.
import Foundation
import PotCore
import Testing

@Suite("PotCore")
struct PotCoreTests {
	@Test("PotConfig resolution order: env override, installed path, enclosing checkout")
	func potConfigResolutionOrder() {
		let home = URL(fileURLWithPath: "/Users/alice")
		let envOverride = PotConfig.resolve(
			environment: ["PI_BOT_HOME": "/opt/custom-pot", "PI_BOT_DATA": "/var/pot-data"],
			homeDir: home,
			currentDirectory: URL(fileURLWithPath: "/tmp"),
			bundleURL: URL(fileURLWithPath: "/Applications/Pot.app"),
			fileExists: { _ in false }
		)
		#expect(envOverride.repoRoot.path == "/opt/custom-pot")
		#expect(envOverride.dataDir.path == "/var/pot-data")
		#expect(envOverride.serverJsonURL.path == "/var/pot-data/state/server.json")
		#expect(envOverride.launchdPlistURL.path == "/Users/alice/Library/LaunchAgents/com.pot.pibot.plist")

		let installed = PotConfig.resolve(
			environment: [:],
			homeDir: home,
			currentDirectory: URL(fileURLWithPath: "/tmp"),
			bundleURL: URL(fileURLWithPath: "/Applications/Pot.app"),
			fileExists: { path in
				path == "/Users/alice/.local/share/pi-bot/package.json"
					|| path == "/Users/alice/.local/share/pi-bot/scripts/pot.sh"
			}
		)
		#expect(installed.repoRoot.path == "/Users/alice/.local/share/pi-bot")
		#expect(installed.dataDir.path == "/Users/alice/.local/share/pi-bot/data")

		let checkout = PotConfig.resolve(
			environment: [:],
			homeDir: home,
			currentDirectory: URL(fileURLWithPath: "/Users/alice/dev/pi-bot/apps/pot-mac"),
			bundleURL: URL(fileURLWithPath: "/Applications/Pot.app"),
			fileExists: { path in
				path == "/Users/alice/dev/pi-bot/package.json"
					|| path == "/Users/alice/dev/pi-bot/scripts/pot.sh"
			}
		)
		#expect(checkout.repoRoot.path == "/Users/alice/dev/pi-bot")
	}

	@Test("PotServerInfo parses valid server.json, checks loopback, and rejects invalid shapes")
	func potServerInfoParsingAndLoopbackChecks() {
		let okData = Data(#"{"url":"http://127.0.0.1:8787","pid":12345}"#.utf8)
		let info = PotServerInfo.parse(data: okData)
		#expect(info?.url.absoluteString == "http://127.0.0.1:8787")
		#expect(info?.pid == 12345)
		#expect(info?.origin == "http://127.0.0.1:8787")
		#expect(PotServerInfo.canonicalOrigin(of: URL(string: "HTTP://127.0.0.1:8787/api/bots?x=1")!) == "http://127.0.0.1:8787")
		#expect(PotServerInfo.canonicalOrigin(of: URL(string: "http://127.0.0.1:80/api")!) == "http://127.0.0.1")
		#expect(PotServerInfo.canonicalOrigin(of: URL(string: "https://example.ts.net:443/")!) == "https://example.ts.net")
		#expect(PotServerInfo.canonicalOrigin(of: URL(string: "http://[::1]:8787/")!) == "http://[::1]:8787")
		#expect(PotServerInfo.canonicalOrigin(of: URL(string: "about:blank")!) == nil)
		#expect(
			PotServerInfo.hasSameCanonicalOrigin(
				URL(string: "http://127.0.0.1:80/a")!,
				URL(string: "HTTP://127.0.0.1/b")!
			)
		)
		#expect(
			PotServerInfo.hasSameCanonicalOrigin(
				URL(string: "https://example.ts.net:443/")!,
				URL(string: "https://example.ts.net/app")!
			)
		)
		#expect(
			!PotServerInfo.hasSameCanonicalOrigin(
				URL(string: "http://127.0.0.1:8787/")!,
				URL(string: "http://127.0.0.1:8788/")!
			)
		)
		#expect(
			!PotServerInfo.hasSameCanonicalOrigin(
				URL(string: "http://127.0.0.1:8787/")!,
				URL(string: "http://localhost:8787/")!
			)
		)
		#expect(
			!PotServerInfo.hasSameCanonicalOrigin(
				URL(string: "file:///a")!,
				URL(string: "file:///b")!
			)
		)
		#expect(
			!PotServerInfo.hasSameCanonicalOrigin(
				URL(string: "file://localhost/a")!,
				URL(string: "file://localhost/b")!
			)
		)
		#expect(PotServerInfo.isLoopbackURL(URL(string: "http://127.0.0.1:8787")!))
		#expect(PotServerInfo.isLoopbackURL(URL(string: "http://localhost:8787")!))
		#expect(PotServerInfo.isLoopbackURL(URL(string: "http://[::1]:8787")!))
		#expect(!PotServerInfo.isLoopbackURL(URL(string: "https://example.com")!))
		#expect(!PotServerInfo.isLoopbackURL(URL(string: "http://127.0.0.1.evil.com")!))

		for bad in [
			#"{"url":"file:///etc/passwd","pid":1}"#,
			#"{"url":"http://127.0.0.1:8787","pid":0}"#,
			#"{"url":"http://127.0.0.1:8787","pid":-5}"#,
			#"{"url":"http://127.0.0.1:8787","pid":1.5}"#,
			#"{"url":"http://127.0.0.1:8787","pid":true}"#,
			#"not-json"#,
		] {
			#expect(PotServerInfo.parse(data: Data(bad.utf8)) == nil)
		}
	}

	@Test("LoginEnvironment deduplicates PATH, skips relative dirs, and finds executables")
	func loginEnvironmentMergePathAndExecutableLookup() throws {
		let merged = LoginEnvironment.mergePath(
			"/custom/bin:relative:/opt/homebrew/bin",
			fallback: ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]
		)
		#expect(merged == "/custom/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin")

		let found = LoginEnvironment.findExecutable(
			named: "node",
			in: merged,
			isExecutable: { $0 == "/opt/homebrew/bin/node" }
		)
		#expect(found == "/opt/homebrew/bin/node")
		#expect(LoginEnvironment.extractMarkedPath(from: "noisy banner\n__POT_PATH_START__/opt/homebrew/bin:/usr/bin__POT_PATH_END__\n") == "/opt/homebrew/bin:/usr/bin")
		#expect(LoginEnvironment.extractMarkedPath(from: "no markers") == nil)
		let probed = LoginEnvironment.readLoginShellPath(shell: "/bin/sh", timeoutSeconds: 2.0)
		#expect(probed?.isEmpty == false)
		#expect(LoginEnvironment.readLoginShellPath(shell: "/nonexistent/pot-shell", timeoutSeconds: 0.5) == nil)
		#expect(LoginEnvironment.readLoginShellPath(shell: "sh", timeoutSeconds: 0.5) == nil)

		let tempDir = FileManager.default.temporaryDirectory.appending(path: "pot-login-test-\(UUID().uuidString)")
		try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
		defer { try? FileManager.default.removeItem(at: tempDir) }
		let stubShell = tempDir.appending(path: "ignore-term.sh")
		let script = "#!/bin/sh\ntrap '' TERM\nsleep 5\n"
		try Data(script.utf8).write(to: stubShell)
		try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: stubShell.path)
		// Allow >0.5s for macOS to finish spawning the fresh script and installing `trap '' TERM` so SIGKILL is exercised.
		let start = Date()
		#expect(LoginEnvironment.readLoginShellPath(shell: stubShell.path, timeoutSeconds: 0.8) == nil)
		let elapsed = Date().timeIntervalSince(start)
		#expect(elapsed >= 0.7 && elapsed < 3.0)
	}

	@Test("DaemonController builds launchctl commands and validates loopback sign-in URLs")
	func daemonControllerCommandsAndSignInURL() {
		#expect(DaemonController.launchdServiceTarget(uid: 501) == "gui/501/com.pot.pibot")
		#expect(
			DaemonController.kickstartCommand(uid: 501)
				== CommandSpec(executable: "/bin/launchctl", arguments: ["kickstart", "-k", "gui/501/com.pot.pibot"])
		)

		let token = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_ab"
		#expect(DaemonController.parseLoginToken(stdout: "  \(token)\n") == token)
		#expect(DaemonController.parseLoginToken(stdout: "short") == nil)
		#expect(DaemonController.parseLoginToken(stdout: "bad token with spaces") == nil)

		let signIn = DaemonController.buildSignInURL(serverURL: URL(string: "http://127.0.0.1:8787")!, token: token)
		#expect(signIn?.absoluteString == "http://127.0.0.1:8787/signin?token=\(token)")
		let trimmedSignIn = DaemonController.buildSignInURL(serverURL: URL(string: "http://127.0.0.1:8787")!, token: "  \(token)\n")
		#expect(trimmedSignIn?.absoluteString == "http://127.0.0.1:8787/signin?token=\(token)")
		#expect(
			DaemonController.buildSignInURL(serverURL: URL(string: "http://user:pass@127.0.0.1:8787")!, token: token)?.absoluteString
				== "http://127.0.0.1:8787/signin?token=\(token)"
		)
		#expect(DaemonController.buildSignInURL(serverURL: URL(string: "https://remote.example")!, token: token) == nil)
	}

	@Test("WindowState transitions, keeps cover until bridgeReady, and bounds crash/auth retries")
	func windowStateLifecycleAndCrashRecovery() {
		let url = URL(string: "http://127.0.0.1:8787")!
		let signIn = URL(string: "http://127.0.0.1:8787/signin?token=abc")!
		var state = WindowState(phase: .connecting)

		#expect(state.handle(.serverOnline(url)) == [.loadURL(url)])
		#expect(state.phase == .loading)
		#expect(state.handle(.pageSignedOut) == [.requestSignInLink(serverURL: url)])
		#expect(state.phase == .signingIn)
		#expect(state.handle(.signInLinkReady(signIn)) == [.loadURL(signIn)])
		#expect(state.handle(.navigationFinished) == [])
		#expect(state.phase == .loading)
		#expect(state.handle(.bridgeReady) == [.clearCover])
		#expect(state.phase == .ready)

		#expect(state.handle(.pageCrashed) == [.reloadRoot(serverURL: url)])
		#expect(state.phase == .loading)
		#expect(state.handle(.pageCrashed) == [])
		if case .failed = state.phase {
			// expected
		} else {
			Issue.record("expected failed after repeated crash, got \(state.phase)")
		}

		#expect(state.handle(.showAnyway) == [.clearCover])
		#expect(state.phase == .ready)

		#expect(state.handle(.pageSignedOut) == [.requestSignInLink(serverURL: url)])
		#expect(state.handle(.pageSignedOut) == [])
		if case .failed = state.phase {
			// expected
		} else {
			Issue.record("expected failed after repeated sign-out, got \(state.phase)")
		}

		#expect(state.handle(.serverOffline) == [])
		#expect(state.phase == .stopped)
		#expect(state.handle(.signInLinkReady(signIn)) == [])
		#expect(state.handle(.signInFailed("late")) == [])
		#expect(state.handle(.bridgeReady) == [])
		#expect(state.phase == .stopped)
		#expect(state.handle(.startRequested) == [.startDaemon])
		#expect(state.phase == .starting)

		#expect(state.handle(.serverOnline(url)) == [.loadURL(url)])
		#expect(state.handle(.pageSignedOut) == [.requestSignInLink(serverURL: url)])
		#expect(state.handle(.signInLinkReady(URL(string: "http://127.0.0.1:9999/signin?token=abc")!)) == [])
		#expect(state.phase == .signingIn)

		var fileState = WindowState(phase: .signingIn, serverURL: URL(string: "file:///a")!)
		#expect(fileState.handle(.signInLinkReady(URL(string: "file:///b")!)) == [])
		#expect(fileState.phase == .signingIn)

		#expect(state.handle(.serverStopping) == [])
		#expect(state.phase == .stopping)
		#expect(state.serverURL == nil)
		#expect(state.handle(.signInLinkReady(signIn)) == [])
		#expect(state.handle(.pageSignedOut) == [])
		#expect(state.handle(.pageCrashed) == [])
		#expect(state.handle(.bridgeReady) == [])
		#expect(state.phase == .stopping)
	}

	@Test("HostBridgeWire enforces closed v1 schema and target allowlist")
	func hostBridgeWireStrictValidation() {
		#expect(
			HostBridgeWire.decodePageMessage(["version": 1, "kind": "hello", "appearance": "dark"])
				== .hello(appearance: .dark)
		)
		#expect(HostBridgeWire.decodePageMessage(["version": 1, "kind": "ready"]) == .ready)
		#expect(
			HostBridgeWire.decodePageMessage(["version": 1, "kind": "appearance", "preference": "light"])
				== .appearance(preference: .light)
		)
		#expect(HostBridgeWire.decodePageMessage(["version": 1, "kind": "badge", "count": 5]) == .badge(count: 5))

		#expect(HostBridgeWire.decodePageMessage(["version": 2, "kind": "ready"]) == nil)
		#expect(HostBridgeWire.decodePageMessage(["version": 1, "kind": "ready", "extra": 1]) == nil)
		#expect(HostBridgeWire.decodePageMessage(["version": 1, "kind": "badge", "count": -1]) == nil)
		#expect(HostBridgeWire.decodePageMessage(["version": 1, "kind": "badge", "count": true]) == nil)
		#expect(HostBridgeWire.decodePageMessage(["version": 1, "kind": "badge", "count": 9_223_372_036_854_775_808.0]) == nil)
		#expect(HostBridgeWire.decodePageMessage(["version": 9_223_372_036_854_775_808.0, "kind": "ready"]) == nil)
		#expect(HostBridgeWire.decodePageMessage(["version": 1, "kind": "appearance", "preference": "neon"]) == nil)

		#expect(HostBridgeWire.encodeHostMessageJSON(.open(target: "scout")) != nil)
		#expect(HostBridgeWire.encodeHostMessageJSON(.open(target: "room:r42")) != nil)
		#expect(HostBridgeWire.encodeHostMessageJSON(.open(target: "../evil")) == nil)
		#expect(HostBridgeWire.encodeHostMessageJSON(.open(target: "https://evil.example")) == nil)
	}
}
