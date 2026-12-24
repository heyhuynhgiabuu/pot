// Carbon RegisterEventHotKey backend and controller for summoning Pot without Accessibility permission.
// Uses kEventHotKeyExclusive for cross-process conflict detection and Swift 6.0-safe manual teardown (no isolated deinit).
import Carbon.HIToolbox
import Foundation
import PotCore

private let potHotKeySignature: OSType = 0x504F_5448 // 'POTH'
private let potHotKeyID: UInt32 = 1

/// Abstraction over system global shortcut registration for headless unit tests.
@MainActor
public protocol GlobalHotKeyBackend: AnyObject {
	/// Register the given preset, returning `0` on success or a non-zero `OSStatus` on failure.
	func register(preset: GlobalHotKeyPreset, onTrigger: @escaping @MainActor () -> Void) -> Int32
	/// Unregister any active global shortcut and release associated event handlers.
	func unregister()
}

/// Carbon-backed global shortcut registration requiring no Accessibility permission or Device Bearer token.
@MainActor
public final class CarbonHotKeyBackend: GlobalHotKeyBackend {
	private var registration: RegistrationHandle?
	private var onTrigger: (@MainActor () -> Void)?

	/// Create a Carbon global shortcut backend.
	public init() {}

	/// Register `preset` exclusively so conflicts with other apps return a non-zero `OSStatus`.
	public func register(preset: GlobalHotKeyPreset, onTrigger: @escaping @MainActor () -> Void) -> Int32 {
		unregister()

		var eventType = EventTypeSpec(
			eventClass: OSType(kEventClassKeyboard),
			eventKind: UInt32(kEventHotKeyPressed)
		)
		let box = CallbackBox(owner: self)
		let boxPtr = Unmanaged.passRetained(box).toOpaque()

		var handlerRef: EventHandlerRef?
		let installStatus = InstallEventHandler(
			GetApplicationEventTarget(),
			Self.eventHandler,
			1,
			&eventType,
			boxPtr,
			&handlerRef
		)
		guard installStatus == noErr, let handlerRef else {
			Unmanaged<CallbackBox>.fromOpaque(boxPtr).release()
			return installStatus == noErr ? Int32(paramErr) : Int32(installStatus)
		}

		let hotKeyID = EventHotKeyID(signature: potHotKeySignature, id: potHotKeyID)
		var hotKeyRef: EventHotKeyRef?
		let registerStatus = RegisterEventHotKey(
			preset.keyCode,
			Self.carbonModifiers(preset.modifiers),
			hotKeyID,
			GetApplicationEventTarget(),
			OptionBits(kEventHotKeyExclusive),
			&hotKeyRef
		)
		guard registerStatus == noErr, let hotKeyRef else {
			RemoveEventHandler(handlerRef)
			Unmanaged<CallbackBox>.fromOpaque(boxPtr).release()
			return registerStatus == noErr ? Int32(paramErr) : Int32(registerStatus)
		}

		self.onTrigger = onTrigger
		self.registration = RegistrationHandle(
			hotKeyRef: hotKeyRef,
			eventHandlerRef: handlerRef,
			callbackBoxPtr: boxPtr
		)
		return 0
	}

	/// Unregister the active hotkey and remove its event handler.
	public func unregister() {
		onTrigger = nil
		registration?.invalidate()
		registration = nil
	}

	private func fire() {
		onTrigger?()
	}

	private static func carbonModifiers(_ modifiers: GlobalHotKeyModifiers) -> UInt32 {
		var result: UInt32 = 0
		if modifiers.contains(.command) { result |= UInt32(cmdKey) }
		if modifiers.contains(.option) { result |= UInt32(optionKey) }
		if modifiers.contains(.control) { result |= UInt32(controlKey) }
		if modifiers.contains(.shift) { result |= UInt32(shiftKey) }
		return result
	}

	private static let eventHandler: EventHandlerUPP = { _, event, userData -> OSStatus in
		guard let event, let userData else {
			return OSStatus(eventNotHandledErr)
		}
		var hotKeyID = EventHotKeyID()
		let status = GetEventParameter(
			event,
			EventParamName(kEventParamDirectObject),
			EventParamType(typeEventHotKeyID),
			nil,
			MemoryLayout<EventHotKeyID>.size,
			nil,
			&hotKeyID
		)
		guard status == noErr,
			hotKeyID.signature == potHotKeySignature,
			hotKeyID.id == potHotKeyID,
			Thread.isMainThread
		else {
			return OSStatus(eventNotHandledErr)
		}
		let box = Unmanaged<CallbackBox>.fromOpaque(userData).takeUnretainedValue()
		MainActor.assumeIsolated {
			box.owner?.fire()
		}
		return noErr
	}
}

