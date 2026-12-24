// NSApplicationDelegate orchestrating PotConfig, lazy LocalPotDaemon, Remote server mode, Menu Bar item,
// multi-window management, Connect to Server sheet, appearance synchronization, and clean teardown.
import AppKit
import Foundation
import PotCore

@MainActor
public final class PotAppDelegate: NSObject, NSApplicationDelegate {
	public let config: PotConfig
	public let targetStore: ServerTargetStore
	public let hotKeyStore: GlobalHotKeyStore
	public private(set) var target: ServerTarget
	public private(set) var envFailureMessage: String?
	public private(set) var daemon: LocalPotDaemon?
	public private(set) var hotKeyController: GlobalHotKeyController?
	public let notifications = LocalNotifications()

	private var menuBarItem: MenuBarItem?
	private var hotKeyMenuController: HotKeySubmenuController?
	private weak var mainMenuHotKeyItem: NSMenuItem?
	private var windows: [PotWindowController] = []
	private weak var lastMainWindow: PotWindowController?
	private var connectSheet: ConnectServerSheetController?

	public override init() {
		let config = PotConfig.resolve()
		let targetStore = ServerTargetStore.standard()
		self.config = config
		self.targetStore = targetStore
		self.hotKeyStore = GlobalHotKeyStore.standard()
		switch targetStore.resolve() {
		case .resolved(let resolved):
			self.target = resolved
			self.envFailureMessage = nil
		case .invalidEnvironment(let message):
			self.target = .local
			self.envFailureMessage = message
		}
		super.init()
	}

	public func applicationDidFinishLaunching(_ notification: Notification) {
		NSApp.setActivationPolicy(.regular)
		let hotKey = GlobalHotKeyController(store: hotKeyStore) { [weak self] in
			self?.showMainWindow(nil)
		}
		hotKey.onStatusChange = { [weak self] status in
			self?.mainMenuHotKeyItem?.title = status.submenuTitle
		}
		let menuController = HotKeySubmenuController(
			controller: hotKey,
			target: self,
			action: #selector(selectGlobalHotKey(_:))
		)
		hotKeyController = hotKey
		hotKeyMenuController = menuController

		let builtMenu = MainMenu.build(delegate: self, hotKeyMenuController: menuController)
		mainMenuHotKeyItem = builtMenu.hotKeyMenuItem
		NSApp.mainMenu = builtMenu.menu
		hotKey.start()
		mainMenuHotKeyItem?.title = hotKey.status.submenuTitle
		notifications.requestPermissionIfBundled()

		if target == .local && envFailureMessage == nil {
			startLocalDaemonMonitoring()
		}
		menuBarItem = MenuBarItem(delegate: self, hotKeyMenuController: menuController)
		openWindow()
		NSApp.activate(ignoringOtherApps: true)
	}

