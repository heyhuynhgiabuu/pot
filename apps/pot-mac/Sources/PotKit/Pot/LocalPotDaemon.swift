// Manages the local Pot server daemon (`launchctl` when `com.pot.pibot.plist` exists, else a managed child process),
// polls `<stateDir>/server.json`, and mints one-time `/signin?token=...` links via `scripts/login-cli.ts`.
import Darwin
import Foundation
import PotCore

/// Current state of the local Pot server process.
public enum LocalPotStatus: Sendable, Equatable {
	case stopped
	case starting
	case stopping
	case running(PotServerInfo)
	case failed(String)
}

@MainActor
public final class LocalPotDaemon {
	public let config: PotConfig
	public private(set) var status: LocalPotStatus = .stopped {
		didSet {
			if status != oldValue {
				onStatusChange?(status)
			}
		}
	}
	public var onStatusChange: ((LocalPotStatus) -> Void)?

	private var shellPath: String?
	private var shellPathTask: Task<String?, Never>?
	private var pollTimer: Timer?
	private var managedChild: Process?
	private var retiringChild: Process?
	private var lifecycleTask: Task<Void, Never>?
	private var lifecycleGeneration: UInt64 = 0

	public init(
		config: PotConfig,
		shellPathReader: @escaping @Sendable () -> String? = { LoginEnvironment.readLoginShellPath(timeoutSeconds: 2.0) }
	) {
		self.config = config
		// Resolve login-shell PATH off the main thread with a hard timeout so launch never stalls.
		self.shellPathTask = Task.detached {
			shellPathReader()
		}
	}

	/// Start periodic `server.json` polling (unref-safe on main run loop).
	public func startMonitoring() {
		refresh()
		guard pollTimer == nil else { return }
		let timer = Timer.scheduledTimer(withTimeInterval: 3.0, repeats: true) { [weak self] _ in
			Task { @MainActor [weak self] in
				self?.refresh()
			}
		}
		pollTimer = timer
	}

	public func stopMonitoring() {
		pollTimer?.invalidate()
		pollTimer = nil
	}

	/// Check `<stateDir>/server.json` immediately and update `status`.
	@discardableResult
	public func refresh() -> LocalPotStatus {
		if lifecycleTask != nil {
			return status
		}
		if let live = PotServerInfo.readLive(from: config.serverJsonURL) {
			status = .running(live)
			return status
		}
		if case .failed = status {
			return status
		}
		status = .stopped
		return status
	}

	/// Start Pot via LaunchAgent if installed, otherwise spawn `node src/server.ts` as a managed child.
	public func start() {
		if lifecycleTask != nil { return }
		if PotServerInfo.readLive(from: config.serverJsonURL) != nil {
			refresh()
			return
		}
		runLifecycle(initialStatus: .starting) { [weak self] gen in
			guard let self else { return }
			do {
				let info = try await self.performStart(generation: gen)
				guard self.isCurrent(gen) else { return }
				self.status = .running(info)
			} catch is CancellationError {
				return
			} catch {
				guard self.isCurrent(gen) else { return }
				self.status = .failed(error.localizedDescription)
			}
		}
	}

