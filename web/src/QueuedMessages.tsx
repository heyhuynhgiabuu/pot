// Collapsible "Queued Messages" tray above the 1:1 bot chat composer, backed by pi-durable's `pi.inbox` over SSE.
// Lazy-loaded only when a chat actually has queued messages so first-load JS stays under budget.
import { useState } from "react";
import { displayName as attachmentName } from "./attachments.ts";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { filePreviewable, libraryFileUrl } from "./library.ts";
import type { QueuedMessageDto } from "./state.ts";

/** Collapsible queue tray with Send now (steer), Edit (withdraw to composer), and Delete actions. */
export function QueuedMessages(props: {
	slug: string;
	botName: string;
	items: readonly QueuedMessageDto[];
	onSteer: (item: QueuedMessageDto) => Promise<void>;
	onEdit: (item: QueuedMessageDto) => Promise<void>;
	onDelete: (item: QueuedMessageDto) => Promise<void>;
}) {
	const { slug, botName, items, onSteer, onEdit, onDelete } = props;
	const [open, setOpen] = useState(true);
	const [busyId, setBusyId] = useState<number | undefined>();
	const [error, setError] = useState<string | undefined>();

	if (items.length === 0) return null;

	const steering = items.some((item) => item.mode === "steer");
	const run = async (id: number, action: () => Promise<void>): Promise<void> => {
		if (busyId !== undefined) return;
		setBusyId(id);
		setError(undefined);
		try {
			await action();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusyId(undefined);
		}
	};

	return (
		<section className="queued-tray" aria-label={tr("Queued messages")}>
			<button
				type="button"
				className="queued-head"
				aria-expanded={open}
				onClick={() => setOpen((was) => !was)}
			>
				<span className="queued-title">{tr("Queued Messages")}</span>
				<span className="queued-count">{items.length}</span>
				<span className="queued-wait">
					{steering ? tr("Sending next…") : tr("Waiting on {name}", { name: botName })}
				</span>
				<span className="queued-chev" aria-hidden="true">
					<Icon name={open ? "chevron-down" : "chevron-right"} size={14} />
				</span>
			</button>
			{open ? (
				<ul className="queued-list">
					{items.map((item) => {
						const atts = item.attachments ?? [];
						const firstImage = atts.find((att) => filePreviewable(att.name));
						const trimmed = item.text.trim();
						const preview =
							trimmed ||
							(atts.length > 0 ? attachmentName(atts[0]?.name ?? "") : tr("Queued message"));
						const isBusy = busyId === item.id;
						return (
							<li className="queued-row" key={item.id}>
								{firstImage ? (
									<img
										className="queued-thumb"
										src={libraryFileUrl(slug, firstImage.path)}
										alt=""
									/>
								) : atts.length > 0 ? (
									<span className="queued-file-ico" aria-hidden="true">
										<Icon name="file" size={14} />
									</span>
								) : null}
								<span className="queued-text" title={preview}>
									{preview}
								</span>
								{atts.length > 1 ? (
									<span className="queued-extra">{`+${atts.length - 1}`}</span>
								) : null}
								{item.mode === "steer" ? <span className="queued-next">{tr("Next")}</span> : null}
								<div className="queued-actions">
									<button
										type="button"
										className="ghost icon-btn queued-btn"
										title={item.mode === "steer" ? tr("Already sending next") : tr("Send now")}
										aria-label={tr("Send queued message now")}
										disabled={isBusy || item.mode === "steer"}
										onClick={() => void run(item.id, () => onSteer(item))}
									>
										<Icon name="arrow-right" size={14} />
									</button>
									<button
										type="button"
										className="ghost icon-btn queued-btn"
										title={tr("Edit")}
										aria-label={tr("Edit queued message")}
										disabled={isBusy}
										onClick={() => void run(item.id, () => onEdit(item))}
									>
										<Icon name="pencil" size={14} />
									</button>
									<button
										type="button"
										className="ghost icon-btn queued-btn"
										title={tr("Delete")}
										aria-label={tr("Delete queued message")}
										disabled={isBusy}
										onClick={() => void run(item.id, () => onDelete(item))}
									>
										<Icon name="trash" size={14} />
									</button>
								</div>
							</li>
						);
					})}
				</ul>
			) : null}
			{error ? (
				<p className="queued-error" role="status">
					{error}
				</p>
			) : null}
		</section>
	);
}
