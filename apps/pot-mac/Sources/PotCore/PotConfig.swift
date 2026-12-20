// Paths and identifiers for one local Pot installation (no UI imports; pure Foundation).
import Foundation

/// Resolved filesystem layout and LaunchAgent identifiers for a local Pot server.
public struct PotConfig: Sendable, Equatable {
	/// macOS LaunchAgent label matching `src/core/service-files.ts` (`LAUNCHD_LABEL`).
	public static let launchdLabel = "com.pot.pibot"

	public let repoRoot: URL
	public let dataDir: URL
	public let homeDir: URL

	public var stateDir: URL { dataDir.appending(path: "state", directoryHint: .isDirectory) }
	public var serverJsonURL: URL { stateDir.appending(path: "server.json", directoryHint: .notDirectory) }
	public var logURL: URL { stateDir.appending(path: "server.log", directoryHint: .notDirectory) }
	public var potCLIURL: URL { repoRoot.appending(path: "scripts/pot.sh", directoryHint: .notDirectory) }
	public var loginCLIURL: URL { repoRoot.appending(path: "scripts/login-cli.ts", directoryHint: .notDirectory) }
	public var launchdPlistURL: URL {
		homeDir
			.appending(path: "Library/LaunchAgents", directoryHint: .isDirectory)
			.appending(path: "\(Self.launchdLabel).plist", directoryHint: .notDirectory)
	}

	public init(repoRoot: URL, dataDir: URL, homeDir: URL) {
		self.repoRoot = repoRoot.standardizedFileURL
		self.dataDir = dataDir.standardizedFileURL
		self.homeDir = homeDir.standardizedFileURL
	}

	/// Resolve installation root and data directory from environment, installed location, or enclosing checkout.
	public static func resolve(
		environment: [String: String] = ProcessInfo.processInfo.environment,
		homeDir: URL = FileManager.default.homeDirectoryForCurrentUser,
		currentDirectory: URL = URL(fileURLWithPath: FileManager.default.currentDirectoryPath),
		bundleURL: URL = Bundle.main.bundleURL,
		fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }
	) -> PotConfig {
		let repoRoot = resolveRepoRoot(
			environment: environment,
			homeDir: homeDir,
			currentDirectory: currentDirectory,
			bundleURL: bundleURL,
			fileExists: fileExists
		)
		let dataDir: URL
		if let raw = environment["PI_BOT_DATA"]?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
			dataDir = URL(fileURLWithPath: NSString(string: raw).expandingTildeInPath, isDirectory: true)
		} else {
			dataDir = repoRoot.appending(path: "data", directoryHint: .isDirectory)
		}
		return PotConfig(repoRoot: repoRoot, dataDir: dataDir, homeDir: homeDir)
	}

	private static func resolveRepoRoot(
		environment: [String: String],
		homeDir: URL,
		currentDirectory: URL,
		bundleURL: URL,
		fileExists: (String) -> Bool
	) -> URL {
		if let raw = environment["PI_BOT_HOME"]?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
			return URL(fileURLWithPath: NSString(string: raw).expandingTildeInPath, isDirectory: true)
		}
		let installed = homeDir.appending(path: ".local/share/pi-bot", directoryHint: .isDirectory)
		if isPotRoot(installed, fileExists: fileExists) {
			return installed
		}
		if let found = searchUpward(from: bundleURL, fileExists: fileExists) {
			return found
		}
		if let found = searchUpward(from: currentDirectory, fileExists: fileExists) {
			return found
		}
		return installed
	}

	private static func searchUpward(from start: URL, fileExists: (String) -> Bool) -> URL? {
		var dir = start.standardizedFileURL
		for _ in 0..<8 {
			if isPotRoot(dir, fileExists: fileExists) {
				return dir
			}
			let parent = dir.deletingLastPathComponent()
			if parent.path == dir.path {
				return nil
			}
			dir = parent
		}
		return nil
	}

	private static func isPotRoot(_ dir: URL, fileExists: (String) -> Bool) -> Bool {
		let pkg = dir.appending(path: "package.json").path
		let cli = dir.appending(path: "scripts/pot.sh").path
		return fileExists(pkg) && fileExists(cli)
	}
}