	/// Restart Pot (`launchctl kickstart -k` if LaunchAgent is loaded, else cleanly await child exit then start).
	public func restart() {
		let previousPid = PotServerInfo.readLive(from: config.serverJsonURL)?.pid
		runLifecycle(initialStatus: .starting) { [weak self] gen in
			guard let self else { return }
			await self.terminateManagedChildAndWait(generation: gen)
			guard self.isCurrent(gen) else { return }
			guard self.retiringChild == nil else {
				self.status = .failed("Previous Pot process is still shutting down.")
				return
			}
			let uid = getuid()
			if self.hasLaunchAgent, await self.isLaunchAgentLoaded(uid: uid) {
				guard self.isCurrent(gen) else { return }
				let env = await self.resolvedChildEnv()
				guard self.isCurrent(gen) else { return }
				let result = await Self.runCommand(
					DaemonController.kickstartCommand(uid: uid),
					env: env,
					cwd: self.config.repoRoot
				)
				guard self.isCurrent(gen) else { return }
				if result.status != 0 {
					let detail = result.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
					self.status = .failed(detail.isEmpty ? "launchctl failed to restart Pot." : detail)
					return
				}
				if let info = await self.waitForServer(
					timeoutSeconds: 20,
					avoidPid: previousPid,
					watchChild: nil,
					generation: gen
				) {
					guard self.isCurrent(gen) else { return }
					self.status = .running(info)
				} else if self.isCurrent(gen) {
					self.status = .failed("Pot did not answer after restart. Check server.log.")
				}
				return
			}

			guard self.isCurrent(gen) else { return }
			do {
				let info = try await self.performStart(generation: gen, terminateExisting: false)
				guard self.isCurrent(gen) else { return }
				self.status = .running(info)
			} catch is CancellationError {
				return
			} catch {
				guard self.isCurrent(gen) else { return }
				self.status = .failed(error.localizedDescription)
			}
		}
	}

	/// Stop the managed child process or unload the LaunchAgent (serialized with start/restart).
	public func stop() {
		runLifecycle(initialStatus: .stopping) { [weak self] gen in
			guard let self else { return }
			await self.terminateManagedChildAndWait(generation: gen)
			guard self.isCurrent(gen) else { return }
			let uid = getuid()
			if self.hasLaunchAgent, await self.isLaunchAgentLoaded(uid: uid) {
				guard self.isCurrent(gen) else { return }
				let env = await self.resolvedChildEnv()
				guard self.isCurrent(gen) else { return }
				_ = await Self.runCommand(
					DaemonController.bootoutCommand(uid: uid),
					env: env,
					cwd: self.config.repoRoot
				)
			}
			guard self.isCurrent(gen) else { return }
			if self.retiringChild != nil {
				self.status = .failed("Previous Pot process is still shutting down.")
			} else {
				self.status = .stopped
			}
		}
	}

	/// Mint a fresh one-time `/signin?token=...` URL using `scripts/login-cli.ts --token-only` (no restart).
	public func mintSignInURL(for serverURL: URL) async throws -> URL {
		let env = await resolvedChildEnv()
		guard let node = resolveNode(in: env) else {
			throw DaemonError.message("Could not find Node.js (24.24.0+ or 26.15.1+) in PATH. Install Node or check your shell profile.")
		}
		guard FileManager.default.fileExists(atPath: config.loginCLIURL.path) else {
			throw DaemonError.message("Pot installation not found at \(config.repoRoot.path).")
		}
		let result = await Self.runCommand(
			DaemonController.loginTokenCommand(nodeExecutable: node, config: config),
			env: env,
			cwd: config.repoRoot
		)
		guard result.status == 0,
			let token = DaemonController.parseLoginToken(stdout: result.stdout),
			let url = DaemonController.buildSignInURL(serverURL: serverURL, token: token)
		else {
			let detail = result.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
			throw DaemonError.message(detail.isEmpty ? "Could not mint a sign-in link from Pot." : detail)
		}
		return url
	}

	/// Terminate any child process started directly by this app on Quit (leaves LaunchAgent running).
	public func shutdownManagedChild() {
		stopMonitoring()
		shellPathTask?.cancel()
		shellPathTask = nil
		lifecycleGeneration &+= 1
		lifecycleTask?.cancel()
		lifecycleTask = nil
		for child in [managedChild, retiringChild].compactMap({ $0 }) where child.isRunning {
			child.terminate()
		}
		managedChild = nil
		retiringChild = nil
	}

	private func runLifecycle(
		initialStatus: LocalPotStatus,
		operation: @escaping @MainActor (UInt64) async -> Void
	) {
		lifecycleGeneration &+= 1
		let gen = lifecycleGeneration
		lifecycleTask?.cancel()
		status = initialStatus
		lifecycleTask = Task { @MainActor [weak self] in
			await operation(gen)
			guard let self, self.lifecycleGeneration == gen else { return }
			self.lifecycleTask = nil
		}
	}

	private func isCurrent(_ generation: UInt64) -> Bool {
		!Task.isCancelled && lifecycleGeneration == generation
	}

