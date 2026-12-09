// The import a published link carried (docs/share-plan.md D5, slice S5): the payload the URL fragment held, decoded in
// the browser, shown in the SAME details dialog as a chosen file (TemplateDetails.tsx's import mode: the full
// instructions, every memory, the warning, Cancel focused first, Add bot) — or, when it is not a template this build can
// read, one plain sentence and a Close button.
//
// Nothing is created here: Add bot is the dialog's own `POST /api/templates/import` (cookie + Origin + JSON), and the new
// bot's chat opens on `onCreated`. Cancel, Esc, Close and the successful import all forget the payload (`clearImport`),
// so a reload never reopens a dialog the person dismissed or already used.
import { useEffect, useRef, useState } from "react";
import type { BotInfo } from "./api.ts";
import { tr } from "./i18n.ts";
import { clearImport, type ImportStorage, peekImportOrigin } from "./import-link.ts";
import { readImportLink } from "./import-link-decode.ts";
import { Modal } from "./Modal.tsx";
import { TemplateImport } from "./TemplateDetails.tsx";

export function ImportLink(props: {
	/** The raw base64url payload (from the URL fragment, or the tab's storage after a sign-in). */
	payload: string;
	storage: ImportStorage | undefined;
	bots: readonly BotInfo[];
	onCreated: (bot: BotInfo) => void;
	onClose: () => void;
	onUnauthorized: () => void;
}) {
	const { payload, storage, bots, onCreated, onClose, onUnauthorized } = props;
	// Decoded once, on open; a refusal forgets the payload at once (nothing else can ever use it).
	const [read] = useState(() => {
		const result = readImportLink(payload);
		if (!result.ok) clearImport(storage);
		return result;
	});
	const close = useRef<HTMLButtonElement>(null);
	// A refusal has one way out: its single button has the focus (there is nothing to cancel).
	useEffect(() => {
		close.current?.focus();
	}, []);

	if (read.ok)
		return (
			<TemplateImport
				template={read.template}
				bots={bots}
				from={{
					source: "link",
					// The page the link's button sat on, captured at boot (`import-link.ts`), when the browser reported it.
					...(peekImportOrigin(storage) ? { origin: peekImportOrigin(storage) } : {}),
				}}
				onCreated={(bot) => {
					clearImport(storage); // consumed: Add bot pressed and the bot exists
					onCreated(bot);
				}}
				onUnauthorized={onUnauthorized}
				onClose={() => {
					clearImport(storage);
					onClose();
				}}
			/>
		);
	return (
		<Modal labelledBy="import-refused-title" onClose={onClose}>
			<div className="modal-head">
				<h2 id="import-refused-title">{tr("Can't add this bot")}</h2>
			</div>
			<p className="quiet">{read.message}</p>
			<div className="modal-actions">
				<button type="button" className="primary" ref={close} onClick={onClose}>
					{tr("Close")}
				</button>
			</div>
		</Modal>
	);
}
