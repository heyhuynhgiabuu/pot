// swift-tools-version: 6.0
// Pot for macOS: layered Swift package modeled on upstream earendil-works/pi apps/p4-mac + lightweight AppKit WKWebView
// shell modeled on apps/p2-mac. Zero external dependencies.
//
// Targets:
//   - PotCore: pure nonisolated state machines, config, IPC parsing, and host-bridge wire codec (iOS-reusable).
//   - PotKit:  macOS AppKit + WebKit + UserNotifications shell (Menu Bar, Window, WebView, LaunchAgent/daemon control).
//   - PotMac:  thin executable bootstrap (compiled into build/Pot.app by scripts/build-app.sh).
import PackageDescription

let package = Package(
	name: "PotMac",
	platforms: [.macOS(.v14)],
	products: [
		.library(name: "PotCore", targets: ["PotCore"]),
		.library(name: "PotKit", targets: ["PotKit"]),
		.executable(name: "PotMac", targets: ["PotMac"]),
	],
	targets: [
		.target(
			name: "PotCore",
			path: "Sources/PotCore"
		),
		.target(
			name: "PotKit",
			dependencies: ["PotCore"],
			path: "Sources/PotKit"
		),
		.executableTarget(
			name: "PotMac",
			dependencies: ["PotKit"],
			path: "Sources/PotMac"
		),
		.testTarget(
			name: "PotCoreTests",
			dependencies: ["PotCore"],
			path: "Tests/PotCoreTests"
		),
		.testTarget(
			name: "PotKitTests",
			dependencies: ["PotKit", "PotCore"],
			path: "Tests/PotKitTests"
		),
	]
)
