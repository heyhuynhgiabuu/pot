// The composer (docs/design.md §7): one raised pill, an auto-growing field, a round Send button that is a Stop button
// while the bot works with nothing typed, a state placeholder, and the slash guard (composer.ts).
//
// Sends are by request id: the same text sent again after a failed attempt reuses its id, so a retry never duplicates
// the message. In a 1:1 bot chat, Enter while the bot is busy queues the message into `pi.inbox` (shown in the Queued
// Messages tray above the composer, with Send now / Edit / Delete actions); group chats keep their own route callback.
//
// Reply (P3a, Grok Bot screens 39–40): the chip above the field says what the message quotes, × (or Esc) cancels it,
// and a send puts the quoted block in front of the text the bot reads (web/src/message-actions.ts `composeWithQuote`).
// The chip is UI state only: the quote is plain text in the message, not a field of the submission.
//
// One composer serves a bot's chat (`slug`: it sends and stops through the bot's own routes) and a group chat (`send` and
// `abort` callbacks: the room's routes; `mentions` turns on the `@` picker). Either way the slash guard runs first and the
// callback only ever sees text that passed it.
//
// Files (docs/attach-files-plan.md, slice 7b): a bot's chat only, the "+" left of the field opens a one-item menu
// ("Attach files") that picks files into chips above the field, and Cmd/Ctrl+V pastes clipboard images and videos.
// The chips upload on Send, one by one, before the single send call; a failed chip stays (with its reason) and the
// message never goes while one is unfinished.
import {
	type ChangeEvent,
	type ClipboardEvent,
	type KeyboardEvent,
	type RefObject,
	Suspense,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { Alert } from "./Alert.tsx";
import {
	api,
	type BotContextInfo,
	newRequestId,
	peekVoiceStatus,
	prefetchVoiceStatus,
	UnauthorizedError,
} from "./api.ts";
import { defaultAppearance, readAppearance, subscribeAppearance } from "./appearance.ts";
import {
	type Attempt,
	attachFiles,
	attemptFor,
	type Chip,
	chipTitle,
	clipboardMediaFiles,
	MAX_ATTACHMENTS,
	refusedNote,
	sameAttempt,
	TOO_MANY,
	uploadChips,
} from "./attachments.ts";
import { BotMenuPortal } from "./BotMenu.tsx";
import { guardSlash, messagePlaceholder, type SlashNote } from "./composer.ts";
import { tr } from "./i18n.ts";
import { Avatar, Icon } from "./icons.tsx";
import { LazyBoundary, lazyScreen } from "./LazyBoundary.tsx";
import { filePreviewable, formatSize, libraryFileUrl } from "./library.ts";
import { insertMention, mentionMatches, mentionQuery } from "./mentions.ts";
import { composeWithQuote, replyPreview } from "./message-actions.ts";
import { optimizeBrowserDeps } from "./optimize-image-browser.ts";
import type { RoomMember } from "./rooms.ts";
import { loadSendKey, shouldSend } from "./send-key.ts";
import type { AttachmentDto } from "./state.ts";
import { stopLine } from "./stop-line.ts";
import type { ReplyTarget } from "./Timeline.tsx";
import { isSafariUserAgent, loadLiveReadyHint, selectVoiceMode } from "./voice.ts";
import type { MediaStreamLike, VoiceSessionHandle, VoiceSessionState } from "./voice-session.ts";

type VoicePhase = "idle" | "starting" | VoiceSessionState | "stopping";

const [VoiceLive, resetVoiceLive] = lazyScreen(() =>
	import("./VoiceLive.tsx").then((mod) => mod.VoiceLive),
);
const [ContextQuotaPopover, resetContextQuotaPopover] = lazyScreen(() =>
	import("./ContextQuotaPopover.tsx").then((mod) => mod.ContextQuotaPopover),
);

/** The field grows to this many pixels, then scrolls. */
const MAX_HEIGHT = 200;
/** Taller than this (px) = the text wrapped onto several lines: the pill gets the smaller radius. */
const WRAPPED_HEIGHT = 40;

/** How a group chat's composer sends and stops: the room's routes (the text has passed the slash guard). */
export type SendMessage = (
	text: string,
	requestId: string,
	mode: "messages" | "steer",
) => Promise<unknown>;

function AttachmentChip(props: { chip: Chip; sending: boolean; onRemove: (key: number) => void }) {
	const { chip, sending, onRemove } = props;
	const [preview, setPreview] = useState<string | undefined>();

	useEffect(() => {
		if (
			chip.previewUrl ||
			!chip.file.type.startsWith("image/") ||
			typeof FileReader === "undefined"
		) {
			setPreview(undefined);
			return;
		}
		let cancelled = false;
		const reader = new FileReader();
		reader.onload = () => {
			if (!cancelled && typeof reader.result === "string" && reader.result.startsWith("data:")) {
				setPreview(reader.result);
			}
		};
		reader.readAsDataURL(chip.file);
		return () => {
			cancelled = true;
			reader.abort();
		};
	}, [chip.file, chip.previewUrl]);

	const thumbUrl = chip.previewUrl ?? preview;
	if (thumbUrl) {
		return (
			<div
				className={`attach-chip thumb ${chip.status}`}
				title={chipTitle(chip)}
				aria-busy={chip.status === "uploading" ? true : undefined}
			>
				<img className="attach-thumb" src={thumbUrl} alt={chip.file.name} />
				<span className="attach-name sr-only">{chip.file.name}</span>
				{chip.status === "failed" && chip.reason ? (
					<span className="sr-only">{chip.reason}</span>
				) : null}
				<button
					type="button"
					className="ghost icon-btn attach-x"
					disabled={sending}
					onClick={() => onRemove(chip.key)}
				>
					<Icon name="x" size={12} />
					<span className="sr-only">{tr("Remove {name}", { name: chip.file.name })}</span>
				</button>
			</div>
		);
	}

	return (
		<div
			className={`attach-chip ${chip.status}`}
			title={chipTitle(chip)}
			aria-busy={chip.status === "uploading" ? true : undefined}
		>
			{chip.status === "failed" ? (
				<span className="attach-bang" aria-hidden="true">
					!
				</span>
			) : (
				<Icon name="file" size={14} />
			)}
			<span className="attach-name">{chip.file.name}</span>
			<span className="attach-size">
				{chip.status === "uploading"
					? tr("Uploading…")
					: chip.status === "failed"
						? tr("Not uploaded")
						: formatSize(chip.displaySize ?? chip.file.size)}
			</span>
			{chip.status === "failed" && chip.reason ? (
				<span className="sr-only">{chip.reason}</span>
			) : null}
			<button
				type="button"
				className="ghost icon-btn attach-x"
				disabled={sending}
				onClick={() => onRemove(chip.key)}
			>
				<Icon name="x" size={14} />
				<span className="sr-only">{`Remove ${chip.file.name}`}</span>
			</button>
		</div>
	);
}

/**
 * The picked files, above the field (the reply chip's row): name, human size, × to remove. A chip being uploaded says so,
 * a failed one shows "!" with the reason as its tooltip and stays until × (or a later Send that gets it through).
 */
export function AttachmentChipRow(props: {
	chips: readonly Chip[];
	/** A send is in flight: × waits (the upload loop holds these chips). */
	sending: boolean;
	onRemove: (key: number) => void;
}) {
	return (
		<div className="attach-chips">
			{props.chips.map((chip) => (
				<AttachmentChip
					key={chip.key}
					chip={chip}
					sending={props.sending}
					onRemove={props.onRemove}
				/>
			))}
		</div>
	);
}

/** Where the composer's messages go: a bot's address, or the callbacks of a group chat. */
type Target =
	| { slug: string; send?: undefined; abort?: undefined }
	| { slug?: undefined; send: SendMessage; abort: () => Promise<unknown> };

export function Composer(
	props: Target & {
		/** The bot's name, or what a group is called in the words around the field ("the group"). */
		botName: string;
		busy: boolean;
		text: string;
		onText: (text: string) => void;
		inputRef: RefObject<HTMLTextAreaElement | null>;
		onUnauthorized: () => void;
		/** The note's action: open the bot's Settings page at Websites. */
		onOpenSites: () => void;
		/** The message a reply quotes (undefined = an ordinary message). */
		quote?: ReplyTarget;
		onQuote: (target: ReplyTarget | undefined) => void;
		/** "Something else" on a bot's card: the typed message answers that card (its entry id), the chip says which question. */
		answering?: { id: number; question: string };
		onAnswering?: (target: { id: number; question: string } | undefined) => void;
		/** Replaces the state placeholder ("Message the group — type @ to pick who answers"). */
		placeholder?: string;
		/** The bot's role title, said after its name in the placeholder ("Message Jarvis · Thư ký cá nhân"). */
		roleTitle?: string;
		/** The group chat's hint while busy; 1:1 chats show status in the transcript instead. */
		busyHint?: string;
		/** Replaces the field's accessible name ("Message to <botName>"). */
		label?: string;
		/** A group chat's members: typing `@` offers them. Absent in a bot's own chat. */
		mentions?: readonly (RoomMember & { role?: string })[];
		/**
		 * The image lightbox is open over this chat (slice 9): `Message about "<name>"` in the field, and Send carries the
		 * open image as an attachment. Undefined when it is closed (a group chat never has one).
		 */
		lightbox?: { name: string; attach: () => Promise<string | undefined> };
		/** The message went (or the lightbox closed itself): stop asking it for an image. */
		onLightboxSent?: () => void;
		/** Programmatically attach a file (e.g. Live Browser screenshot) into the composer chips. */
		incomingFile?: { file: File; n: number };
		/** Programmatically attach one or more local files (e.g. drag-and-drop onto chat). */
		incomingFiles?: { files: readonly File[]; n: number };
		/** Already-uploaded files restored when editing a queued message or attached from Library. */
		restoredAttachments?: { items: readonly AttachmentDto[]; n: number };
		/** Called when a message send succeeds. */
		onSend?: () => void;
	},
) {
	const { botName, busy, text, onText, inputRef, onUnauthorized, onOpenSites, onQuote } = props;
	const appPref = useSyncExternalStore(subscribeAppearance, readAppearance, defaultAppearance);
	const spelling = appPref.spelling;
	const contextRing = appPref.contextRing;
	const quote = props.quote;
	const answering = props.answering;
	const [sending, setSending] = useState(false);
	const busyHint = busy ? props.busyHint : undefined;
	const [error, setError] = useState<string | undefined>();
	// What Stop ended besides the turn (one short line); cleared by the next action.
	const [stopNote, setStopNote] = useState<string | undefined>();
	const [note, setNote] = useState<SlashNote | undefined>();
	const [wrapped, setWrapped] = useState(false);
	const [voicePhase, setVoicePhase] = useState<VoicePhase>("idle");
	const [liveOpen, setLiveOpen] = useState(false);
	const voicePhaseRef = useRef<VoicePhase>("idle");
	const voiceGenRef = useRef(0);
	const voiceAbortRef = useRef<AbortController | undefined>(undefined);
	const voiceSession = useRef<VoiceSessionHandle | undefined>(undefined);
	const voiceStreamPromise = useRef<Promise<MediaStreamLike> | undefined>(undefined);
	const voiceModRef = useRef<typeof import("./voice-session.ts") | undefined>(undefined);
	const liveStreamPromise = useRef<Promise<MediaStream> | undefined>(undefined);
	const liveAudioCtx = useRef<AudioContext | undefined>(undefined);
	const setPhase = (next: VoicePhase): void => {
		voicePhaseRef.current = next;
		setVoicePhase(next);
	};
	const releasePendingVoiceStream = (): void => {
		const pending = voiceStreamPromise.current;
		voiceStreamPromise.current = undefined;
		if (!pending) return;
		void pending.then(
			(stream) => {
				for (const track of stream.getTracks()) track.stop();
			},
			() => {},
		);
	};
	const cancelVoice = (): void => {
		voiceGenRef.current += 1;
		voiceAbortRef.current?.abort();
		voiceAbortRef.current = undefined;
		releasePendingVoiceStream();
		const activeSession = voiceSession.current;
		voiceSession.current = undefined;
		activeSession?.cancel();
		if (voicePhaseRef.current !== "idle") setPhase("idle");
	};
	const releasePendingLiveMedia = (): void => {
		const pending = liveStreamPromise.current;
		liveStreamPromise.current = undefined;
		if (pending) {
			void pending.then(
				(stream) => {
					for (const track of stream.getTracks()) track.stop();
				},
				() => {},
			);
		}
		const ctx = liveAudioCtx.current;
		liveAudioCtx.current = undefined;
		if (ctx) void ctx.close().catch(() => {});
	};
	useEffect(() => {
		prefetchVoiceStatus();
		return () => {
			voiceGenRef.current += 1;
			voiceAbortRef.current?.abort();
			voiceAbortRef.current = undefined;
			const activeSession = voiceSession.current;
			voiceSession.current = undefined;
			activeSession?.cancel();
			const pending = voiceStreamPromise.current;
			voiceStreamPromise.current = undefined;
			if (pending) {
				void pending.then(
					(stream) => {
						for (const track of stream.getTracks()) track.stop();
					},
					() => {},
				);
			}
			const liveStream = liveStreamPromise.current;
			liveStreamPromise.current = undefined;
			if (liveStream) {
				void liveStream.then(
					(stream) => {
						for (const track of stream.getTracks()) track.stop();
					},
					() => {},
				);
			}
			const ctx = liveAudioCtx.current;
			liveAudioCtx.current = undefined;
			if (ctx) void ctx.close().catch(() => {});
		};
	}, []);
	const [ctxInfo, setCtxInfo] = useState<BotContextInfo | undefined>();
	const [quotaOpen, setQuotaOpen] = useState(false);
	const ringBtn = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		if (!props.slug || contextRing === "off") {
			setQuotaOpen(false);
			setCtxInfo(undefined);
			return;
		}
		if (busy) return;
		let alive = true;
		void api
			.botContext(props.slug)
			.then((data) => {
				if (alive) setCtxInfo(data);
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
	}, [props.slug, contextRing, busy]);

	const toggleVoice = (): void => {
		const phase = voicePhaseRef.current;
		if (phase === "starting") {
			cancelVoice();
			return;
		}
		if (phase === "recording") {
			if (!voiceSession.current) {
				cancelVoice();
				return;
			}
			setPhase("stopping");
			try {
				voiceSession.current.stop();
			} catch {
				cancelVoice();
			}
			return;
		}
		if (phase === "stopping" || phase === "transcribing") return;
		if (sending) return;
		setLiveOpen(false);
		setError(undefined);
		if (typeof window !== "undefined" && window.isSecureContext === false) {
			setError(tr("Microphone access requires HTTPS (for example via Tailscale Serve)."));
			return;
		}
		const gen = ++voiceGenRef.current;
		const controller = new AbortController();
		voiceAbortRef.current = controller;
		setPhase("starting");

		const peek = peekVoiceStatus();
		if (peek?.stale) void api.voiceStatus().catch(() => {});

		// On Safari/iOS, request microphone permission synchronously inside the click gesture ONLY when
		// server MediaRecorder mode is expected (avoids colliding with SpeechRecognition on Chrome/desktop).
		const safari = isSafariUserAgent();
		const hasMediaRecorder =
			typeof navigator !== "undefined" &&
			typeof navigator.mediaDevices?.getUserMedia === "function" &&
			typeof MediaRecorder !== "undefined";
		const hasSpeechRecognition =
			typeof window !== "undefined" &&
			Boolean(
				(
					window as unknown as {
						SpeechRecognition?: unknown;
						webkitSpeechRecognition?: unknown;
					}
				).SpeechRecognition ||
					(window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition,
			);
		const shouldPreAcquire =
			safari &&
			hasMediaRecorder &&
			(peek === undefined ||
				selectVoiceMode({
					status: peek.info,
					hasSpeechRecognition,
					hasMediaRecorder: true,
					isSafari: true,
				}) === "server");
		if (shouldPreAcquire) {
			releasePendingVoiceStream();
			const preAcquired = navigator.mediaDevices.getUserMedia({ audio: true });
			void preAcquired.catch(() => {});
			voiceStreamPromise.current = preAcquired;
		}

		void (async () => {
			let mod: typeof import("./voice-session.ts");
			try {
				mod = voiceModRef.current ?? (await import("./voice-session.ts"));
				voiceModRef.current = mod;
			} catch {
				releasePendingVoiceStream();
				if (gen === voiceGenRef.current && !controller.signal.aborted) {
					voiceAbortRef.current = undefined;
					setError(tr("Couldn't start voice input. Reload the page and try again."));
					setPhase("idle");
				}
				return;
			}
			if (gen !== voiceGenRef.current || controller.signal.aborted) {
				releasePendingVoiceStream();
				return;
			}
			const streamPromise = voiceStreamPromise.current;
			voiceStreamPromise.current = undefined;
			let settled = false;
			try {
				const handle = await mod.startVoiceSession({
					draft: latestTextRef.current,
					caret: latestCaretRef.current,
					status: peek?.info,
					streamPromise,
					signal: controller.signal,
					onUpdate: (nextText, nextCaret) => {
						if (gen !== voiceGenRef.current || nextText === latestTextRef.current) return;
						pending.current = nextCaret;
						onText(nextText);
					},
					onState: (next) => {
						if (gen !== voiceGenRef.current) return;
						if (next === "idle") {
							settled = true;
							voiceSession.current = undefined;
							voiceAbortRef.current = undefined;
						}
						setPhase(next);
					},
					onError: (msg) => {
						if (gen !== voiceGenRef.current) return;
						settled = true;
						voiceSession.current = undefined;
						voiceAbortRef.current = undefined;
						setError(msg);
						setPhase("idle");
					},
					onUnauthorized: () => {
						if (gen !== voiceGenRef.current) return;
						settled = true;
						voiceSession.current = undefined;
						voiceAbortRef.current = undefined;
						setPhase("idle");
						onUnauthorized();
					},
				});
				if (gen !== voiceGenRef.current || controller.signal.aborted) {
					handle.cancel();
					return;
				}
				if (!settled) voiceSession.current = handle;
			} catch (cause) {
				void mod.releaseStreamPromise(streamPromise);
				if (gen === voiceGenRef.current && !controller.signal.aborted) {
					voiceSession.current = undefined;
					voiceAbortRef.current = undefined;
					setError(cause instanceof Error ? cause.message : String(cause));
					setPhase("idle");
				}
			}
		})();
	};
	// The files picked for this message (a bot's chat only) and the "+" menu's anchor.
	const [chips, setChips] = useState<Chip[]>([]);
	const nextChip = useRef(1);
	// The row as the newest change leaves it: a pick is optimised across awaits, so the render's `chips` is stale by then.
	const chipRow = useRef<Chip[]>([]);
	// Every change goes through here, so the ref never lags the screen (a pick reads it for the fifth file, and the next
	// send uploads what the chips really are).
	const putChips = (update: (current: Chip[]) => Chip[]): void => {
		chipRow.current = update(chipRow.current);
		setChips((current) => update(current));
	};
	// Picks run one after another (a pick is async): a second one waits for the first to land and reads the row as it then
	// is — so five files at most still holds, and neither pick can undo the other.
	const picks = useRef<Promise<void>>(Promise.resolve());
	const [picker, setPicker] = useState<{ x: number; y: number; opener: HTMLElement } | undefined>();
	// A pick that was (partly) refused at once: over 20 MB, or past the fifth file.
	const [refused, setRefused] = useState<{ message: string; details: string } | undefined>();
	// The chip whose upload failed on the last Send: the message did not go, the chip waits for another try.
	const [uploadFailure, setUploadFailure] = useState<
		{ name: string; reason: string } | undefined
	>();
	const fileInput = useRef<HTMLInputElement>(null);
	const plusButton = useRef<HTMLButtonElement>(null);
	const attempt = useRef<(Attempt & { id: string }) | undefined>(undefined);
	// The `@` picker (a group chat only): where the caret is, which row is active, which half-typed mention Esc dismissed.
	const [caret, setCaret] = useState(0);
	const latestTextRef = useRef(text);
	latestTextRef.current = text;
	const latestCaretRef = useRef(caret);
	latestCaretRef.current = caret;
	const [active, setActive] = useState(0);
	const [dismissed, setDismissed] = useState<number | undefined>();
	const pending = useRef<number | undefined>(undefined);
	const typing = props.mentions ? mentionQuery(text, caret) : undefined;
	const matches =
		typing && props.mentions && typing.start !== dismissed
			? mentionMatches(props.mentions, typing.query)
			: [];
	const here = Math.min(active, Math.max(matches.length - 1, 0));

	// Grow with the text (CSSOM, not a style attribute: allowed under `style-src 'self'`).
	// biome-ignore lint/correctness/useExhaustiveDependencies: `text` is the trigger; the effect measures the DOM
	useLayoutEffect(() => {
		const el = inputRef.current;
		if (!el) return;
		el.style.height = "auto";
		const height = Math.min(el.scrollHeight, MAX_HEIGHT);
		el.style.height = `${height}px`;
		setWrapped(height > WRAPPED_HEIGHT);
	}, [text, inputRef]);

	// After a pick the caret goes behind the inserted "@Name " (the state only knows the text, so it waits for the render).
	// biome-ignore lint/correctness/useExhaustiveDependencies: `text` is the trigger; the effect moves the DOM caret
	useLayoutEffect(() => {
		const at = pending.current;
		if (at === undefined) return;
		pending.current = undefined;
		inputRef.current?.setSelectionRange(at, at);
		setCaret(at);
	}, [text, inputRef]);

	const choose = (member: RoomMember): void => {
		if (!typing) return;
		const next = insertMention(text, typing.start, caret, member.name);
		pending.current = next.caret;
		setDismissed(undefined);
		onText(next.text);
		inputRef.current?.focus();
	};

	const run = async (action: () => Promise<unknown>): Promise<boolean> => {
		setSending(true);
		setError(undefined);
		setStopNote(undefined);
		try {
			await action();
			return true;
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setError(cause instanceof Error ? cause.message : String(cause));
			return false;
		} finally {
			setSending(false);
		}
	};

	const submit = async (): Promise<void> => {
		const typed = text.trim();
		// Files (picked, or the lightbox's own image) may go without words: an empty bubble is never drawn.
		// Check emptiness BEFORE cancelling voice so Enter on an empty field never aborts an active recording.
		if ((!typed && chips.length === 0 && !props.lightbox) || sending) return;
		cancelVoice();
		// The guard reads what the user typed (a quote in front of `/bot hosts …` must not slip past it).
		// In a group chat there is no one bot's Websites page to point at: that command gets the plain terminal note.
		const first = guardSlash(typed, botName);
		const guard =
			props.send && !first.send && first.note.kind === "hosts" ? guardSlash("/", botName) : first;
		if (!guard.send) {
			setNote(guard.note); // never sent; the text stays
			return;
		}
		// What the bot reads: the quoted block first, then the typed text.
		const body = composeWithQuote(typed, quote?.text);
		const mode = props.send && busy ? "steer" : "messages";
		// The files go up first, one by one (nothing is uploaded when the guard refused); a failure keeps its chip and
		// stops here: the message is not sent, and Send again uploads only the chips still without a path.
		let paths: string[] = [];
		const slug = props.slug;
		if (slug) {
			setSending(true);
			setError(undefined);
			setUploadFailure(undefined);
			try {
				const outcome = await uploadChips(
					chips,
					(file) => api.upload(slug, file),
					(key, change) =>
						putChips((current) =>
							current.map((chip) => (chip.key === key ? { ...chip, ...change } : chip)),
						),
				);
				if (!outcome.ok) {
					setUploadFailure({ name: outcome.name, reason: outcome.reason });
					return;
				}
				paths = outcome.paths;
				// The lightbox's image rides along (slice 9): it goes to `uploads/` first unless it is already there,
				// because that is the one folder a message may carry files from.
				const fromLightbox = await props.lightbox?.attach();
				if (fromLightbox !== undefined) paths = [...paths, fromLightbox];
			} catch (cause) {
				if (cause instanceof UnauthorizedError) onUnauthorized();
				else setError(cause instanceof Error ? cause.message : String(cause));
				return;
			} finally {
				setSending(false);
			}
		}
		// (The quote is part of `body`: the same text plus the same quote reuses the id, a different one does not. The
		// same holds for the files: a resend with another file set is a new request, a true retry reuses the id.)
		// The retry check reads the paths the uploads produced (not the chips: a chip's path is filled in by the upload
		// itself, so the closure's copy is stale the moment the first file lands).
		const attemptOf = attemptFor(body, mode, answering?.id, paths);
		const retry = sameAttempt(attempt.current, attemptOf);
		const id = retry && attempt.current ? attempt.current.id : newRequestId();
		attempt.current = { ...attemptOf, id };
		const sent = props.send
			? () => props.send(body, id, mode)
			: () => api.send(props.slug, body, id, mode, answering?.id, paths);
		const went = await run(sent);
		if (went) {
			// The message carries the open image: the lightbox's job is done (Esc / × close it without sending).
			props.onLightboxSent?.();
			props.onSend?.();
			attempt.current = undefined;
			// Only clear what was sent: text typed while the uploads ran is the next message's draft.
			if (inputRef.current?.value === text) onText("");
			onQuote(undefined);
			props.onAnswering?.(undefined);
			putChips(() => []);
			setUploadFailure(undefined);
		}
	};

	/** The "+" menu: open upward from the button, or close it when it is already open (a second click). */
	const openPicker = (): void => {
		const box = plusButton.current?.getBoundingClientRect();
		const opener = plusButton.current;
		setPicker((current) =>
			current || !opener ? undefined : { x: box?.left ?? 0, y: (box?.top ?? 0) - 4, opener },
		);
	};

	/**
	 * The picker's answer: the files that fit become chips, the rest is named in an Alert and never uploaded. A picture over
	 * 2 MB is re-encoded first (docs/attach-files-plan.md, "Optimize images on pick"): its chip then carries the bytes that
	 * will actually go up, under the name the user picked, and `chipTitle` says what happened ("Optimized from 24.1 MB").
	 * An optimisation that fails keeps the file itself — `optimizeForUpload` answers the original's bytes, never a hole.
	 */
	const enqueueFiles = (files: File[]): void => {
		if (files.length === 0) return;
		picks.current = picks.current.then(async () => {
			// The queue must survive one pick's failure (it would otherwise skip every later pick).
			const from = nextChip.current;
			const result = await attachFiles(chipRow.current, files, from, {
				image: optimizeBrowserDeps(),
				fileOf: (bytes, original) =>
					new File([bytes], original.name, { type: bytes.type, lastModified: Date.now() }),
			});
			nextChip.current = result.nextKey;
			// Only this pick's own chips are added, and only to the row as it is now: a × during the optimisation must not be
			// undone by it, and an upload that started meanwhile keeps the path it filled in.
			const own = result.chips.filter((chip) => chip.key >= from);
			putChips((current) => [
				...current,
				...own.filter((chip) => !current.some((one) => one.key === chip.key)),
			]);
			setRefused(result.refused.length > 0 ? refusedNote(result.refused) : undefined);
		});
		picks.current = picks.current.catch((cause: unknown) => {
			// An optimisation that fails keeps the file (it never throws); a pick that throws outright still says so.
			setRefused({
				message: "Couldn't attach those files.",
				details: cause instanceof Error ? cause.message : String(cause),
			});
		});
	};

	const lastIncomingFile = useRef(0);
	const incomingFileRef = useRef(enqueueFiles);
	incomingFileRef.current = enqueueFiles;
	useEffect(() => {
		const next = props.incomingFile;
		if (!next || next.n === lastIncomingFile.current) return;
		lastIncomingFile.current = next.n;
		incomingFileRef.current([next.file]);
		inputRef.current?.focus();
	}, [props.incomingFile, inputRef]);

	const lastIncomingFiles = useRef(0);
	useEffect(() => {
		const next = props.incomingFiles;
		if (!next || next.files.length === 0 || next.n === lastIncomingFiles.current) return;
		lastIncomingFiles.current = next.n;
		incomingFileRef.current([...next.files]);
		inputRef.current?.focus();
	}, [props.incomingFiles, inputRef]);

	const lastRestored = useRef(0);
	const putChipsRef = useRef(putChips);
	putChipsRef.current = putChips;
	useEffect(() => {
		const next = props.restoredAttachments;
		const slug = props.slug;
		if (!next || !slug || next.n === lastRestored.current) return;
		lastRestored.current = next.n;
		const current = chipRow.current;
		const existing = new Set(current.map((c) => c.path).filter(Boolean));
		const added: Chip[] = [];
		const refused: { name: string; reason: string }[] = [];
		for (const att of next.items) {
			if (existing.has(att.path)) continue;
			if (current.length + added.length >= MAX_ATTACHMENTS) {
				refused.push({ name: att.name, reason: TOO_MANY });
				continue;
			}
			existing.add(att.path);
			const key = nextChip.current++;
			added.push({
				key,
				file: new File([], att.name),
				displaySize: att.size,
				status: "done",
				path: att.path,
				...(filePreviewable(att.name) ? { previewUrl: libraryFileUrl(slug, att.path) } : {}),
			});
		}
		if (added.length > 0) {
			putChipsRef.current((row) => [
				...row,
				...added.filter((chip) => !row.some((one) => one.key === chip.key)),
			]);
		}
		if (refused.length > 0) setRefused(refusedNote(refused));
		inputRef.current?.focus();
	}, [props.restoredAttachments, props.slug, inputRef]);

	const picked = (event: ChangeEvent<HTMLInputElement>): void => {
		const files = Array.from(event.target.files ?? []);
		event.target.value = ""; // the same file may be picked again after a ×
		enqueueFiles(files);
	};

	const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
		if (!props.slug || sending) return;
		const { files, suppressText } = clipboardMediaFiles(event.clipboardData);
		if (files.length === 0) return;
		if (suppressText) event.preventDefault();
		enqueueFiles(files);
	};

	const removeChip = (key: number): void => {
		putChips((current) => current.filter((chip) => chip.key !== key));
		setUploadFailure(undefined);
		inputRef.current?.focus();
	};

	const change = (next: string, at: number): void => {
		onText(next);
		setCaret(at);
		setActive(0);
		if (note && !next.trim().startsWith("/")) setNote(undefined);
	};

	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
		// Esc drops the quote chip and nothing else: the Enter rule below still decides what sends.
		if (event.key === "Escape" && quote) {
			event.preventDefault();
			onQuote(undefined);
			return;
		}
		// The same for the "Answering" chip of a card's Something else.
		if (event.key === "Escape" && answering) {
			event.preventDefault();
			props.onAnswering?.(undefined);
			return;
		}
		// The picker takes the arrows, Enter, Tab and Esc while it is open (an IME's own keys are never ours).
		if (matches.length > 0 && !event.nativeEvent.isComposing && event.keyCode !== 229) {
			const key = event.key;
			if (key === "ArrowDown" || key === "ArrowUp") {
				event.preventDefault();
				setActive((here + (key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length);
				return;
			}
			if ((key === "Enter" && !event.shiftKey) || key === "Tab") {
				event.preventDefault();
				const member = matches[here];
				if (member) choose(member);
				return;
			}
			if (key === "Escape") {
				event.preventDefault();
				setDismissed(typing?.start);
				return;
			}
		}
		if (event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === "m") {
			event.preventDefault();
			void toggleVoice();
			return;
		}
		// Which Enter sends is the per-browser choice (send-key.ts, Settings › General): by default Enter sends and Shift+Enter
		// starts a line; with "Send with ⌘↵" on, Enter starts a line and only ⌘↵ / Ctrl+↵ sends. An IME's Enter is never ours
		// in either mode (keyCode 229: Safari fires Enter after compositionend with isComposing=false — Vietnamese/CJK input).
		// The choice is read here, on each key press, so changing it in Settings applies without a reload.
		if (
			!shouldSend(
				{
					key: event.key,
					shiftKey: event.shiftKey,
					metaKey: event.metaKey,
					ctrlKey: event.ctrlKey,
					isComposing: event.nativeEvent.isComposing,
					keyCode: event.keyCode,
				},
				loadSendKey(),
			)
		)
			return;
		event.preventDefault();
		void submit();
	};

	const stopping = busy && text.trim() === "" && chips.length === 0;
	const ctxPct =
		ctxInfo?.contextWindow && ctxInfo.tokens ? (ctxInfo.tokens / ctxInfo.contextWindow) * 100 : 0;
	const sp = ctxInfo?.spend;
	const usePct = Math.max(
		0,
		...(ctxInfo?.billing === "plan"
			? (ctxInfo.quota?.windows.map((w) => w.usedPercent) ?? [])
			: []),
		sp?.botWeekly.weeklyUsd ? (sp.botWeekly.spent / sp.botWeekly.weeklyUsd) * 100 : 0,
		sp?.monthly.monthlyUsd ? (sp.monthly.spent / sp.monthly.monthlyUsd) * 100 : 0,
	);
	const ringPct = Math.min(100, Math.round(Math.max(ctxPct, usePct)));
	const ringLevel =
		ctxPct >= 85 || usePct >= 90 || sp?.monthly.reached || sp?.botWeekly.reached
			? "bad"
			: ctxPct >= 50 || usePct >= 70 || sp?.monthly.warned || sp?.botWeekly.warned
				? "warn"
				: "ok";
	const showRing = Boolean(
		props.slug && (contextRing === "on" || (contextRing === "auto" && ringLevel !== "ok")),
	);
	return (
		<div className="composer-area">
			{note ? (
				<div className="note" role="status">
					<span className="note-icon">
						<Icon name="terminal" />
					</span>
					<p>{note.text}</p>
					<div className="note-actions">
						{note.kind === "hosts" ? (
							<button
								type="button"
								className="ghost small"
								onClick={() => {
									setNote(undefined);
									onOpenSites();
								}}
							>
								{tr("Open Websites")}
							</button>
						) : null}
						<button type="button" className="ghost small" onClick={() => setNote(undefined)}>
							{tr("Dismiss")}
						</button>
					</div>
				</div>
			) : null}
			{error ? <Alert message={tr("Couldn't send that.")} details={error} live /> : null}
			{stopNote ? (
				<p className="stop-note" role="status">
					{stopNote}
				</p>
			) : null}
			{uploadFailure ? (
				<Alert
					message={tr("Couldn't upload {name}.", { name: uploadFailure.name })}
					details={uploadFailure.reason}
					live
				/>
			) : null}
			{refused ? (
				<Alert
					message={refused.message}
					details={refused.details}
					live
					action={{ label: tr("Dismiss"), onClick: () => setRefused(undefined) }}
				/>
			) : null}
			{chips.length > 0 ? (
				<AttachmentChipRow chips={chips} sending={sending} onRemove={removeChip} />
			) : null}
			{quote ? (
				<div className="quote-chip">
					<Icon name="reply" size={14} />
					{quote.from ? (
						// The quoted bot's own avatar (Grok Bot screen 45: the chip carries the quoted party's identity);
						// decorative, the text already names it. The user's own message quotes as "You", no avatar.
						<Avatar slug={quote.fromSlug ?? quote.from} name={quote.from} size={20} />
					) : null}
					<span className="quote-text">
						{tr("Replying to {who}: {preview}", {
							who: quote.from ? quote.from : tr("You"),
							preview: replyPreview(quote.text),
						})}
					</span>
					<button
						type="button"
						className="ghost icon-btn quote-x"
						onClick={() => {
							onQuote(undefined);
							inputRef.current?.focus();
						}}
					>
						<Icon name="x" size={14} />
						<span className="sr-only">{tr("Cancel reply")}</span>
					</button>
				</div>
			) : null}
			{answering ? (
				<div className="quote-chip">
					<Icon name="reply" size={14} />
					<span className="quote-text">
						{tr("Answering: {question}", { question: answering.question })}
					</span>
					<button
						type="button"
						className="ghost icon-btn quote-x"
						onClick={() => {
							props.onAnswering?.(undefined);
							inputRef.current?.focus();
						}}
					>
						<Icon name="x" size={14} />
						<span className="sr-only">{tr("Cancel answer")}</span>
					</button>
				</div>
			) : null}
			{matches.length > 0 ? (
				<div
					className="mention-list"
					id="mention-list"
					role="listbox"
					aria-label={tr("Bots in this chat")}
				>
					{matches.map((member, at) => (
						// A button, like the palette's rows: the list is walked with the arrow keys, so no row is a Tab stop.
						<button
							key={member.slug}
							type="button"
							id={`mention-option-${at}`}
							role="option"
							tabIndex={-1}
							aria-selected={at === here}
							className={at === here ? "mention-option active" : "mention-option"}
							// The field keeps the focus (and its caret) while a row is pressed.
							onMouseDown={(event) => event.preventDefault()}
							onClick={() => choose(member)}
						>
							<Avatar
								slug={member.slug}
								name={member.name}
								role={props.mentions?.find((known) => known.slug === member.slug)?.role}
								size={20}
							/>
							<span>{member.name}</span>
						</button>
					))}
				</div>
			) : null}
			<LazyBoundary
				title="Live voice"
				active={liveOpen && Boolean(props.slug)}
				onReset={resetVoiceLive}
				onClose={() => {
					releasePendingLiveMedia();
					resetVoiceLive();
					setLiveOpen(false);
				}}
			>
				{liveOpen && props.slug ? (
					<Suspense fallback={null}>
						<VoiceLive
							slug={props.slug}
							botName={botName}
							streamPromiseRef={liveStreamPromise}
							audioCtxRef={liveAudioCtx}
							onClose={() => {
								releasePendingLiveMedia();
								setLiveOpen(false);
							}}
							onUnauthorized={props.onUnauthorized}
						/>
					</Suspense>
				) : null}
			</LazyBoundary>
			<div className="composer-anchor">
				<LazyBoundary
					title="Context and usage"
					active={quotaOpen && showRing && Boolean(props.slug)}
					onReset={resetContextQuotaPopover}
					onClose={() => {
						resetContextQuotaPopover();
						setQuotaOpen(false);
						ringBtn.current?.focus();
					}}
				>
					{quotaOpen && showRing && props.slug ? (
						<Suspense fallback={null}>
							<ContextQuotaPopover
								slug={props.slug}
								info={ctxInfo}
								anchorRef={ringBtn}
								onUpdated={setCtxInfo}
								onClose={(restoreFocus) => {
									setQuotaOpen(false);
									if (restoreFocus) ringBtn.current?.focus();
								}}
								onUnauthorized={onUnauthorized}
							/>
						</Suspense>
					) : null}
				</LazyBoundary>
				<div className={wrapped ? "composer wrapped" : "composer"}>
					{props.slug ? (
						<button
							ref={plusButton}
							type="button"
							className={
								picker ? "ghost icon-btn composer-plus open" : "ghost icon-btn composer-plus"
							}
							aria-haspopup="menu"
							aria-expanded={picker !== undefined}
							title={tr("Add")}
							disabled={sending}
							onClick={openPicker}
						>
							<Icon name="plus" size={16} />
							<span className="sr-only">{tr("Add")}</span>
						</button>
					) : null}
					<textarea
						ref={inputRef}
						spellCheck={spelling}
						value={text}
						onChange={(event) => change(event.target.value, event.target.selectionStart)}
						onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
						onKeyDown={onKeyDown}
						onPaste={onPaste}
						placeholder={
							// The open lightbox wins (slice 9): the field says what its Send will carry. A group chat's own
							// placeholder is never overridden — it has no lightbox.
							props.placeholder ??
							(props.lightbox
								? tr('Message about "{name}"', { name: props.lightbox.name })
								: messagePlaceholder(botName, busy, props.roleTitle))
						}
						rows={1}
						maxLength={32000}
						aria-label={props.label ?? tr("Message to {botName}", { botName })}
						aria-describedby={busyHint ? "busy-hint" : undefined}
						aria-controls={matches.length > 0 ? "mention-list" : undefined}
						aria-activedescendant={matches.length > 0 ? `mention-option-${here}` : undefined}
						aria-autocomplete={matches.length > 0 ? "list" : undefined}
					/>
					{showRing ? (
						<button
							ref={ringBtn}
							type="button"
							className={
								quotaOpen
									? "ghost icon-btn context-ring-btn open"
									: "ghost icon-btn context-ring-btn"
							}
							data-level={ringLevel}
							aria-expanded={quotaOpen}
							aria-controls="context-quota-popover"
							aria-label={tr("Context and usage: {pct}%", { pct: ringPct })}
							onClick={() => setQuotaOpen((open) => !open)}
						>
							<svg className="context-ring-svg" viewBox="0 0 18 18" aria-hidden="true">
								<circle className="context-ring-track" cx="9" cy="9" r="7" />
								<circle
									className="context-ring-fill"
									cx="9"
									cy="9"
									r="7"
									pathLength={100}
									strokeDashoffset={100 - ringPct}
								/>
							</svg>
						</button>
					) : null}
					{voicePhase === "recording" ? (
						<button
							type="button"
							className="round voice-btn recording"
							aria-label={tr("Stop recording")}
							aria-pressed={true}
							title={tr("Stop recording (^M)")}
							onClick={() => toggleVoice()}
						>
							<span className="voice-waves" aria-hidden="true">
								<i />
								<i />
								<i />
							</span>
						</button>
					) : voicePhase === "starting" ? (
						<button
							type="button"
							className="round voice-btn busy"
							aria-label={tr("Starting…")}
							aria-pressed={true}
							title={tr("Starting…")}
							onClick={() => toggleVoice()}
						>
							<Icon name="spinner" size={16} />
						</button>
					) : voicePhase === "stopping" || voicePhase === "transcribing" ? (
						<button
							type="button"
							className="round voice-btn busy"
							aria-label={
								voicePhase === "transcribing" ? tr("Transcribing…") : tr("Stop recording")
							}
							disabled
						>
							<Icon name="spinner" size={16} />
						</button>
					) : (
						<button
							type="button"
							className="ghost icon-btn voice-btn"
							aria-label={tr("Start recording")}
							aria-pressed={false}
							title={tr("Start recording (^M)")}
							disabled={sending}
							onClick={() => toggleVoice()}
						>
							<Icon name="mic" size={16} />
						</button>
					)}
					{props.slug && voicePhase === "idle" ? (
						<button
							type="button"
							className={liveOpen ? "round live-voice-btn active" : "ghost icon-btn live-voice-btn"}
							aria-label={tr("Start live voice")}
							aria-pressed={liveOpen}
							title={tr("Live voice")}
							disabled={sending}
							onClick={() => {
								cancelVoice();
								if (liveOpen) {
									releasePendingLiveMedia();
									setLiveOpen(false);
									return;
								}
								// Unlock AudioContext synchronously in the click gesture for Safari; pre-acquire mic only
								// for returning users who already picked a voice (avoids permission prompt during picker).
								releasePendingLiveMedia();
								if (typeof window !== "undefined") {
									const AudioCtx =
										window.AudioContext ||
										(window as unknown as { webkitAudioContext?: typeof AudioContext })
											.webkitAudioContext;
									if (AudioCtx) {
										try {
											const ctx = new AudioCtx();
											if (ctx.state === "suspended") void ctx.resume().catch(() => {});
											liveAudioCtx.current = ctx;
										} catch {
											// Ignore AudioContext init failure; VoiceLive reports it if needed.
										}
									}
									if (
										loadLiveReadyHint() &&
										typeof navigator !== "undefined" &&
										typeof navigator.mediaDevices?.getUserMedia === "function"
									) {
										const pending = navigator.mediaDevices.getUserMedia({
											audio: {
												channelCount: 1,
												echoCancellation: true,
												noiseSuppression: true,
												autoGainControl: true,
											},
										});
										void pending.catch(() => {});
										liveStreamPromise.current = pending;
									}
								}
								setLiveOpen(true);
							}}
						>
							<Icon name="live-voice" size={16} />
						</button>
					) : null}
					{stopping ? (
						<button
							type="button"
							className="round stop"
							onClick={() =>
								void run(async () => {
									if (props.abort) await props.abort();
									else setStopNote(stopLine(await api.abort(props.slug)));
								})
							}
						>
							<Icon name="stop" />
							<span className="sr-only">{tr("Stop")}</span>
						</button>
					) : (
						<button
							type="button"
							className="round send"
							disabled={sending || (!text.trim() && chips.length === 0 && !props.lightbox)}
							onClick={() => void submit()}
						>
							<Icon name="send" />
							<span className="sr-only">{tr("Send")}</span>
						</button>
					)}
				</div>
			</div>
			{props.slug ? (
				<input
					ref={fileInput}
					type="file"
					multiple
					hidden
					tabIndex={-1}
					aria-hidden="true"
					onChange={picked}
				/>
			) : null}
			{picker ? (
				<BotMenuPortal
					label={tr("Add to your message")}
					items={[{ action: "attach", label: tr("Attach files") }]}
					x={picker.x}
					y={picker.y}
					above
					opener={picker.opener}
					onChoose={(action) => {
						setPicker(undefined);
						if (action === "attach") fileInput.current?.click();
					}}
					onClose={(restoreFocus) => {
						if (restoreFocus) picker.opener.focus();
						setPicker(undefined);
					}}
				/>
			) : null}
			{busyHint ? (
				<div className="busy-hint text-shimmer" id="busy-hint">
					{busyHint}
				</div>
			) : null}
		</div>
	);
}
