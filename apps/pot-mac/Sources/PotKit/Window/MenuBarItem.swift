// Menu bar NSStatusItem with a vector template π glyph and live local daemon controls.
import AppKit
import PotCore

@MainActor
public final class MenuBarItem: NSObject, NSMenuDelegate {
	private let statusItem: NSStatusItem
	private unowned let delegate: PotAppDelegate
	private let hotKeyMenuController: HotKeySubmenuController

	/// Create the `π` menu bar status item sharing `hotKeyMenuController` for shortcut selection.
	public init(delegate: PotAppDelegate, hotKeyMenuController: HotKeySubmenuController) {
		self.delegate = delegate
		self.hotKeyMenuController = hotKeyMenuController
		self.statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
		super.init()

		if let button = statusItem.button {
			button.image = Self.makePiTemplateImage()
			button.toolTip = "Pot"
			button.setAccessibilityLabel("Pot")
		}
		let menu = NSMenu()
		menu.delegate = self
		statusItem.menu = menu
	}

	public func menuNeedsUpdate(_ menu: NSMenu) {
		menu.removeAllItems()
		if delegate.envFailureMessage != nil {
			let statusHeader = NSMenuItem(title: "Pot · Configuration Error", action: nil, keyEquivalent: "")
			statusHeader.isEnabled = false
			menu.addItem(statusHeader)
			menu.addItem(.separator())

			let openItem = NSMenuItem(title: "Open Pot", action: #selector(PotAppDelegate.showMainWindow(_:)), keyEquivalent: "")
			openItem.target = delegate
			menu.addItem(openItem)

			let connectItem = NSMenuItem(title: "Connect to Server…", action: #selector(PotAppDelegate.connectToServer(_:)), keyEquivalent: ",")
			connectItem.target = delegate
			menu.addItem(connectItem)
			menu.addItem(hotKeyMenuController.makeSubmenuItem())

			menu.addItem(.separator())
			menu.addItem(withTitle: "Quit Pot", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
			return
		}

		if case .remote = delegate.target {
			let hostText = delegate.target.displayHost ?? "unknown"
			let statusHeader = NSMenuItem(title: "Pot · Remote (\(hostText))", action: nil, keyEquivalent: "")
			statusHeader.isEnabled = false
			menu.addItem(statusHeader)
			menu.addItem(.separator())

			let openItem = NSMenuItem(title: "Open Pot", action: #selector(PotAppDelegate.showMainWindow(_:)), keyEquivalent: "")
			openItem.target = delegate
			menu.addItem(openItem)

			let newWin = NSMenuItem(title: "New Window", action: #selector(PotAppDelegate.newWindow(_:)), keyEquivalent: "n")
			newWin.target = delegate
			menu.addItem(newWin)

			let connectItem = NSMenuItem(title: "Connect to Server…", action: #selector(PotAppDelegate.connectToServer(_:)), keyEquivalent: ",")
			connectItem.target = delegate
			menu.addItem(connectItem)
			menu.addItem(hotKeyMenuController.makeSubmenuItem())

			menu.addItem(.separator())

			let browserItem = NSMenuItem(title: "Open in Browser", action: #selector(PotAppDelegate.openInBrowser(_:)), keyEquivalent: "")
			browserItem.target = delegate
			browserItem.isEnabled = true
			menu.addItem(browserItem)

			menu.addItem(.separator())
			menu.addItem(withTitle: "Quit Pot", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
			return
		}

		let status = delegate.daemon?.status ?? .stopped
		let label: String
		let isRunning: Bool
		let busyTitle: String?
		switch status {
		case .running(let info):
			label = "Pot · Running (pid \(info.pid))"
			isRunning = true
			busyTitle = nil
		case .starting:
			label = "Pot · Starting…"
			isRunning = false
			busyTitle = "Starting…"
		case .stopping:
			label = "Pot · Stopping…"
			isRunning = false
			busyTitle = "Stopping…"
		case .stopped:
			label = "Pot · Stopped"
			isRunning = false
			busyTitle = nil
		case .failed:
			label = "Pot · Error"
			isRunning = false
			busyTitle = nil
		}

		let statusHeader = NSMenuItem(title: label, action: nil, keyEquivalent: "")
		statusHeader.isEnabled = false
		menu.addItem(statusHeader)
		menu.addItem(.separator())

		let openItem = NSMenuItem(title: "Open Pot", action: #selector(PotAppDelegate.showMainWindow(_:)), keyEquivalent: "")
		openItem.target = delegate
		menu.addItem(openItem)

		let newWin = NSMenuItem(title: "New Window", action: #selector(PotAppDelegate.newWindow(_:)), keyEquivalent: "n")
		newWin.target = delegate
		menu.addItem(newWin)

		let connectItem = NSMenuItem(title: "Connect to Server…", action: #selector(PotAppDelegate.connectToServer(_:)), keyEquivalent: ",")
		connectItem.target = delegate
		menu.addItem(connectItem)
		menu.addItem(hotKeyMenuController.makeSubmenuItem())
		menu.addItem(.separator())

		if isRunning {
			let restartItem = NSMenuItem(title: "Restart Pot", action: #selector(PotAppDelegate.restartPot(_:)), keyEquivalent: "")
			restartItem.target = delegate
			menu.addItem(restartItem)

			let stopItem = NSMenuItem(title: "Stop Pot", action: #selector(PotAppDelegate.stopPot(_:)), keyEquivalent: "")
			stopItem.target = delegate
			menu.addItem(stopItem)
		} else {
			let startItem = NSMenuItem(title: busyTitle ?? "Start Pot", action: #selector(PotAppDelegate.startPot(_:)), keyEquivalent: "")
			startItem.target = delegate
			startItem.isEnabled = busyTitle == nil
			menu.addItem(startItem)
		}

		menu.addItem(.separator())

		let browserItem = NSMenuItem(title: "Open in Browser", action: #selector(PotAppDelegate.openInBrowser(_:)), keyEquivalent: "")
		browserItem.target = delegate
		browserItem.isEnabled = isRunning
		menu.addItem(browserItem)

		let logItem = NSMenuItem(title: "Open Server Log", action: #selector(PotAppDelegate.openServerLog(_:)), keyEquivalent: "")
		logItem.target = delegate
		menu.addItem(logItem)

		menu.addItem(.separator())
		menu.addItem(withTitle: "Quit Pot", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
	}

	private static func makePiTemplateImage() -> NSImage {
		let size = NSSize(width: 18, height: 18)
		let image = NSImage(size: size, flipped: false) { rect in
			let font = NSFont.systemFont(ofSize: 16, weight: .semibold)
			let attrs: [NSAttributedString.Key: Any] = [
				.font: font,
				.foregroundColor: NSColor.black,
			]
			let text = NSAttributedString(string: "π", attributes: attrs)
			let textSize = text.size()
			let origin = NSPoint(
				x: (rect.width - textSize.width) / 2,
				y: (rect.height - textSize.height) / 2 + 1
			)
			text.draw(at: origin)
			return true
		}
		image.isTemplate = true
		return image
	}
}
