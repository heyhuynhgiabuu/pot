// Shared NSMenuDelegate building the Global Shortcut submenu for both MainMenu and MenuBarItem.
import AppKit
import PotCore

/// Builds and refreshes the Global Shortcut submenu with live checkmarks and conflict hints.
@MainActor
public final class HotKeySubmenuController: NSObject, NSMenuDelegate {
	private weak var controller: GlobalHotKeyController?
	private weak var target: AnyObject?
	private let action: Selector

	/// Create a submenu controller bound to `controller` and forwarding selections to `target`/`action`.
	public init(controller: GlobalHotKeyController, target: AnyObject, action: Selector) {
		self.controller = controller
		self.target = target
		self.action = action
		super.init()
	}

	/// Build a parent menu item whose submenu refreshes dynamically before opening.
	public func makeSubmenuItem() -> NSMenuItem {
		let title = controller?.status.submenuTitle ?? GlobalHotKeyStatus.disabled.submenuTitle
		let parent = NSMenuItem(title: title, action: nil, keyEquivalent: "")
		let submenu = NSMenu(title: "Global Shortcut")
		submenu.delegate = self
		populate(submenu)
		parent.submenu = submenu
		return parent
	}

	public func menuNeedsUpdate(_ menu: NSMenu) {
		populate(menu)
	}

	private func populate(_ menu: NSMenu) {
		menu.removeAllItems()
		guard let controller else { return }

		if case .unavailable(let preset, let status) = controller.status {
			let warning = NSMenuItem(
				title: "\(preset.displayTitle) is in use by another app (OSStatus \(status))",
				action: nil,
				keyEquivalent: ""
			)
			warning.isEnabled = false
			menu.addItem(warning)
			menu.addItem(.separator())
		}

		for preset in GlobalHotKeyPreset.allCases {
			// Leave keyEquivalent empty so selecting a preset never registers a competing in-app menu shortcut.
			let item = NSMenuItem(title: preset.displayTitle, action: action, keyEquivalent: "")
			item.target = target
			item.representedObject = preset.storageValue as NSString
			item.state = (controller.preference == .enabled(preset)) ? .on : .off
			menu.addItem(item)
		}

		menu.addItem(.separator())

		let offItem = NSMenuItem(title: "Off", action: action, keyEquivalent: "")
		offItem.target = target
		offItem.representedObject = GlobalHotKeyPreference.disabledStorageValue as NSString
		offItem.state = (controller.preference == .disabled) ? .on : .off
		menu.addItem(offItem)
	}
}
