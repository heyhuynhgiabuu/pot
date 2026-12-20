// Lazy-loaded media player modal for browser-playable video and audio Library files (Slice 1b).
import { useState } from "react";
import { Alert } from "./Alert.tsx";
import { displayName as fileDisplayName } from "./attachments.ts";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { formatSize, type LibraryFile, libraryFileUrl, mediaKind, splitPath } from "./library.ts";
import { Modal } from "./Modal.tsx";

/** Modal player for Library video (`<video controls playsInline>`) and audio (`<audio controls>`) files over HTTP Range. */
export function LibraryMediaModal(props: {
	slug: string;
	file: LibraryFile;
	onClose: () => void;
	onAttach?: () => void;
}) {
	const { slug, file, onClose, onAttach } = props;
	const fileName = fileDisplayName(splitPath(file.path).name);
	const fileUrl = libraryFileUrl(slug, file.path);
	const kind = mediaKind(file.path) ?? "video";
	const [failed, setFailed] = useState(false);

	return (
		<Modal
			className="modal library-media-modal"
			labelledBy="library-media-title"
			onClose={onClose}
			dismissOnBackdrop
		>
			<div className="modal-head library-doc-head">
				<div className="library-doc-meta">
					<h2 id="library-media-title">{fileName}</h2>
					<span className="library-doc-size quiet tnum">{formatSize(file.size)}</span>
				</div>
				<div className="library-doc-actions">
					{onAttach ? (
						<button
							type="button"
							className="ghost small"
							onClick={() => {
								onAttach();
								onClose();
							}}
						>
							{tr("Attach to chat")}
						</button>
					) : null}
					<a className="library-doc-download" href={fileUrl} download={fileName}>
						<Icon name="install" size={14} />
						{tr("Download")}
					</a>
					<button type="button" className="ghost small" onClick={onClose}>
						{tr("Close")}
					</button>
				</div>
			</div>

			{failed ? (
				<div className="library-media-fallback">
					<Alert message={tr("Couldn't play this media file.")} live />
					<a className="library-doc-download-cta" href={fileUrl} download={fileName}>
						<Icon name="install" size={14} />
						{tr("Download")}
					</a>
				</div>
			) : kind === "video" ? (
				<div className="library-media-stage">
					{/* biome-ignore lint/a11y/useMediaCaption: workspace video files have no caption track */}
					<video
						className="library-media-video"
						controls
						playsInline
						preload="metadata"
						width={1280}
						height={720}
						src={fileUrl}
						aria-label={fileName}
						onError={() => setFailed(true)}
					/>
				</div>
			) : (
				<div className="library-media-audio-wrap">
					{/* biome-ignore lint/a11y/useMediaCaption: workspace audio files have no caption track */}
					<audio
						className="library-media-audio"
						controls
						preload="metadata"
						src={fileUrl}
						aria-label={fileName}
						onError={() => setFailed(true)}
					/>
				</div>
			)}
		</Modal>
	);
}
