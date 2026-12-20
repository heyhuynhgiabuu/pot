// Pure command specs and sign-in URL validation for controlling the local Pot daemon (`launchctl` + `pot login`).
import Foundation

/// A concrete executable invocation (no shell interpolation).
public struct CommandSpec: Sendable, Equatable {
	public let executable: String
	public let arguments: [String]

	public init(executable: String, arguments: [String]) {
		self.executable = executable
		self.arguments = arguments
	}
}

/// Pure builders and parsers for LaunchAgent control and `pot login --token-only`.
public enum DaemonController {
	public static let launchctlPath = "/bin/launchctl"

	/// LaunchAgent domain target (`gui/<uid>`).
	public static func launchdDomain(uid: UInt32) -> String {
		"gui/\(uid)"
	}

	/// Full LaunchAgent service target (`gui/<uid>/com.pot.pibot`).
	public static func launchdServiceTarget(uid: UInt32, label: String = PotConfig.launchdLabel) -> String {
		"\(launchdDomain(uid: uid))/\(label)"
	}

	/// `launchctl print gui/<uid>/com.pot.pibot` to inspect whether launchd currently tracks the service.
	public static func printServiceCommand(uid: UInt32) -> CommandSpec {
		CommandSpec(executable: launchctlPath, arguments: ["print", launchdServiceTarget(uid: uid)])
	}

	/// `launchctl bootstrap gui/<uid> <plistPath>` to load and start the LaunchAgent.
	public static func bootstrapCommand(uid: UInt32, plistURL: URL) -> CommandSpec {
		CommandSpec(executable: launchctlPath, arguments: ["bootstrap", launchdDomain(uid: uid), plistURL.path])
	}

	/// `launchctl kickstart -k gui/<uid>/com.pot.pibot` to restart an already-loaded LaunchAgent.
	public static func kickstartCommand(uid: UInt32) -> CommandSpec {
		CommandSpec(executable: launchctlPath, arguments: ["kickstart", "-k", launchdServiceTarget(uid: uid)])
	}

	/// `launchctl bootout gui/<uid>/com.pot.pibot` to stop and unload the LaunchAgent.
	public static func bootoutCommand(uid: UInt32) -> CommandSpec {
		CommandSpec(executable: launchctlPath, arguments: ["bootout", launchdServiceTarget(uid: uid)])
	}

	/// Command to mint a one-time sign-in token via `scripts/login-cli.ts --token-only` (no server restart).
	public static func loginTokenCommand(nodeExecutable: String, config: PotConfig) -> CommandSpec {
		CommandSpec(
			executable: nodeExecutable,
			arguments: [config.loginCLIURL.path, "--token-only"]
		)
	}

	/// Command to start Pot in the foreground (managed child process fallback when no LaunchAgent is installed).
	public static func startServerCommand(nodeExecutable: String, config: PotConfig) -> CommandSpec {
		let entry = config.repoRoot.appending(path: "src/server.ts").path
		return CommandSpec(executable: nodeExecutable, arguments: [entry])
	}

	/// Extract and validate the bare base64url one-time sign-in token printed by `pot login --token-only`.
	public static func parseLoginToken(stdout: String) -> String? {
		let lines = stdout
			.split(whereSeparator: \.isNewline)
			.map { $0.trimmingCharacters(in: .whitespaces) }
			.filter { !$0.isEmpty }
		guard let token = lines.last else { return nil }
		guard (16...200).contains(token.count) else { return nil }
		let allowed = token.unicodeScalars.allSatisfy { scalar in
			let v = scalar.value
			return (v >= 0x30 && v <= 0x39)
				|| (v >= 0x41 && v <= 0x5A)
				|| (v >= 0x61 && v <= 0x7A)
				|| v == 0x2D
				|| v == 0x5F
		}
		return allowed ? token : nil
	}

	/// Build the one-time `/signin?token=<token>` URL only for a verified loopback server origin and valid token.
	public static func buildSignInURL(serverURL: URL, token: String) -> URL? {
		guard PotServerInfo.isLoopbackURL(serverURL), let clean = parseLoginToken(stdout: token) else {
			return nil
		}
		guard var components = URLComponents(url: serverURL, resolvingAgainstBaseURL: false) else {
			return nil
		}
		components.user = nil
		components.password = nil
		components.path = "/signin"
		components.fragment = nil
		components.queryItems = [URLQueryItem(name: "token", value: clean)]
		return components.url
	}
}
