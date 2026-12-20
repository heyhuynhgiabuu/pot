// Strict closed v1 wire codec matching `web/src/host-bridge.ts`.
// Pure Foundation: every incoming dictionary is checked for exact version, kind, and closed field set.
import Foundation

/// Theme preference shared between web Settings and the native shell.
public enum HostAppearance: String, Sendable, Equatable {
	case system
	case light
	case dark
}

/// Messages sent from the web UI (`webkit.messageHandlers.potHost.postMessage`) to the native shell.
public enum PageMessage: Sendable, Equatable {
	case hello(appearance: HostAppearance)
	case ready
	case appearance(preference: HostAppearance)
	case badge(count: Int)
}

/// Messages sent from the native shell to the web UI (`window.dispatchEvent(new CustomEvent("pot-host", ...))`).
public enum HostMessage: Sendable, Equatable {
	case open(target: String)
}

/// Codec and validator for the Pot host bridge v1 protocol.
public enum HostBridgeWire {
	public static let version = 1
	public static let handlerName = "potHost"
	public static let eventName = "pot-host"

	/// Matches `web/src/open-target.ts` and `web/sw.js` `TARGET`.
	public static func isValidOpenTarget(_ raw: String) -> Bool {
		let bytes = raw.utf8
		guard !bytes.isEmpty, bytes.count <= 48 else { return false }
		return raw.range(
			of: #"^(?:[a-z][a-z0-9-]{0,31}|room:r[0-9]{1,12})$"#,
			options: .regularExpression
		) != nil
	}

	/// Decode an untrusted object posted by WebKit's script message handler.
	public static func decodePageMessage(_ value: Any) -> PageMessage? {
		guard let dict = value as? [String: Any] else { return nil }
		guard let ver = exactInt(dict["version"]), ver == version else { return nil }
		guard let kind = dict["kind"] as? String else { return nil }

		switch kind {
		case "hello":
			guard dict.count == 3,
				let raw = dict["appearance"] as? String,
				let appearance = HostAppearance(rawValue: raw)
			else {
				return nil
			}
			return .hello(appearance: appearance)

		case "ready":
			guard dict.count == 2 else { return nil }
			return .ready

		case "appearance":
			guard dict.count == 3,
				let raw = dict["preference"] as? String,
				let preference = HostAppearance(rawValue: raw)
			else {
				return nil
			}
			return .appearance(preference: preference)

		case "badge":
			guard dict.count == 3, let count = exactInt(dict["count"]), count >= 0, count <= 99_999 else {
				return nil
			}
			return .badge(count: count)

		default:
			return nil
		}
	}

	/// Encode a host-to-page message as JSON text for safe injection into `CustomEvent` detail.
	public static func encodeHostMessageJSON(_ message: HostMessage) -> String? {
		let dict: [String: Any]
		switch message {
		case .open(let target):
			guard isValidOpenTarget(target) else { return nil }
			dict = ["version": version, "kind": "open", "target": target]
		}
		guard let data = try? JSONSerialization.data(withJSONObject: dict) else { return nil }
		return String(data: data, encoding: .utf8)
	}

	private static func exactInt(_ value: Any?) -> Int? {
		guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else {
			return nil
		}
		return Int(exactly: number.doubleValue)
	}
}