	private var hasLaunchAgent: Bool {
		FileManager.default.fileExists(atPath: config.launchdPlistURL.path)
	}

	private func isLaunchAgentLoaded(uid: UInt32) async -> Bool {
		let env = await resolvedChildEnv()
		let result = await Self.runCommand(
			DaemonController.printServiceCommand(uid: uid),
			env: env,
			cwd: config.repoRoot
		)
		return result.status == 0
	}

	private func resolvedChildEnv() async -> [String: String] {
		if shellPath == nil, let task = shellPathTask {
			shellPath = await task.value
			shellPathTask = nil
		}
		return LoginEnvironment.childEnvironment(config: config, shellPath: shellPath)
	}

	private func resolveNode(in env: [String: String]) -> String? {
		LoginEnvironment.findExecutable(named: "node", in: env["PATH"] ?? "")
	}

	private func terminateManagedChildAndWait(generation gen: UInt64) async {
		if let child = managedChild {
			managedChild = nil
			retiringChild = child
			if child.isRunning {
				child.terminate()
			}
		}
		guard let child = retiringChild else { return }
		let deadline = Date().addingTimeInterval(5.0)
		while child.isRunning && Date() < deadline {
			guard isCurrent(gen) else { return }
			do {
				try await Task.sleep(for: .milliseconds(100))
			} catch {
				return
			}
		}
		guard isCurrent(gen) else { return }
		if child.isRunning {
			kill(child.processIdentifier, SIGKILL)
			let killDeadline = Date().addingTimeInterval(1.0)
			while child.isRunning && Date() < killDeadline {
				guard isCurrent(gen) else { return }
				do {
					try await Task.sleep(for: .milliseconds(50))
				} catch {
					return
				}
			}
		}
		if retiringChild === child && !child.isRunning {
			retiringChild = nil
		}
	}

	private func performStart(generation gen: UInt64, terminateExisting: Bool = true) async throws -> PotServerInfo {
		if terminateExisting {
			await terminateManagedChildAndWait(generation: gen)
			guard isCurrent(gen) else { throw CancellationError() }
		}
		guard retiringChild == nil else {
			throw DaemonError.message("Previous Pot process is still shutting down.")
		}
		let env = await resolvedChildEnv()
		guard isCurrent(gen) else { throw CancellationError() }
		let uid = getuid()
		if hasLaunchAgent {
			let loaded = await isLaunchAgentLoaded(uid: uid)
			guard isCurrent(gen) else { throw CancellationError() }
			let cmd = loaded
				? DaemonController.kickstartCommand(uid: uid)
				: DaemonController.bootstrapCommand(uid: uid, plistURL: config.launchdPlistURL)
			let result = await Self.runCommand(cmd, env: env, cwd: config.repoRoot)
			guard isCurrent(gen) else { throw CancellationError() }
			if result.status != 0 {
				let detail = result.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
				throw DaemonError.message(detail.isEmpty ? "launchctl failed to start Pot." : detail)
			}
			if let info = await waitForServer(
				timeoutSeconds: 20,
				avoidPid: nil,
				watchChild: nil,
				generation: gen
			) {
				return info
			}
			guard isCurrent(gen) else { throw CancellationError() }
			throw DaemonError.message("Pot LaunchAgent started, but server.json did not appear. Check server.log.")
		}

		guard let node = resolveNode(in: env) else {
			throw DaemonError.message("Could not find Node.js (24.24.0+ or 26.15.1+) in PATH. Run `pot start` or install Node.")
		}
		let spec = DaemonController.startServerCommand(nodeExecutable: node, config: config)
		guard FileManager.default.fileExists(atPath: spec.arguments.first ?? "") else {
			throw DaemonError.message("Pot installation not found at \(config.repoRoot.path).")
		}
		try? FileManager.default.createDirectory(
			at: config.stateDir,
			withIntermediateDirectories: true,
			attributes: [.posixPermissions: 0o700]
		)
		let logPath = config.logURL.path
		if !FileManager.default.fileExists(atPath: logPath) {
			FileManager.default.createFile(atPath: logPath, contents: nil, attributes: [.posixPermissions: 0o600])
		}
		let logHandle = FileHandle(forWritingAtPath: logPath)
		logHandle?.seekToEndOfFile()

		let child = Process()
		child.executableURL = URL(fileURLWithPath: spec.executable)
		child.arguments = spec.arguments
		child.currentDirectoryURL = config.repoRoot
		child.environment = env
		child.standardInput = FileHandle.nullDevice
		child.standardOutput = logHandle ?? FileHandle.nullDevice
		child.standardError = logHandle ?? FileHandle.nullDevice
		child.terminationHandler = { [weak self, weak child] _ in
			Task { @MainActor [weak self] in
				guard let self, let child else { return }
				if self.retiringChild === child {
					self.retiringChild = nil
				}
				guard self.managedChild === child else { return }
				self.managedChild = nil
				self.refresh()
			}
		}
		try child.run()
		managedChild = child
		if let info = await waitForServer(
			timeoutSeconds: 25,
			avoidPid: nil,
			watchChild: child,
			generation: gen
		) {
			return info
		}
		guard isCurrent(gen) else { throw CancellationError() }
		if !child.isRunning {
			throw DaemonError.message("Pot exited before becoming ready (status \(child.terminationStatus)). Check server.log.")
		}
		throw DaemonError.message("Pot did not become ready within 25 seconds. Check server.log.")
	}

