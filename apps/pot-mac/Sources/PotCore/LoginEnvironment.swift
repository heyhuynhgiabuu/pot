// Login-shell PATH helper so a Finder-launched Pot.app finds Homebrew, Node, ~/.local/bin, and tailscale.
// Inspired by upstream apps/p4-mac/PiKit/Sources/Pi/LoginEnvironment.swift.
#if os(macOS)
import Darwin
#endif
import Foundation

/// Resolves and merges PATH entries cleanly without duplicates.
public enum LoginEnvironment {
	/// Default tool search paths appended on macOS when missing from Finder's minimal launchd PATH.
	public static func fallbackPaths(homeDir: URL = FileManager.default.homeDirectoryForCurrentUser) -> [String] {
		[
			homeDir.appending(path: ".local/bin").path,
			"/opt/homebrew/bin",
			"/opt/homebrew/sbin",
			"/usr/local/bin",
			"/usr/bin",
			"/bin",
			"/usr/sbin",
			"/sbin",
		]
	}

	/// Deduplicate and append fallback PATH entries onto `base` while preserving original priority order.
	public static func mergePath(_ base: String?, fallback: [String]) -> String {
		var seen = Set<String>()
		var out: [String] = []
		let rawEntries = (base ?? "").split(separator: ":").map(String.init) + fallback
		for entry in rawEntries {
			let trimmed = entry.trimmingCharacters(in: .whitespacesAndNewlines)
			guard !trimmed.isEmpty, trimmed.hasPrefix("/"), seen.insert(trimmed).inserted else {
				continue
			}
			out.append(trimmed)
		}
		return out.joined(separator: ":")
	}

	/// Build a child process environment dictionary with a usable `PATH` and optional `PI_BOT_DATA`.
	public static func childEnvironment(
		base: [String: String] = ProcessInfo.processInfo.environment,
		config: PotConfig,
		shellPath: String? = nil
	) -> [String: String] {
		var env = base
		let initial = shellPath ?? base["PATH"]
		env["PATH"] = mergePath(initial, fallback: fallbackPaths(homeDir: config.homeDir))
		env["PI_BOT_HOME"] = config.repoRoot.path
		env["PI_BOT_DATA"] = config.dataDir.path
		return env
	}

	private static let pathStartMarker = "__POT_PATH_START__"
	private static let pathEndMarker = "__POT_PATH_END__"

	/// Extract `$PATH` from between sentinel markers so noisy shell startup output cannot corrupt the first entry.
	public static func extractMarkedPath(from stdout: String) -> String? {
		guard let startRange = stdout.range(of: pathStartMarker),
			let endRange = stdout.range(of: pathEndMarker, range: startRange.upperBound..<stdout.endIndex)
		else {
			return nil
		}
		let extracted = stdout[startRange.upperBound..<endRange.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
		return extracted.isEmpty ? nil : extracted
	}

	#if os(macOS)
	/// Read the login shell's `PATH` with a hard timeout (terminating slow/hanging shells) and sentinel markers.
	public static func readLoginShellPath(
		shell: String = ProcessInfo.processInfo.environment["SHELL"] ?? "/bin/zsh",
		timeoutSeconds: Double = 2.0
	) -> String? {
		guard shell.hasPrefix("/"), FileManager.default.isExecutableFile(atPath: shell) else {
			return nil
		}
		let process = Process()
		process.executableURL = URL(fileURLWithPath: shell)
		process.arguments = ["-lc", "printf '%s%s%s' '\(pathStartMarker)' \"$PATH\" '\(pathEndMarker)'"]
		let pipe = Pipe()
		process.standardOutput = pipe
		process.standardError = FileHandle.nullDevice
		process.standardInput = FileHandle.nullDevice

		let readHandle = pipe.fileHandleForReading
		let ioQueue = DispatchQueue(label: "com.pot.pibot.login-path")
		final class Collector: @unchecked Sendable {
			private let lock = NSLock()
			private var data = Data()
			private var closed = false
			func append(_ chunk: Data) {
				lock.lock()
				if !closed { data.append(chunk) }
				lock.unlock()
			}
			func closeOnce(_ handle: FileHandle) {
				lock.lock()
				let shouldClose = !closed
				closed = true
				lock.unlock()
				if shouldClose {
					handle.readabilityHandler = nil
					try? handle.close()
				}
			}
			func snapshot() -> Data {
				lock.lock()
				defer { lock.unlock() }
				return data
			}
		}
		let collector = Collector()
		let exitDone = DispatchSemaphore(value: 0)
		let eofDone = DispatchSemaphore(value: 0)
		final class OnceSignal: @unchecked Sendable {
			private let lock = NSLock()
			private var fired = false
			private let sem: DispatchSemaphore
			init(_ sem: DispatchSemaphore) { self.sem = sem }
			func fire() {
				lock.lock()
				let shouldFire = !fired
				fired = true
				lock.unlock()
				if shouldFire { sem.signal() }
			}
		}
		let eofSignal = OnceSignal(eofDone)
		// Assign handlers before run() so fast-exiting shells cannot miss termination notification.
		process.terminationHandler = { _ in exitDone.signal() }
		readHandle.readabilityHandler = { handle in
			let chunk = handle.availableData
			if chunk.isEmpty {
				ioQueue.async {
					collector.closeOnce(handle)
					eofSignal.fire()
				}
			} else {
				ioQueue.async {
					collector.append(chunk)
				}
			}
		}
		do {
			try process.run()
		} catch {
			ioQueue.sync {
				collector.closeOnce(readHandle)
				eofSignal.fire()
			}
			return nil
		}

		if exitDone.wait(timeout: .now() + timeoutSeconds) == .timedOut {
			process.terminate()
			if exitDone.wait(timeout: .now() + 0.5) == .timedOut, process.isRunning {
				kill(process.processIdentifier, SIGKILL)
				_ = exitDone.wait(timeout: .now() + 0.5)
			}
			ioQueue.sync {
				collector.closeOnce(readHandle)
				eofSignal.fire()
			}
			return nil
		}
		if eofDone.wait(timeout: .now() + 0.5) == .timedOut {
			ioQueue.sync {
				collector.closeOnce(readHandle)
				eofSignal.fire()
			}
		} else {
			ioQueue.sync {
				collector.closeOnce(readHandle)
			}
		}
		guard process.terminationStatus == 0,
			let raw = String(data: collector.snapshot(), encoding: .utf8)
		else {
			return nil
		}
		return extractMarkedPath(from: raw)
	}
	#endif

	/// Locate the first executable file named `binary` across `pathEnv`.
	public static func findExecutable(
		named binary: String,
		in pathEnv: String,
		isExecutable: (String) -> Bool = { FileManager.default.isExecutableFile(atPath: $0) }
	) -> String? {
		for dir in pathEnv.split(separator: ":") {
			guard dir.hasPrefix("/") else { continue }
			let candidate = URL(fileURLWithPath: String(dir)).appending(path: binary).path
			if isExecutable(candidate) {
				return candidate
			}
		}
		return nil
	}
}
