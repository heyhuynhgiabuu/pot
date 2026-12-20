// Native modal sheet to choose between Local Pot ("This Mac") and a Remote HTTPS Pot server.
// Pre-fills only the last canonical origin (never a pasted one-time token) and clears input on dismiss.
import AppKit
import PotCore

/// Selection returned when the owner confirms `ConnectServerSheet`.
public enum ConnectServerSelection: Sendable, Equatable {
	case local
	case remote(ParsedRemoteConnection)
}

@MainActor
public final class ConnectServerSheetController: NSWindowController, NSTextFieldDelegate {
	private let localRadio = NSButton(radioButtonWithTitle: "This Mac (Local)", target: nil, action: nil)
	private let remoteRadio = NSButton(radioButtonWithTitle: "Remote Server (HTTPS)", target: nil, action: nil)
	private let urlField = NSTextField(frame: .zero)
	private let helperLabel = NSTextField(
		wrappingLabelWithString:
			"Enter an https:// server address or paste a one-time link from pot login --url <origin>. Only the server address is saved."
	)
	private let errorLabel = NSTextField(wrappingLabelWithString: "")
	private let connectButton = NSButton(title: "Connect", target: nil, action: nil)
	private let cancelButton = NSButton(title: "Cancel", target: nil, action: nil)

	private var completion: ((ConnectServerSelection?) -> Void)?
	private weak var hostWindow: NSWindow?

	public init(currentMode: WindowMode, lastRemoteOrigin: URL?) {
		let panel = NSPanel(
			contentRect: NSRect(x: 0, y: 0, width: 460, height: 224),
			styleMask: [.titled],
			backing: .buffered,
			defer: false
		)
		panel.title = "Connect to Server"
		super.init(window: panel)
		setupUI(in: panel, currentMode: currentMode, lastRemoteOrigin: lastRemoteOrigin)
	}

	required init?(coder: NSCoder) {
		fatalError("init(coder:) has not been implemented")
	}

	/// Present the sheet attached to `parentWindow` and call `completion` with the validated selection or nil.
	public func present(on parentWindow: NSWindow, completion: @escaping (ConnectServerSelection?) -> Void) {
		guard let sheet = window else {
			completion(nil)
			return
		}
		self.hostWindow = parentWindow
		self.completion = completion
		parentWindow.beginSheet(sheet) { [weak self] _ in
			guard let self else { return }
			self.urlField.stringValue = ""
		}
		if remoteRadio.state == .on {
			sheet.makeFirstResponder(urlField)
			disableSmartTextSubstitutions()
		}
	}

	private func setupUI(in panel: NSPanel, currentMode: WindowMode, lastRemoteOrigin: URL?) {
		localRadio.target = self
		localRadio.action = #selector(modeChanged)
		remoteRadio.target = self
		remoteRadio.action = #selector(modeChanged)

		localRadio.state = currentMode == .local ? .on : .off
		remoteRadio.state = currentMode == .remote ? .on : .off

		urlField.placeholderString = "https://pot.example.com"
		urlField.stringValue = lastRemoteOrigin?.absoluteString ?? ""
		urlField.isBezeled = true
		urlField.bezelStyle = .roundedBezel
		urlField.usesSingleLineMode = true
		urlField.lineBreakMode = .byTruncatingHead
		urlField.isAutomaticTextCompletionEnabled = false
		urlField.delegate = self

		helperLabel.font = NSFont.systemFont(ofSize: 11)
		helperLabel.textColor = .secondaryLabelColor

		errorLabel.font = NSFont.systemFont(ofSize: 11)
		errorLabel.textColor = .systemRed
		errorLabel.isHidden = true

		cancelButton.bezelStyle = .rounded
		cancelButton.keyEquivalent = "\u{1b}"
		cancelButton.target = self
		cancelButton.action = #selector(cancelClicked)

		connectButton.bezelStyle = .rounded
		connectButton.keyEquivalent = "\r"
		connectButton.target = self
		connectButton.action = #selector(connectClicked)

		let buttons = NSStackView(views: [cancelButton, connectButton])
		buttons.orientation = .horizontal
		buttons.spacing = 8

		let buttonRow = NSStackView(views: [NSView(), buttons])
		buttonRow.orientation = .horizontal
		buttonRow.distribution = .gravityAreas

		let stack = NSStackView(views: [localRadio, remoteRadio, urlField, helperLabel, errorLabel, buttonRow])
		stack.orientation = .vertical
		stack.alignment = .leading
		stack.spacing = 10
		stack.edgeInsets = NSEdgeInsets(top: 18, left: 20, bottom: 18, right: 20)
		stack.translatesAutoresizingMaskIntoConstraints = false

		let content = NSView(frame: panel.contentView?.bounds ?? .zero)
		content.autoresizingMask = [.width, .height]
		content.addSubview(stack)
		panel.contentView = content

		NSLayoutConstraint.activate([
			stack.topAnchor.constraint(equalTo: content.topAnchor),
			stack.leadingAnchor.constraint(equalTo: content.leadingAnchor),
			stack.trailingAnchor.constraint(equalTo: content.trailingAnchor),
			stack.bottomAnchor.constraint(equalTo: content.bottomAnchor),
			urlField.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -40),
			helperLabel.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -40),
			errorLabel.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -40),
			buttonRow.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -40),
		])

		syncFieldState()
	}

	public func controlTextDidBeginEditing(_ obj: Notification) {
		disableSmartTextSubstitutions()
	}

	public func controlTextDidChange(_ obj: Notification) {
		errorLabel.isHidden = true
		errorLabel.stringValue = ""
	}

	private func disableSmartTextSubstitutions() {
		guard let editor = urlField.currentEditor() as? NSTextView else { return }
		editor.isAutomaticQuoteSubstitutionEnabled = false
		editor.isAutomaticDashSubstitutionEnabled = false
		editor.isAutomaticSpellingCorrectionEnabled = false
		editor.isAutomaticTextReplacementEnabled = false
		editor.isContinuousSpellCheckingEnabled = false
		editor.isGrammarCheckingEnabled = false
		editor.isAutomaticTextCompletionEnabled = false
	}

	private func syncFieldState() {
		let isRemote = remoteRadio.state == .on
		urlField.isEnabled = isRemote
		helperLabel.isHidden = !isRemote
		if !isRemote {
			errorLabel.isHidden = true
			errorLabel.stringValue = ""
		}
	}

	@objc private func modeChanged() {
		syncFieldState()
		if remoteRadio.state == .on {
			window?.makeFirstResponder(urlField)
			disableSmartTextSubstitutions()
		}
	}

	@objc private func cancelClicked() {
		finish(with: nil)
	}

	@objc private func connectClicked() {
		if localRadio.state == .on {
			finish(with: .local)
			return
		}
		guard let parsed = RemoteServer.parseConnectionInput(urlField.stringValue) else {
			errorLabel.stringValue =
				"Enter a valid https:// origin or one-time https://.../signin?token=... link."
			errorLabel.isHidden = false
			window?.makeFirstResponder(urlField)
			disableSmartTextSubstitutions()
			return
		}
		finish(with: .remote(parsed))
	}

	private func finish(with selection: ConnectServerSelection?) {
		let callback = completion
		completion = nil
		urlField.stringValue = ""
		if let hostWindow, let sheet = window {
			hostWindow.endSheet(sheet)
		}
		hostWindow = nil
		callback?(selection)
	}
}