	private func waitForServer(
		timeoutSeconds: Double,
		avoidPid: Int32?,
		watchChild: Process?,
		generation gen: UInt64
	) async -> PotServerInfo? {
		let deadline = Date().addingTimeInterval(timeoutSeconds)
		var fallbackMatch: PotServerInfo?
		while Date() < deadline {
			guard isCurrent(gen) else { return nil }
			if let watchChild, !watchChild.isRunning {
				return nil
			}
			if let info = PotServerInfo.readLive(from: config.serverJsonURL) {
				if let avoidPid, info.pid == avoidPid {
					fallbackMatch = info
				} else {
					return info
				}
			}
			try? await Task.sleep(for: .milliseconds(250))
		}
		// Only return fallbackMatch if that server process is still actually alive.
		guard isCurrent(gen), let fallbackMatch else { return nil }
		return PotServerInfo.isProcessAlive(fallbackMatch.pid) ? fallbackMatch : nil
	}

	private struct CommandResult: Sendable {
		let status: Int32
		let stdout: String
		let stderr: String
	}

	private static func runCommand(
		_ spec: CommandSpec,
		env: [String: String],
		cwd: URL
	) async -> CommandResult {
		let process = Process()
		process.executableURL = URL(fileURLWithPath: spec.executable)
		process.arguments = spec.arguments
		process.currentDirectoryURL = cwd
		process.environment = env
		process.standardInput = FileHandle.nullDevice
		let outPipe = Pipe()
		let errPipe = Pipe()
		process.standardOutput = outPipe
		process.standardError = errPipe
		do {
			try process.run()
		} catch {
			return CommandResult(status: -1, stdout: "", stderr: error.localizedDescription)
		}
		// Drain stdout and stderr concurrently so >64 KB stderr cannot deadlock waiting for stdout EOF.
		let outHandle = outPipe.fileHandleForReading
		let errHandle = errPipe.fileHandleForReading
		async let outData = Task.detached(priority: .utility) { outHandle.readDataToEndOfFile() }.value
		async let errData = Task.detached(priority: .utility) { errHandle.readDataToEndOfFile() }.value
		let status = await Task.detached(priority: .utility) {
			process.waitUntilExit()
			return process.terminationStatus
		}.value
		let (stdoutBytes, stderrBytes) = await (outData, errData)
		return CommandResult(
			status: status,
			stdout: String(data: stdoutBytes, encoding: .utf8) ?? "",
			stderr: String(data: stderrBytes, encoding: .utf8) ?? ""
		)
	}
}

private enum DaemonError: LocalizedError {
	case message(String)
	var errorDescription: String? {
		switch self {
		case .message(let text): return text
		}
	}
}
