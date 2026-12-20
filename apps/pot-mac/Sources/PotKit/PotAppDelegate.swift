// NSApplicationDelegate orchestrating PotConfig, LocalPotDaemon, Menu Bar item, multi-window management,
// appearance synchronization, and clean teardown.
import AppKit
import Foundation
import PotCore

@MainActor
public final class PotAppDelegate: NSObject, NSApplicationDelegate {
	public let config: PotConfig
	public let daemon: LocalPotDaemon
	public let notifications = LocalNotifications()

	private var menuBarItem: MenuBarItem?
	private var windows: [PotWindowController] = []

	public override init() {
		let config = PotConfig.resolve()
		self.config = config
		self.daemon = LocalPotDaemon(config: config)
		super.init()
	}

	public func applicationDidFinishLaunching(_ notification: Notification) {
		NSApp.setActivationPolicy(.regular)
		NSApp.mainMenu = MainMenu.build(delegate: self)
		notifications.requestPermissionIfBundled()

		daemon.onStatusChange = { [weak self] status in
			guard let self else { return }
			for controller in self.windows {
				controller.syncDaemonStatus(status)
			}
		}
		daemon.startMonitoring()
		menuBarItem = MenuBarItem(delegate: self)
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
		daemon.shutdownManagedChild()
	}

	@objc public func showMainWindow(_ sender: Any?) {
		if let existing = windows.first {
			existing.showWindow(sender)
			existing.window?.makeKeyAndOrderFront(sender)
		} else {
			openWindow()
		}
		NSApp.activate(ignoringOtherApps: true)
	}

	@objc public func newWindow(_ sender: Any?) {
		openWindow()
		NSApp.activate(ignoringOtherApps: true)
	}

	@objc public func startPot(_ sender: Any?) {
		daemon.start()
	}

	@objc public func restartPot(_ sender: Any?) {
		daemon.restart()
	}

	@objc public func stopPot(_ sender: Any?) {
		daemon.stop()
	}

	@objc public func openInBrowser(_ sender: Any?) {
		guard case .running(let info) = daemon.status else { return }
		let daemon = self.daemon
		Task { @MainActor in
			let destination = (try? await daemon.mintSignInURL(for: info.url)) ?? info.url
			NSWorkspace.shared.open(destination)
		}
	}

	@objc public func openServerLog(_ sender: Any?) {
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

	private func activeWindowController() -> PotWindowController? {
		if let keyWindow = NSApp.keyWindow,
			let match = windows.first(where: { $0.window === keyWindow })
		{
			return match
		}
		return windows.first
	}

	private func openWindow(initialURL: URL? = nil) {
		let controller = PotWindowController(daemon: daemon, initialURL: initialURL)
		controller.onClose = { [weak self] closed in
			self?.windows.removeAll { $0 === closed }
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
		windows.append(controller)
		controller.showWindow(nil)
		controller.window?.makeKeyAndOrderFront(nil)
	}
}

extension PotAppDelegate: NSMenuItemValidation {
	public func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
		switch menuItem.action {
		case #selector(startPot(_:)):
			switch daemon.status {
			case .stopped, .failed: return true
			case .running, .starting, .stopping: return false
			}
		case #selector(stopPot(_:)):
			switch daemon.status {
			case .running, .starting: return true
			case .stopped, .stopping, .failed: return false
			}
		case #selector(restartPot(_:)):
			switch daemon.status {
			case .running, .stopped, .failed: return true
			case .starting, .stopping: return false
			}
		case #selector(openInBrowser(_:)):
			if case .running = daemon.status { return true }
			return false
		default:
			return true
		}
	}
}
