// Native cover overlay shown until the Pot web UI finishes painting and signals `ready` over `host-bridge`.
import AppKit
import PotCore

@MainActor
public final class WindowCoverView: NSView {
	public var onStart: (() -> Void)?
	public var onRetry: (() -> Void)?
	public var onShowAnyway: (() -> Void)?
	public var onOpenLog: (() -> Void)?

	private let titleLabel = NSTextField(labelWithString: "Pot")
	private let messageLabel = NSTextField(wrappingLabelWithString: "Connecting to Pot…")
	private let spinner = NSProgressIndicator()
	private let primaryButton = NSButton(title: "", target: nil, action: nil)
	private let secondaryButton = NSButton(title: "", target: nil, action: nil)
	private let tertiaryButton = NSButton(title: "Open Server Log", target: nil, action: nil)

	private var currentPhase: WindowPhase = .connecting

	public override init(frame frameRect: NSRect) {
		super.init(frame: frameRect)
		wantsLayer = true
		setupLayout()
		apply(phase: .connecting, showEscapeActions: false)
	}

	required init?(coder: NSCoder) {
		fatalError("init(coder:) has not been implemented")
	}

	public override func updateLayer() {
		layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor
	}

	public func apply(phase: WindowPhase, showEscapeActions: Bool) {
		currentPhase = phase
		switch phase {
		case .stopped:
			messageLabel.stringValue = "Pot is not running on this Mac."
			spinner.stopAnimation(nil)
			spinner.isHidden = true
			configureButton(primaryButton, title: "Start Pot", hidden: false)
			configureButton(secondaryButton, title: "", hidden: true)
			tertiaryButton.isHidden = false

		case .starting:
			messageLabel.stringValue = "Starting Pot…"
			spinner.isHidden = false
			spinner.startAnimation(nil)
			configureButton(primaryButton, title: "", hidden: true)
			configureButton(secondaryButton, title: "", hidden: true)
			tertiaryButton.isHidden = !showEscapeActions

		case .stopping:
			messageLabel.stringValue = "Stopping Pot…"
			spinner.isHidden = false
			spinner.startAnimation(nil)
			configureButton(primaryButton, title: "", hidden: true)
			configureButton(secondaryButton, title: "", hidden: true)
			tertiaryButton.isHidden = !showEscapeActions

		case .connecting:
			messageLabel.stringValue = "Connecting to Pot…"
			spinner.isHidden = false
			spinner.startAnimation(nil)
			configureButton(primaryButton, title: "Retry", hidden: !showEscapeActions)
			configureButton(secondaryButton, title: "", hidden: true)
			tertiaryButton.isHidden = !showEscapeActions

		case .signingIn:
			messageLabel.stringValue = "Signing in…"
			spinner.isHidden = false
			spinner.startAnimation(nil)
			configureButton(primaryButton, title: "Retry", hidden: !showEscapeActions)
			configureButton(secondaryButton, title: "Show Anyway", hidden: !showEscapeActions)
			tertiaryButton.isHidden = !showEscapeActions

		case .loading:
			messageLabel.stringValue = "Loading Pot…"
			spinner.isHidden = false
			spinner.startAnimation(nil)
			configureButton(primaryButton, title: "Retry", hidden: !showEscapeActions)
			configureButton(secondaryButton, title: "Show Anyway", hidden: !showEscapeActions)
			tertiaryButton.isHidden = !showEscapeActions

		case .ready:
			spinner.stopAnimation(nil)
			isHidden = true
			return

		case .failed(let message):
			messageLabel.stringValue = message
			spinner.stopAnimation(nil)
			spinner.isHidden = true
			configureButton(primaryButton, title: "Retry", hidden: false)
			configureButton(secondaryButton, title: "Show Anyway", hidden: !showEscapeActions)
			tertiaryButton.isHidden = false
		}
		isHidden = false
	}

	private func configureButton(_ button: NSButton, title: String, hidden: Bool) {
		button.title = title
		button.isHidden = hidden
	}

	private func setupLayout() {
		titleLabel.font = NSFont.systemFont(ofSize: 28, weight: .semibold)
		titleLabel.alignment = .center

		messageLabel.font = NSFont.systemFont(ofSize: 13)
		messageLabel.textColor = .secondaryLabelColor
		messageLabel.alignment = .center

		spinner.style = .spinning
		spinner.controlSize = .regular

		primaryButton.bezelStyle = .rounded
		primaryButton.keyEquivalent = "\r"
		primaryButton.target = self
		primaryButton.action = #selector(primaryClicked)

		secondaryButton.bezelStyle = .rounded
		secondaryButton.target = self
		secondaryButton.action = #selector(secondaryClicked)

		tertiaryButton.bezelStyle = .rounded
		tertiaryButton.target = self
		tertiaryButton.action = #selector(openLogClicked)

		let buttons = NSStackView(views: [primaryButton, secondaryButton, tertiaryButton])
		buttons.orientation = .horizontal
		buttons.spacing = 10

		let stack = NSStackView(views: [titleLabel, messageLabel, spinner, buttons])
		stack.orientation = .vertical
		stack.alignment = .centerX
		stack.spacing = 14
		stack.translatesAutoresizingMaskIntoConstraints = false
		addSubview(stack)

		NSLayoutConstraint.activate([
			stack.centerXAnchor.constraint(equalTo: centerXAnchor),
			stack.centerYAnchor.constraint(equalTo: centerYAnchor),
			messageLabel.widthAnchor.constraint(lessThanOrEqualToConstant: 420),
		])
	}

	@objc private func primaryClicked() {
		switch currentPhase {
		case .stopped:
			onStart?()
		default:
			onRetry?()
		}
	}

	@objc private func secondaryClicked() {
		onShowAnyway?()
	}

	@objc private func openLogClicked() {
		onOpenLog?()
	}
}
