// Standard macOS application menu (Pot, File, Edit, View, Window) so shortcuts (⌘C/⌘V/⌘Z/⌘R/⌘N/⌘W/⌘Q) work in WebView.
import AppKit

@MainActor
public enum MainMenu {
	/// Build the application menu bar and return the Global Shortcut parent item so status titles stay live.
	public static func build(
		delegate: PotAppDelegate,
		hotKeyMenuController: HotKeySubmenuController
	) -> (menu: NSMenu, hotKeyMenuItem: NSMenuItem) {
		let mainMenu = NSMenu()

		// App menu
		let appItem = NSMenuItem()
		mainMenu.addItem(appItem)
		let appMenu = NSMenu()
		appMenu.addItem(withTitle: "About Pot", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
		appMenu.addItem(.separator())
		let connectItem = NSMenuItem(title: "Connect to Server…", action: #selector(PotAppDelegate.connectToServer(_:)), keyEquivalent: ",")
		connectItem.target = delegate
		appMenu.addItem(connectItem)
		let hotKeyMenuItem = hotKeyMenuController.makeSubmenuItem()
		appMenu.addItem(hotKeyMenuItem)
		appMenu.addItem(.separator())
		let startItem = NSMenuItem(title: "Start Pot", action: #selector(PotAppDelegate.startPot(_:)), keyEquivalent: "")
		startItem.target = delegate
		appMenu.addItem(startItem)
		let restartItem = NSMenuItem(title: "Restart Pot", action: #selector(PotAppDelegate.restartPot(_:)), keyEquivalent: "")
		restartItem.target = delegate
		appMenu.addItem(restartItem)
		let stopItem = NSMenuItem(title: "Stop Pot", action: #selector(PotAppDelegate.stopPot(_:)), keyEquivalent: "")
		stopItem.target = delegate
		appMenu.addItem(stopItem)
		appMenu.addItem(.separator())
		appMenu.addItem(withTitle: "Hide Pot", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
		let hideOthers = appMenu.addItem(withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
		hideOthers.keyEquivalentModifierMask = [.command, .option]
		appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
		appMenu.addItem(.separator())
		appMenu.addItem(withTitle: "Quit Pot", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
		appItem.submenu = appMenu

		// File menu
		let fileItem = NSMenuItem()
		mainMenu.addItem(fileItem)
		let fileMenu = NSMenu(title: "File")
		let newWin = NSMenuItem(title: "New Window", action: #selector(PotAppDelegate.newWindow(_:)), keyEquivalent: "n")
		newWin.target = delegate
		fileMenu.addItem(newWin)
		fileMenu.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
		fileMenu.addItem(.separator())
		let openBrowser = NSMenuItem(title: "Open in Browser", action: #selector(PotAppDelegate.openInBrowser(_:)), keyEquivalent: "o")
		openBrowser.keyEquivalentModifierMask = [.command, .shift]
		openBrowser.target = delegate
		fileMenu.addItem(openBrowser)
		fileItem.submenu = fileMenu

		// Edit menu (required for copy/paste/undo inside WKWebView text fields)
		let editItem = NSMenuItem()
		mainMenu.addItem(editItem)
		let editMenu = NSMenu(title: "Edit")
		editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
		let redo = editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
		redo.keyEquivalentModifierMask = [.command, .shift]
		editMenu.addItem(.separator())
		editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
		editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
		editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
		editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
		editItem.submenu = editMenu

		// View menu
		let viewItem = NSMenuItem()
		mainMenu.addItem(viewItem)
		let viewMenu = NSMenu(title: "View")
		let reload = NSMenuItem(title: "Reload", action: #selector(PotAppDelegate.reloadActiveWindow(_:)), keyEquivalent: "r")
		reload.target = delegate
		viewMenu.addItem(reload)
		viewMenu.addItem(.separator())
		let zoomIn = NSMenuItem(title: "Zoom In", action: #selector(PotAppDelegate.zoomIn(_:)), keyEquivalent: "+")
		zoomIn.target = delegate
		viewMenu.addItem(zoomIn)
		let zoomOut = NSMenuItem(title: "Zoom Out", action: #selector(PotAppDelegate.zoomOut(_:)), keyEquivalent: "-")
		zoomOut.target = delegate
		viewMenu.addItem(zoomOut)
		let actualSize = NSMenuItem(title: "Actual Size", action: #selector(PotAppDelegate.resetZoom(_:)), keyEquivalent: "0")
		actualSize.target = delegate
		viewMenu.addItem(actualSize)
		viewMenu.addItem(.separator())
		let fullScreen = viewMenu.addItem(withTitle: "Toggle Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
		fullScreen.keyEquivalentModifierMask = [.command, .control]
		viewItem.submenu = viewMenu

		// Window menu
		let windowItem = NSMenuItem()
		mainMenu.addItem(windowItem)
		let windowMenu = NSMenu(title: "Window")
		windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
		windowMenu.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
		windowMenu.addItem(.separator())
		windowMenu.addItem(withTitle: "Bring All to Front", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: "")
		NSApp.windowsMenu = windowMenu
		windowItem.submenu = windowMenu

		return (mainMenu, hotKeyMenuItem)
	}
}
