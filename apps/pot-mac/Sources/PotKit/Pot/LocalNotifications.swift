// Dock badge and guarded macOS UNUserNotificationCenter integration.
// Never initializes UNUserNotificationCenter outside a bundled .app (bare `swift run` throws Obj-C exception).
import AppKit
import Foundation
import UserNotifications

@MainActor
public final class LocalNotifications {
	private let center: UNUserNotificationCenter?

	public init() {
		let bundleURL = Bundle.main.bundleURL
		let hasBundle = bundleURL.pathExtension == "app" && Bundle.main.bundleIdentifier != nil
		self.center = hasBundle ? UNUserNotificationCenter.current() : nil
	}

	/// Sync the Dock icon badge label (0 clears it).
	public func setBadgeCount(_ count: Int) {
		let safe = max(0, count)
		NSApp.dockTile.badgeLabel = safe > 0 ? String(safe) : nil
	}

	/// Request local notification authorization when running inside a proper `.app` bundle.
	public func requestPermissionIfBundled() {
		guard let center else { return }
		center.requestAuthorization(options: [.alert, .badge, .sound]) { _, _ in }
	}
}
