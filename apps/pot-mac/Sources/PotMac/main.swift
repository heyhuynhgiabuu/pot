// Thin executable entry point for Pot for macOS; all logic lives in PotKit and PotCore.
import AppKit
import PotKit

@MainActor
private func bootstrap() {
	let app = NSApplication.shared
	let delegate = PotAppDelegate()
	app.delegate = delegate
	withExtendedLifetime(delegate) {
		app.run()
	}
}

bootstrap()
