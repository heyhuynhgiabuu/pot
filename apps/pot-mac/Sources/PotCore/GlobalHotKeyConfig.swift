// Cross-platform global shortcut presets, status, and persistence (pure Foundation; no Carbon/AppKit).
import Foundation

/// Modifier flags for a global shortcut preset, mapped to Carbon flags in `PotKit`.
public struct GlobalHotKeyModifiers: OptionSet, Sendable, Equatable {
	public let rawValue: UInt32

	public init(rawValue: UInt32) {
		self.rawValue = rawValue
	}

	public static let command = GlobalHotKeyModifiers(rawValue: 1 << 0)
	public static let option = GlobalHotKeyModifiers(rawValue: 1 << 1)
	public static let control = GlobalHotKeyModifiers(rawValue: 1 << 2)
	public static let shift = GlobalHotKeyModifiers(rawValue: 1 << 3)
}

/// Curated global shortcut presets using macOS virtual key codes (`kVK_ANSI_P = 35`, `kVK_Space = 49`).
public enum GlobalHotKeyPreset: String, CaseIterable, Sendable, Equatable {
	case optionCommandP = "option+command+p"
	case controlOptionSpace = "control+option+space"
	case controlShiftP = "control+shift+p"
	case optionSpace = "option+space"

	/// Default shortcut used when no valid preference is persisted.
	public static let `default`: GlobalHotKeyPreset = .optionCommandP

	/// macOS virtual key code matching `HIToolbox/Events.h`.
	public var keyCode: UInt32 {
		switch self {
		case .optionCommandP, .controlShiftP:
			return 35
		case .controlOptionSpace, .optionSpace:
			return 49
		}
	}

	/// Abstract modifier flags for this preset.
	public var modifiers: GlobalHotKeyModifiers {
		switch self {
		case .optionCommandP:
			return [.option, .command]
		case .controlOptionSpace:
			return [.control, .option]
		case .controlShiftP:
			return [.control, .shift]
		case .optionSpace:
			return [.option]
		}
	}

	/// Menu label using standard macOS shortcut glyphs.
	public var displayTitle: String {
		switch self {
		case .optionCommandP:
			return "⌥⌘P"
		case .controlOptionSpace:
			return "⌃⌥Space"
		case .controlShiftP:
			return "⌃⇧P"
		case .optionSpace:
			return "⌥Space"
		}
	}

	/// Stable value persisted in `UserDefaults` and stored in menu item `representedObject`.
	public var storageValue: String { rawValue }
}

/// User-selected global shortcut preference (enabled preset or explicitly disabled).
public enum GlobalHotKeyPreference: Sendable, Equatable {
	case enabled(GlobalHotKeyPreset)
	case disabled

	/// Storage string representing an explicitly disabled global shortcut.
	public static let disabledStorageValue = "disabled"

	/// Default preference applied on first launch or after clearing corrupt storage.
	public static let `default`: GlobalHotKeyPreference = .enabled(.default)

	/// Stable persisted representation.
	public var storageValue: String {
		switch self {
		case .enabled(let preset):
			return preset.storageValue
		case .disabled:
			return Self.disabledStorageValue
		}
	}

	/// Parse a stored or menu-represented preference string, returning `nil` on unknown values.
	public static func parseStorageValue(_ raw: String) -> GlobalHotKeyPreference? {
		if raw == Self.disabledStorageValue {
			return .disabled
		}
		guard let preset = GlobalHotKeyPreset(rawValue: raw) else {
			return nil
		}
		return .enabled(preset)
	}
}

/// Live registration status surfaced in menus.
public enum GlobalHotKeyStatus: Sendable, Equatable {
	case disabled
	case registered(GlobalHotKeyPreset)
	case unavailable(GlobalHotKeyPreset, status: Int32)

	/// Parent submenu title reflecting the active shortcut or conflict state.
	public var submenuTitle: String {
		switch self {
		case .disabled:
			return "Global Shortcut"
		case .registered(let preset):
			return "Global Shortcut (\(preset.displayTitle))"
		case .unavailable(let preset, _):
			return "Global Shortcut (\(preset.displayTitle) Unavailable)"
		}
	}
}

/// Persists the selected global shortcut preference (falls back to default and clears corrupt entries).
public struct GlobalHotKeyStore: Sendable {
	/// `UserDefaults` key storing the selected preset or `"disabled"`.
	public static let preferenceKey = "pot.globalHotKey"

	private let read: @Sendable (String) -> String?
	private let write: @Sendable (String?, String) -> Void

	/// Create a store backed by custom read/write closures (for headless tests).
	public init(
		read: @escaping @Sendable (String) -> String?,
		write: @escaping @Sendable (String?, String) -> Void
	) {
		self.read = read
		self.write = write
	}

	/// Default store backed by `UserDefaults.standard`.
	public static func standard() -> GlobalHotKeyStore {
		GlobalHotKeyStore(
			read: { UserDefaults.standard.string(forKey: $0) },
			write: { value, key in
				if let value {
					UserDefaults.standard.set(value, forKey: key)
				} else {
					UserDefaults.standard.removeObject(forKey: key)
				}
			}
		)
	}

	/// Load the saved preference, returning `.default` and removing unrecognized values.
	public func load() -> GlobalHotKeyPreference {
		guard let raw = read(Self.preferenceKey) else {
			return .default
		}
		guard let parsed = GlobalHotKeyPreference.parseStorageValue(raw) else {
			write(nil, Self.preferenceKey)
			return .default
		}
		return parsed
	}

	/// Persist the given preference.
	public func save(_ preference: GlobalHotKeyPreference) {
		write(preference.storageValue, Self.preferenceKey)
	}
}
