// The Keyboard shortcuts dialog (docs/grok-parity-plan.md P2; Grok Bot S2): one row per entry of the table in shortcuts.ts —
// the same table the key handler reads — with ⌘ on a Mac and Ctrl elsewhere. The shared Modal.tsx supplies the native
// `<dialog>` opened with `showModal()`: the page behind is inert, Esc fires `cancel`, a press on the backdrop closes it
// (judged by the pointer's position), and the focus goes back to what opened it.
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { Modal } from "./Modal.tsx";
import { keyCaps, SHORTCUTS } from "./shortcuts.ts";

export function ShortcutsDialog(props: {
	/** A Mac shows ⌘, ⇧ and ⌥; anything else Ctrl, Shift and Alt. */
	mac: boolean;
	onClose: () => void;
	/** What had the focus before the palette that opened this: it gets the focus back. */
	opener?: HTMLElement;
}) {
	const { mac, onClose, opener } = props;
	return (
		<Modal
			className="modal shortcuts-dialog"
			labelledBy="shortcuts-title"
			onClose={onClose}
			dismissOnBackdrop
			opener={opener}
		>
			<div className="modal-head">
				<h2 id="shortcuts-title">{tr("Keyboard shortcuts")}</h2>
				<button type="button" className="ghost icon-btn" onClick={onClose}>
					<Icon name="x" />
					<span className="sr-only">{tr("Close")}</span>
				</button>
			</div>
			<ul className="shortcut-list">
				{SHORTCUTS.map((shortcut) => (
					<li key={shortcut.id} className="shortcut-row">
						<span>{tr(shortcut.label)}</span>
						<span className="shortcut-keys">
							{keyCaps(shortcut, mac).map((cap) => (
								<kbd key={cap}>{cap}</kbd>
							))}
						</span>
					</li>
				))}
			</ul>
		</Modal>
	);
}