	public func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
		false
	}

	public func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
		if !flag {
			showMainWindow(nil)
		}
		return true
	}

	public func applicationWillTerminate(_ notification: Notification) {
		hotKeyController?.stop()
		tearDownLocalDaemon()
	}

	@objc public func showMainWindow(_ sender: Any?) {
		NSApp.unhide(sender)
		if let existing = lastMainWindow ?? windows.first {
			if existing.window?.isMiniaturized == true {
				existing.window?.deminiaturize(sender)
			}
			existing.showWindow(sender)
			existing.window?.makeKeyAndOrderFront(sender)
		} else {
			openWindow()
		}
		NSApp.activate(ignoringOtherApps: true)
	}

	@objc public func selectGlobalHotKey(_ sender: NSMenuItem) {
		guard let raw = sender.representedObject as? NSString,
			let next = GlobalHotKeyPreference.parseStorageValue(raw as String)
		else {
			return
		}
		hotKeyController?.select(next)
	}

	@objc public func newWindow(_ sender: Any?) {
		openWindow()
		NSApp.activate(ignoringOtherApps: true)
	}

	@objc public func connectToServer(_ sender: Any?) {
		if let existing = connectSheet, existing.window?.sheetParent != nil {
			NSApp.activate(ignoringOtherApps: true)
			existing.window?.sheetParent?.makeKeyAndOrderFront(sender)
			existing.window?.makeKeyAndOrderFront(sender)
			return
		}
		showMainWindow(sender)
		guard let parentWindow = activeWindowController()?.window else { return }
		let currentMode: WindowMode = envFailureMessage != nil ? .remote : target.mode
		let sheet = ConnectServerSheetController(
			currentMode: currentMode,
			lastRemoteOrigin: targetStore.lastRemoteOrigin() ?? target.remoteOrigin
		)
		connectSheet = sheet
		sheet.present(on: parentWindow) { [weak self] selection in
			guard let self else { return }
			self.connectSheet = nil
			guard let selection else { return }
			switch selection {
			case .local:
				self.applyTarget(.local)
			case .remote(let parsed):
				self.applyTarget(.remote(origin: parsed.origin), oneTimeSignInURL: parsed.signInURL)
			}
		}
	}

	@objc public func startPot(_ sender: Any?) {
		guard target == .local && envFailureMessage == nil else { return }
		daemon?.start()
	}

	@objc public func restartPot(_ sender: Any?) {
		guard target == .local && envFailureMessage == nil else { return }
		daemon?.restart()
	}

	@objc public func stopPot(_ sender: Any?) {
		guard target == .local && envFailureMessage == nil else { return }
		daemon?.stop()
	}

	@objc public func openInBrowser(_ sender: Any?) {
		if case .remote(let origin) = target, envFailureMessage == nil {
			NSWorkspace.shared.open(origin)
			return
		}
		guard let daemon, case .running(let info) = daemon.status else { return }
		Task { @MainActor in
			let destination = (try? await daemon.mintSignInURL(for: info.url)) ?? info.url
			NSWorkspace.shared.open(destination)
		}
	}

	@objc public func openServerLog(_ sender: Any?) {
		guard target == .local && envFailureMessage == nil else { return }
		let logURL = config.logURL
		if FileManager.default.fileExists(atPath: logURL.path) {
			NSWorkspace.shared.open(logURL)
		} else {
			NSWorkspace.shared.open(config.stateDir)
		}
	}

	@objc public func reloadActiveWindow(_ sender: Any?) {
		activeWindowController()?.reloadPage()
	}

	@objc public func zoomIn(_ sender: Any?) {
		activeWindowController()?.zoomIn()
	}

	@objc public func zoomOut(_ sender: Any?) {
		activeWindowController()?.zoomOut()
	}

	@objc public func resetZoom(_ sender: Any?) {
		activeWindowController()?.resetZoom()
	}

	private func startLocalDaemonMonitoring() {
		if daemon == nil {
			let local = LocalPotDaemon(config: config)
			local.onStatusChange = { [weak self] status in
				guard let self else { return }
				for controller in self.windows {
					controller.syncDaemonStatus(status)
				}
			}
			daemon = local
		}
		daemon?.startMonitoring()
	}

	private func tearDownLocalDaemon() {
		daemon?.onStatusChange = nil
		daemon?.shutdownManagedChild()
		daemon = nil
	}

	private func applyTarget(_ next: ServerTarget, oneTimeSignInURL: URL? = nil) {
		envFailureMessage = nil
		target = next
		targetStore.save(next)
		switch next {
		case .local:
			startLocalDaemonMonitoring()
		case .remote:
			tearDownLocalDaemon()
		}
		let active = activeWindowController() ?? windows.first
		for controller in windows {
			// Pass the one-time sign-in URL to only one window so multiple windows never race to spend the token.
			let tokenURL = controller === active ? oneTimeSignInURL : nil
			controller.switchTarget(next, localStatus: daemon?.status, oneTimeSignInURL: tokenURL)
		}
	}

	private func activeWindowController() -> PotWindowController? {
		if let keyWindow = NSApp.keyWindow,
			let match = windows.first(where: { $0.window === keyWindow })
		{
			return match
		}
		return windows.first
	}

	private func openWindow(initialURL: URL? = nil) {
		let safeInitialURL: URL?
		if let initialURL, let origin = target.remoteOrigin {
			safeInitialURL = PotServerInfo.hasSameCanonicalOrigin(initialURL, origin) ? initialURL : nil
		} else {
			safeInitialURL = initialURL
		}
		let controller = PotWindowController(
			target: target,
			initialLocalStatus: envFailureMessage == nil ? daemon?.status : nil,
			initialURL: safeInitialURL,
			failureMessage: envFailureMessage,
			failureMode: envFailureMessage != nil ? .remote : nil
		)
		controller.onBecomeMain = { [weak self] becameMain in
			self?.lastMainWindow = becameMain
		}
		controller.onClose = { [weak self] closed in
			guard let self else { return }
			if self.lastMainWindow === closed {
				self.lastMainWindow = nil
			}
			self.windows.removeAll { $0 === closed }
		}
		controller.onAppearanceChange = { preference in
			switch preference {
			case .system:
				NSApp.appearance = nil
			case .light:
				NSApp.appearance = NSAppearance(named: .aqua)
			case .dark:
				NSApp.appearance = NSAppearance(named: .darkAqua)
			}
		}
		controller.onBadgeChange = { [weak self] count in
			self?.notifications.setBadgeCount(count)
		}
		controller.onOpenInNewWindow = { [weak self] url in
			self?.openWindow(initialURL: url)
		}
		controller.onOpenLog = { [weak self] in
			self?.openServerLog(nil)
		}
		controller.onStartDaemon = { [weak self] in
			guard let self, self.target == .local && self.envFailureMessage == nil else { return }
			self.daemon?.start()
		}
		controller.onMintSignInURL = { [weak self] serverURL in
			guard let self, self.target == .local, self.envFailureMessage == nil, let daemon = self.daemon else {
				throw URLError(.userAuthenticationRequired)
			}
			return try await daemon.mintSignInURL(for: serverURL)
		}
		controller.onConnectServer = { [weak self] in
			self?.connectToServer(nil)
		}
		windows.append(controller)
		controller.showWindow(nil)
		controller.window?.makeKeyAndOrderFront(nil)
	}
}

extension PotAppDelegate: NSMenuItemValidation {
	public func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
		let isLocal = target == .local && envFailureMessage == nil
		switch menuItem.action {
		case #selector(connectToServer(_:)), #selector(selectGlobalHotKey(_:)):
			return true
		case #selector(startPot(_:)):
			guard isLocal, let daemon else { return false }
			switch daemon.status {
			case .stopped, .failed: return true
			case .running, .starting, .stopping: return false
			}
		case #selector(stopPot(_:)):
			guard isLocal, let daemon else { return false }
			switch daemon.status {
			case .running, .starting: return true
			case .stopped, .stopping, .failed: return false
			}
		case #selector(restartPot(_:)):
			guard isLocal, let daemon else { return false }
			switch daemon.status {
			case .running, .stopped, .failed: return true
			case .starting, .stopping: return false
			}
		case #selector(openInBrowser(_:)):
			if case .remote = target, envFailureMessage == nil { return true }
			if let daemon, case .running = daemon.status { return true }
			return false
		case #selector(openServerLog(_:)):
			return isLocal
		default:
			return true
		}
	}
}
