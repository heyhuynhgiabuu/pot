// The info pane's inline avatar editor (docs/info-pane-plan.md, slices 1 and 5b): the "Bot" content of Grok's avatar editor — the
// New bot dialog's shape grid and colour swatches (AvatarPick.tsx), an "Upload" button for the bot's own picture, and a "Reset" text
// button. A pick applies at once (the parent PATCHes with an optimistic update); an upload shows only once saved (the page may not
// show a `blob:` URL); a failure of either is shown here, as a plain sentence.
import { useRef } from "react";
import { Alert } from "./Alert.tsx";
import { AvatarPickers } from "./AvatarPick.tsx";
import type { StoredAvatar } from "./avatar.ts";
import { SOURCE_TYPES } from "./avatar-image.ts";
import { tr } from "./i18n.ts";

export function AvatarEditor(props: {
	id: string;
	/** The avatar on screen now: the stored one, or the main bot's white circle; undefined while the bot wears its derived look or its picture (no shape is then checked). */
	shown: StoredAvatar | undefined;
	/** Where the shapes are drawn: the colour of a bot on its derived look (`derivedAvatar`), or of the avatar behind its picture; a pick keeps it. */
	base: StoredAvatar;
	/** Is an avatar or a picture stored for this bot (what Reset would delete)? */
	custom: boolean;
	onPick: (avatar: StoredAvatar) => void;
	onReset: () => void;
	/** The file the person chose (not yet checked: the parent shrinks it, or says why it cannot). */
	onUpload: (file: File) => void;
	/** A picture is being prepared or saved: the Upload button waits. */
	uploading: boolean;
	/** Hide the shape grid (e.g. for the primary bot whose silhouette is fixed to Playful π Walker). */
	hideShapes?: boolean;
	/** Why the last change could not be saved (the pick was taken back). */
	error: string | undefined;
}) {
	const {
		id,
		shown,
		base,
		custom,
		onPick,
		onReset,
		onUpload,
		uploading,
		hideShapes = false,
		error,
	} = props;
	const input = useRef<HTMLInputElement>(null);
	return (
		<section className="info-editor" id={id} aria-label={tr("Change avatar")}>
			<div className="avatar-pick">
				<AvatarPickers
					group="info-pane"
					avatar={shown}
					base={base}
					hideShapes={hideShapes}
					onChange={onPick}
				/>
			</div>
			<div className="info-editor-actions">
				{/* aria-disabled, not disabled: the button keeps the keyboard focus while it waits. */}
				<button
					type="button"
					className="ghost small"
					aria-disabled={uploading}
					aria-busy={uploading}
					onClick={() => {
						if (!uploading) input.current?.click();
					}}
				>
					{uploading ? tr("Uploading…") : tr("Upload")}
				</button>
				<input
					ref={input}
					type="file"
					hidden
					tabIndex={-1}
					accept={SOURCE_TYPES.join(",")}
					onChange={(event) => {
						const file = event.target.files?.[0];
						// Cleared so choosing the same file again (after a refusal) still fires.
						event.target.value = "";
						if (file) onUpload(file);
					}}
				/>
				<button type="button" className="link" disabled={!custom} onClick={onReset}>
					{tr("Reset")}
				</button>
			</div>
			{error ? <Alert message={tr("Couldn't change the avatar.")} details={error} live /> : null}
		</section>
	);
}
