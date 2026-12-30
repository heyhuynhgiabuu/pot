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
		#expect(state.handle(.navigationFinished(isNonUIDocument: false)) == [])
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

	@Test("A finished non-UI document lifts the cover only from loading and keeps retry budgets")
	func windowStateRevealsNonUIDocuments() {
		let url = URL(string: "http://127.0.0.1:8787")!
		let pdf = URL(string: "http://127.0.0.1:8787/api/bots/scout/library/file?path=a.pdf")!
		let signIn = URL(string: "http://127.0.0.1:8787/signin?token=abc")!

		var state = WindowState(phase: .connecting)
		#expect(state.handle(.connectTarget(mode: .local, origin: url, initialURL: pdf)) == [.loadURL(pdf)])
		#expect(state.handle(.navigationFinished(isNonUIDocument: true)) == [.clearCover])
		#expect(state.phase == .ready)

		// The reload after a document window crashes is the HTML root, which waits for bridgeReady again.
		#expect(state.handle(.pageCrashed) == [.reloadRoot(serverURL: url)])
		#expect(state.handle(.navigationFinished(isNonUIDocument: false)) == [])
		#expect(state.phase == .loading)

		let covered: [WindowPhase] = [.stopped, .starting, .stopping, .connecting, .signingIn, .failed("x")]
		for phase in covered + [.awaitingSignIn, .ready] {
			var other = WindowState(phase: phase, serverURL: url)
			#expect(other.handle(.navigationFinished(isNonUIDocument: true)) == [])
			#expect(other.phase == phase)
		}
		var noServer = WindowState(phase: .loading)
		#expect(noServer.handle(.navigationFinished(isNonUIDocument: true)) == [])
		#expect(noServer.phase == .loading)

		var crashed = WindowState(phase: .loading, serverURL: url)
		#expect(crashed.handle(.pageCrashed) == [.reloadRoot(serverURL: url)])
		#expect(crashed.handle(.navigationFinished(isNonUIDocument: true)) == [.clearCover])
		#expect(crashed.handle(.pageCrashed) == [])
		#expect(crashed.phase == .failed("The Pot page crashed repeatedly. Click Retry to reload."))

		var signedOut = WindowState(phase: .loading, serverURL: url)
		#expect(signedOut.handle(.pageSignedOut) == [.requestSignInLink(serverURL: url)])
		#expect(signedOut.handle(.signInLinkReady(signIn)) == [.loadURL(signIn)])
		#expect(signedOut.handle(.navigationFinished(isNonUIDocument: true)) == [.clearCover])
		#expect(signedOut.handle(.pageSignedOut) == [])
		#expect(signedOut.phase != .signingIn)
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

	@Test("RemoteServer validates HTTPS origins, one-time sign-in links, and safe display URLs")
	func remoteServerParsingAndSafety() {
		#expect(RemoteServer.parseHttpsOrigin("https://pot.example.com")?.absoluteString == "https://pot.example.com")
		#expect(RemoteServer.parseHttpsOrigin("https://127.0.0.1:8443")?.absoluteString == "https://127.0.0.1:8443")
		#expect(RemoteServer.parseHttpsOrigin("https://bücher.example")?.absoluteString == "https://xn--bcher-kva.example")
		#expect(RemoteServer.parseHttpsOrigin("  https://POT.EXAMPLE.COM:443/  ")?.absoluteString == "https://pot.example.com")
		#expect(RemoteServer.parseHttpsOrigin("https://pot.example.com:8443")?.absoluteString == "https://pot.example.com:8443")
		#expect(RemoteServer.parseHttpsOrigin("https://[::1]:8443")?.absoluteString == "https://[::1]:8443")
		#expect(RemoteServer.parseHttpsOrigin("https://[FD00::1]/")?.absoluteString == "https://[fd00::1]")
		#expect(RemoteServer.parseHttpsOrigin("https://[2001:DB8:0::1]:443/")?.absoluteString == "https://[2001:db8::1]")
		#expect(RemoteServer.parseHttpsOrigin("https://[0:0:0:0:0:0:0:1]:8443")?.absoluteString == "https://[::1]:8443")
		#expect(RemoteServer.parseHttpsOrigin("https://[2001:0:0:1:0:0:0:1]")?.absoluteString == "https://[2001:0:0:1::1]")
		#expect(RemoteServer.parseHttpsOrigin("https://[2001:0:0:1:0:0:1:1]")?.absoluteString == "https://[2001::1:0:0:1:1]")
		#expect(RemoteServer.parseHttpsOrigin("https://[2001:db8:0:1:1:1:1:1]")?.absoluteString == "https://[2001:db8:0:1:1:1:1:1]")
		#expect(RemoteServer.parseHttpsOrigin("https://[::ffff:127.0.0.1]")?.absoluteString == "https://[::ffff:7f00:1]")
		#expect(
			PotServerInfo.hasSameCanonicalOrigin(
				URL(string: "https://[2001:DB8:0::1]:443/a")!,
				URL(string: "https://[2001:db8::1]/b")!
			)
		)
		#expect(ServerTarget.remote(origin: URL(string: "https://pot.example.com:443")!).displayHost == "pot.example.com")
		#expect(ServerTarget.remote(origin: URL(string: "https://[::1]:8443")!).displayHost == "[::1]:8443")
		#expect(ServerTarget.local.displayHost == nil)

		for badOrigin in [
			"",
			"   ",
			"http://pot.example.com",
			"https:pot.example.com",
			"https://pot.example.com/app",
			"https://pot.example.com/foo/../",
			"https://pot.example.com//",
			"https://pot.example.com/.",
			"https://pot.example.com\\evil",
			"https://pot.example.com?",
			"https://pot.example.com#",
			"https://pot.example.com?x=1",
			"https://pot.example.com#frag",
			"https://user:pass@pot.example.com",
			"https://@evil.com",
			"https://:@evil.com",
			"https://pot.example.com:",
			"https://pot.example.com:0",
			"https://pot.example.com:00",
			"https://pot.example.com:0443",
			"https://pot.example.com:65536",
			"https://pot.example.com:٤٤٣",
			"https://[::1]:0",
			"https://[not-ipv6]",
			"https://[1234567]",
			"https://[1::2::3]",
			"https://[1:2:3]",
			"https://[fe80::1%en0]",
			"https://[::ffff:256.0.0.1]",
			"https://::1:8443",
			"https://0177.0.0.1",
			"https://127.0.0.01",
			"https://127.0.0.0x",
			"https://127.0.0.1.",
			"https://1.2.3.4.",
			"https://1.2.3.256",
			"https://999.999.999.999",
			"https://2130706433",
			"https://0x7f000001",
			"https://0x",
			"https://0X",
			"https://1.2.3.0x",
			"https://0x1.0x",
			"https://foo.123",
			"https://foo.0123",
			"https://foo.0x123",
			"https://foo.0x",
			"https://０１７７.０.０.１",
			"https://２１３０７０６４３３",
			"https://０ｘ７ｆ０００００１",
			"https://1。2",
			"https://a.com\r\nb.com",
			"https://example.com\u{0000}",
			"https://example.com\u{007F}",
			"https://example.com\u{0085}",
			"\u{200B}https://pot.example.com",
			"https://pot.example.com:443\u{200B}",
			"https://pot.example.com/\u{200B}",
			"https://ex%61mple.com",
			"https://evil\u{FF05}40pot.example.com",
			"https://pot.example.com\u{FF05}2fadmin",
			"https://pot.example.com\u{FF05}3ffoo=bar",
			"https://pot.example.com\u{FF05}23frag",
			"https://a\u{FF05}2561.com",
			"https://a\u{FF05}00.com",
			"https://a\u{FF05}61.com",
			"https://192.0.2.\u{FF05}31",
			"https://a\u{FE6A}40b.com",
			"https://a\u{FE6A}2fb.com",
			"https://a\u{FF05}\u{FF14}\u{FF10}b.com",
			"https://a b.com",
			"connect to https://pot.example.com",
		] {
			#expect(RemoteServer.parseHttpsOrigin(badOrigin) == nil, "expected nil for \(badOrigin.debugDescription)")
		}

		let token = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_ab"
		let bare = RemoteServer.parseConnectionInput("https://POT.EXAMPLE.COM:443/")
		#expect(bare == ParsedRemoteConnection(origin: URL(string: "https://pot.example.com")!, signInURL: nil))

		let full = RemoteServer.parseConnectionInput("https://POT.EXAMPLE.COM:8443/signin?token=\(token)")
		#expect(full?.origin.absoluteString == "https://pot.example.com:8443")
		// Preserves base64url token case while canonicalizing scheme and host.
		#expect(full?.signInURL?.absoluteString == "https://pot.example.com:8443/signin?token=\(token)")

		for badInput in [
			"http://pot.example.com/signin?token=\(token)",
			"https://pot.example.com//signin?token=\(token)",
			"https://pot.example.com/other?token=\(token)",
			"https://pot.example.com/signin?token=\(token)&extra=1",
			"https://pot.example.com/signin?token=\(token)?bad",
			"https://pot.example.com/signin?token=\(token)#frag",
			"https://pot.example.com/signin?token=short",
			"https://pot.example.com/signin?token=AbCdEfGhIjKlMnOp%20QrStUvWxYz012345",
			"https://user:pass@pot.example.com/signin?token=\(token)",
			"https://@pot.example.com/signin?token=\(token)",
			"https://pot.example.com/signin?token=\(token)\u{0000}",
			"\u{0085}https://pot.example.com/signin?token=\(token)",
			"\u{200B}https://pot.example.com/signin?token=\(token)",
			"https://pot.example.com\u{FF05}2fadmin/signin?token=\(token)",
			"https://evil\u{FF05}40pot.example.com/signin?token=\(token)",
			"paste https://pot.example.com/signin?token=\(token)",
		] {
			#expect(RemoteServer.parseConnectionInput(badInput) == nil, "expected nil for \(badInput.debugDescription)")
		}

		let origin = URL(string: "https://pot.example.com")!
		#expect(RemoteServer.safeDisplayURL(webViewURL: nil, canonicalOrigin: origin) == origin)
		#expect(
			RemoteServer.safeDisplayURL(
				webViewURL: URL(string: "https://pot.example.com/signin?token=\(token)")!,
				canonicalOrigin: origin
			) == origin
		)
		#expect(
			RemoteServer.safeDisplayURL(
				webViewURL: URL(string: "https://pot.example.com/?foo=bar")!,
				canonicalOrigin: origin
			) == origin
		)
		#expect(
			RemoteServer.safeDisplayURL(
				webViewURL: URL(string: "https://pot.example.com/#/signin?token=\(token)")!,
				canonicalOrigin: origin
			) == origin
		)
		#expect(
			RemoteServer.safeDisplayURL(
				webViewURL: URL(string: "https://pot.example.com/#TOKEN=\(token)")!,
				canonicalOrigin: origin
			) == origin
		)
		#expect(
			RemoteServer.safeDisplayURL(
				webViewURL: URL(string: "https://pot.example.com/#%74oken=\(token)")!,
				canonicalOrigin: origin
			) == origin
		)
		#expect(
			RemoteServer.safeDisplayURL(
				webViewURL: URL(string: "https://pot.example.com/page#%2574oken=\(token)")!,
				canonicalOrigin: origin
			) == origin
		)
		#expect(
			RemoteServer.safeDisplayURL(
				webViewURL: URL(string: "https://pot.example.com/#%74oken%3Dsecret%FF")!,
				canonicalOrigin: origin
			) == origin
		)
		#expect(
			RemoteServer.safeDisplayURL(
				webViewURL: URL(string: "https://pot.example.com/#%25252574oken=secret")!,
				canonicalOrigin: origin
			) == origin
		)
		#expect(
			RemoteServer.safeDisplayURL(
				webViewURL: URL(string: "https://pot.example.com//signin")!,
				canonicalOrigin: origin
			) == origin
		)
		#expect(
			RemoteServer.safeDisplayURL(
				webViewURL: URL(string: "javascript:alert(1)")!,
				canonicalOrigin: nil
			) == nil
		)
		#expect(
			RemoteServer.safeDisplayURL(
				webViewURL: URL(string: "data:text/html,hi")!,
				canonicalOrigin: nil
			) == nil
		)
		#expect(
			RemoteServer.safeDisplayURL(
				webViewURL: URL(string: "https://other.example.com/page")!,
				canonicalOrigin: origin
			) == origin
		)
		#expect(
			RemoteServer.safeDisplayURL(
				webViewURL: URL(string: "https://user:pass@pot.example.com/page")!,
				canonicalOrigin: origin
			) == origin
		)
		#expect(
			RemoteServer.safeDisplayURL(
				webViewURL: URL(string: "about:blank")!,
				canonicalOrigin: origin
			) == origin
		)
		let chatURL = URL(string: "https://pot.example.com/#/bots/pi")!
		#expect(RemoteServer.safeDisplayURL(webViewURL: chatURL, canonicalOrigin: origin) == chatURL)
	}

	@Test("ServerTargetStore persists canonical origin only, cleans corruption, and fails closed on invalid POT_REMOTE_URL")
	func serverTargetStorePersistenceAndEnv() {
		final class MemoryBox: @unchecked Sendable {
			private let lock = NSLock()
			var data: [String: String] = [:]
			func get(_ key: String) -> String? {
				lock.lock()
				defer { lock.unlock() }
				return data[key]
			}
			func set(_ value: String?, _ key: String) {
				lock.lock()
				defer { lock.unlock() }
				data[key] = value
			}
		}
		let box = MemoryBox()
		let store = ServerTargetStore(read: { box.get($0) }, write: { box.set($0, $1) })

		#expect(store.resolve(environment: [:]) == .resolved(.local))

		let origin = URL(string: "https://pot.example.com")!
		store.save(.remote(origin: origin))
		#expect(store.resolve(environment: [:]) == .resolved(.remote(origin: origin)))
		#expect(box.get(ServerTargetStore.remoteOriginKey) == "https://pot.example.com")

		// Never persist a URL with query/token.
		store.save(.remote(origin: URL(string: "https://pot.example.com/signin?token=secretsecretsecret")!))
		#expect(store.resolve(environment: [:]) == .resolved(.local))
		#expect(box.get(ServerTargetStore.remoteOriginKey) == nil)

		// Corrupt stored origin in remote mode falls back to local and clears corrupt value.
		box.set("remote", ServerTargetStore.modeKey)
		box.set("http://bad.example.com", ServerTargetStore.remoteOriginKey)
		#expect(store.resolve(environment: [:]) == .resolved(.local))
		#expect(box.get(ServerTargetStore.remoteOriginKey) == nil)

		// Valid remote saved, then switching to local keeps lastRemoteOrigin for quick reconnect.
		store.save(.remote(origin: origin))
		store.save(.local)
		#expect(store.resolve(environment: [:]) == .resolved(.local))
		#expect(store.lastRemoteOrigin() == origin)

		// Valid POT_REMOTE_URL overrides defaults without mutating them.
		let envOrigin = URL(string: "https://vps.example.com:8443")!
		#expect(store.resolve(environment: ["POT_REMOTE_URL": "https://VPS.EXAMPLE.COM:8443/"]) == .resolved(.remote(origin: envOrigin)))
		#expect(store.lastRemoteOrigin() == origin)

		// Invalid POT_REMOTE_URL fails closed (never falls back to .local).
		for badEnv in [
			"http://insecure.example.com",
			"https://pot.example.com/signin?token=abc",
			"\u{0085}https://pot.example.com",
			"https://pot.example.com\u{0085}",
			"\u{200B}https://pot.example.com",
			"https://pot.example.com\u{200B}",
			"\u{0085}",
			"\u{200B}",
		] {
			if case .invalidEnvironment = store.resolve(environment: ["POT_REMOTE_URL": badEnv]) {
				// expected
			} else {
				Issue.record("expected invalidEnvironment for POT_REMOTE_URL=\(badEnv.debugDescription)")
			}
		}
		// ASCII whitespace-only falls through to stored defaults.
		#expect(store.resolve(environment: ["POT_REMOTE_URL": "   "]) == .resolved(.local))
	}

	@Test("WindowState remote mode separates origin from one-time signInURL and keeps awaitingSignIn uncovered")
	func windowStateRemoteModeLifecycle() {
		let origin = URL(string: "https://pot.example.com")!
		let tok1 = URL(string: "https://pot.example.com/signin?token=firstTokenValue12345")!
		let tok2 = URL(string: "https://pot.example.com/signin?token=secondTokenValue1234")!
		let evil = URL(string: "https://evil.example/signin?token=evilTokenValue123456")!
		var state = WindowState(phase: .connecting, mode: .remote)

		// Missing origin fails cleanly.
		#expect(state.handle(.connectTarget(mode: .remote, origin: nil)) == [])
		if case .failed = state.phase {} else {
			Issue.record("expected failed when remote origin is nil, got \(state.phase)")
		}

		// Connect with one-time signInURL keeps serverURL strictly as canonical origin.
		#expect(state.handle(.connectTarget(mode: .remote, origin: origin, initialURL: tok1)) == [.loadURL(tok1)])
		#expect(state.mode == .remote)
		#expect(state.serverURL == origin)
		#expect(state.phase == .loading)

		// Local daemon events are ignored in remote mode.
		#expect(state.handle(.serverOnline(URL(string: "http://127.0.0.1:8787")!)) == [])
		#expect(state.handle(.serverOffline) == [])
		#expect(state.handle(.serverStopping) == [])
		#expect(state.handle(.startRequested) == [])
		#expect(state.handle(.startFailed("local err")) == [])
		#expect(state.serverURL == origin)
		#expect(state.phase == .loading)

		// Cross-origin or userinfo initialURL falls back to canonical origin.
		#expect(state.handle(.connectTarget(mode: .remote, origin: origin, initialURL: evil)) == [.loadURL(origin)])
		#expect(state.serverURL == origin)
		let userinfoURL = URL(string: "https://user:pass@pot.example.com/signin?token=firstTokenValue12345")!
		#expect(state.handle(.connectTarget(mode: .remote, origin: origin, initialURL: userinfoURL)) == [.loadURL(origin)])
		#expect(state.serverURL == origin)

		// Invalid POT_REMOTE_URL diagnostic is preserved when Retry is clicked with no serverURL.
		var envError = WindowState(phase: .failed("POT_REMOTE_URL invalid"), mode: .remote, serverURL: nil)
		#expect(envError.handle(.retryRequested) == [])
		#expect(envError.phase == .failed("POT_REMOTE_URL invalid"))

		// Repeated 401/sign-out always uncovers the server's sign-in form without auth-retry lockout.
		#expect(state.handle(.pageSignedOut) == [.clearCover])
		#expect(state.phase == .awaitingSignIn)
		#expect(state.phase.isShown)
		#expect(state.handle(.bridgeReady) == [.clearCover])
		#expect(state.phase == .ready)
		#expect(state.handle(.pageSignedOut) == [.clearCover])
		#expect(state.phase == .awaitingSignIn)
		#expect(state.handle(.pageSignedOut) == [.clearCover])
		#expect(state.phase == .awaitingSignIn)

		// Failure during POST /signin from awaitingSignIn surfaces failed cover; Retry reloads canonical origin.
		#expect(state.handle(.signInFailed("Network offline")) == [])
		#expect(state.phase == .failed("Network offline"))
		#expect(state.handle(.retryRequested) == [.reloadRoot(serverURL: origin)])
		#expect(state.phase == .loading)

		// Reconnecting to the same origin with a fresh one-time signInURL loads tok2 and preserves serverURL == origin.
		#expect(state.handle(.connectTarget(mode: .remote, origin: origin, initialURL: tok2)) == [.loadURL(tok2)])
		#expect(state.serverURL == origin)
		#expect(state.phase == .loading)
	}

	@Test("GlobalHotKey presets, preference parsing, status titles, and store corruption cleanup")
	func globalHotKeyConfigAndStore() {
		final class MemoryBox: @unchecked Sendable {
			private let lock = NSLock()
			var data: [String: String] = [:]
			func get(_ key: String) -> String? {
				lock.lock()
				defer { lock.unlock() }
				return data[key]
			}
			func set(_ value: String?, _ key: String) {
				lock.lock()
				defer { lock.unlock() }
				data[key] = value
			}
		}

		let presets = GlobalHotKeyPreset.allCases
		#expect(presets.count == 4)
		#expect(GlobalHotKeyPreset.default == .optionCommandP)
		#expect(Set(presets.map(\.rawValue)).count == presets.count)
		#expect(Set(presets.map(\.displayTitle)).count == presets.count)
		let combos = Set(presets.map { "\($0.keyCode):\($0.modifiers.rawValue)" })
		#expect(combos.count == presets.count)
		for preset in presets {
			#expect(preset.keyCode == 35 || preset.keyCode == 49)
			#expect(!preset.modifiers.isEmpty)
			#expect(GlobalHotKeyPreference.parseStorageValue(preset.storageValue) == .enabled(preset))
		}
		#expect(GlobalHotKeyPreference.parseStorageValue("disabled") == .disabled)
		for bad in ["", "OPTION+COMMAND+P", "command+q", "none", " option+command+p"] {
			#expect(GlobalHotKeyPreference.parseStorageValue(bad) == nil)
		}

		#expect(GlobalHotKeyStatus.disabled.submenuTitle == "Global Shortcut")
		#expect(GlobalHotKeyStatus.registered(.optionCommandP).submenuTitle == "Global Shortcut (⌥⌘P)")
		#expect(
			GlobalHotKeyStatus.unavailable(.controlOptionSpace, status: -9876).submenuTitle
				== "Global Shortcut (⌃⌥Space Unavailable)"
		)

		let box = MemoryBox()
		let store = GlobalHotKeyStore(read: { box.get($0) }, write: { box.set($0, $1) })
		#expect(store.load() == .enabled(.optionCommandP))

		store.save(.enabled(.controlOptionSpace))
		#expect(box.get(GlobalHotKeyStore.preferenceKey) == "control+option+space")
		#expect(store.load() == .enabled(.controlOptionSpace))

		store.save(.disabled)
		#expect(box.get(GlobalHotKeyStore.preferenceKey) == "disabled")
		#expect(store.load() == .disabled)

		box.set("not-a-valid-preset", GlobalHotKeyStore.preferenceKey)
		#expect(store.load() == .enabled(.optionCommandP))
		#expect(box.get(GlobalHotKeyStore.preferenceKey) == nil)
	}
}