@MainActor
private final class CallbackBox {
	weak var owner: CarbonHotKeyBackend?

	init(owner: CarbonHotKeyBackend) {
		self.owner = owner
	}
}

private struct TeardownRefs: @unchecked Sendable {
	let hotKey: EventHotKeyRef?
	let handler: EventHandlerRef?
	let box: UnsafeMutableRawPointer?

	func release() {
		// Unregister before removing the handler and releasing the callback context so no event can hit freed state.
		if let hotKey {
			UnregisterEventHotKey(hotKey)
		}
		if let handler {
			RemoveEventHandler(handler)
		}
		if let box {
			Unmanaged<CallbackBox>.fromOpaque(box).release()
		}
	}
}

private final class RegistrationHandle: @unchecked Sendable {
	private var hotKeyRef: EventHotKeyRef?
	private var eventHandlerRef: EventHandlerRef?
	private var callbackBoxPtr: UnsafeMutableRawPointer?

	init(
		hotKeyRef: EventHotKeyRef,
		eventHandlerRef: EventHandlerRef,
		callbackBoxPtr: UnsafeMutableRawPointer
	) {
		self.hotKeyRef = hotKeyRef
		self.eventHandlerRef = eventHandlerRef
		self.callbackBoxPtr = callbackBoxPtr
	}

	@MainActor
	func invalidate() {
		guard let refs = takeRefs() else { return }
		refs.release()
	}

	private func takeRefs() -> TeardownRefs? {
		guard hotKeyRef != nil || eventHandlerRef != nil || callbackBoxPtr != nil else { return nil }
		let refs = TeardownRefs(hotKey: hotKeyRef, handler: eventHandlerRef, box: callbackBoxPtr)
		hotKeyRef = nil
		eventHandlerRef = nil
		callbackBoxPtr = nil
		return refs
	}

	deinit {
		guard let refs = takeRefs() else { return }
		if Thread.isMainThread {
			refs.release()
		} else {
			DispatchQueue.main.async {
				refs.release()
			}
		}
	}
}

/// Coordinates persisted shortcut preference, backend registration, and live status notifications.
@MainActor
public final class GlobalHotKeyController {
	/// Called whenever `status` transitions to a new value.
	public var onStatusChange: ((GlobalHotKeyStatus) -> Void)?
	/// Currently selected shortcut preference.
	public private(set) var preference: GlobalHotKeyPreference
	/// Current live registration status.
	public private(set) var status: GlobalHotKeyStatus = .disabled

	private let store: GlobalHotKeyStore
	private let backend: any GlobalHotKeyBackend
	private let onTrigger: @MainActor () -> Void
	private var started = false

	/// Create a controller backed by `store` and `backend` invoking `onTrigger` when pressed.
	public init(
		store: GlobalHotKeyStore,
		backend: any GlobalHotKeyBackend = CarbonHotKeyBackend(),
		onTrigger: @escaping @MainActor () -> Void
	) {
		self.store = store
		self.backend = backend
		self.onTrigger = onTrigger
		self.preference = store.load()
	}

	/// Activate registration for the stored preference.
	public func start() {
		started = true
		applyPreference(preference)
	}

	/// Persist `next` and immediately re-register when started.
	public func select(_ next: GlobalHotKeyPreference) {
		preference = next
		store.save(next)
		if started {
			applyPreference(next)
		}
	}

	/// Unregister any active shortcut without altering the persisted preference.
	public func stop() {
		started = false
		backend.unregister()
		updateStatus(.disabled)
	}

	private func applyPreference(_ target: GlobalHotKeyPreference) {
		// Always unregister the previous preset first so a failed switch leaves status honest.
		backend.unregister()
		switch target {
		case .disabled:
			updateStatus(.disabled)
		case .enabled(let preset):
			let osStatus = backend.register(preset: preset, onTrigger: onTrigger)
			if osStatus == 0 {
				updateStatus(.registered(preset))
			} else {
				updateStatus(.unavailable(preset, status: osStatus))
			}
		}
	}

	private func updateStatus(_ next: GlobalHotKeyStatus) {
		guard status != next else { return }
		status = next
		onStatusChange?(next)
	}
}
