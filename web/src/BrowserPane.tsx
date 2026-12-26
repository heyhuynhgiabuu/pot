// Lazy-loaded Live Browser Side Pane (docs/browser-design.md Slice 3 + Antigravity toolbar).
// Connects to `GET /api/bots/:slug/browser/stream` over SSE (`state` + `frame` metadata), displays JPEG frames from
// same-origin `GET /api/bots/:slug/browser/frame/:seq` (no CSP `img-src` widening), adapts Chrome's viewport via
// `ResizeObserver` -> `POST /api/bots/:slug/browser/viewport`, and provides Downloads, Point-and-Comment, Screenshot-to-
// composer, Open in external browser, Take control, and durable handoff.
import {
	type FormEvent,
	type KeyboardEvent,
	type MouseEvent,
	type PointerEvent,
	useCallback,
	useEffect,
	useRef,
	useState,
	type WheelEvent,
} from "react";
import type {
	BrowserFrameEvent,
	BrowserInspectResult,
	BrowserStatusView,
} from "../../src/shared/browser.ts";
import { createTouchStageTracker, shouldFreezeBrowserViewport } from "./browser-touch.ts";
import { tr, trPlural } from "./i18n.ts";
import { Icon } from "./icons.tsx";

const SPECIAL_KEYS = new Set([
	"Enter",
	"Backspace",
	"Delete",
	"Tab",
	"Escape",
	"ArrowUp",
	"ArrowDown",
	"ArrowLeft",
	"ArrowRight",
	"Home",
	"End",
	"PageUp",
	"PageDown",
	" ",
]);

const HANDOFF_LABELS: Record<string, string> = {
	captcha: "Verification needed",
	"2fa": "Two-factor code needed",
	login: "Sign in needed",
	payment: "Payment step needed",
	other: "Your turn",
};

function splitUrl(raw: string): { origin: string; rest: string } {
	if (!raw) return { origin: tr("No page open"), rest: "" };
	try {
		const parsed = new URL(raw);
		const rest = `${parsed.pathname === "/" ? "" : parsed.pathname}${parsed.search}${parsed.hash}`;
		return { origin: parsed.host || parsed.origin, rest };
	} catch {
		return { origin: raw, rest: "" };
	}
}

function safeHttpUrl(raw: string): string | null {
	if (!raw) return null;
	try {
		const parsed = new URL(raw);
		return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : null;
	} catch {
		return null;
	}
}

function formatBytes(bytes: number): string {
	if (bytes <= 0) return "0 B";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function BrowserPane(props: {
	slug: string;
	botName: string;
	initialStatus?: BrowserStatusView | null;
	navigateTo?: { url: string; n: number };
	onStatusChange?: (status: BrowserStatusView) => void;
	onAttachScreenshot?: (file: File) => void;
	onCompose?: (text: string) => void;
	onUnauthorized: () => void;
	onClose: () => void;
}) {
	const {
		slug,
		botName,
		initialStatus,
		navigateTo,
		onStatusChange,
		onAttachScreenshot,
		onCompose,
		onUnauthorized,
		onClose,
	} = props;
	const [status, setStatus] = useState<BrowserStatusView | null>(initialStatus ?? null);
	const [frame, setFrame] = useState<BrowserFrameEvent | null>(null);
	const [expanded, setExpanded] = useState(false);
	const [urlDraft, setUrlDraft] = useState(initialStatus?.url ?? "");
	const [editingUrl, setEditingUrl] = useState(false);
	const [downloadsOpen, setDownloadsOpen] = useState(false);
	const [moreOpen, setMoreOpen] = useState(false);
	const [kbOpen, setKbOpen] = useState(false);
	const [kbFocused, setKbFocused] = useState(false);
	const [kbText, setKbText] = useState("");
	const [commentMode, setCommentMode] = useState(false);
	const [hoveredEl, setHoveredEl] = useState<BrowserInspectResult | null>(null);
	const [pickedEl, setPickedEl] = useState<BrowserInspectResult | null>(null);
	const [commentText, setCommentText] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const stageRef = useRef<HTMLDivElement>(null);
	const imgRef = useRef<HTMLImageElement>(null);
	const overlayRef = useRef<HTMLCanvasElement>(null);
	const urlInputRef = useRef<HTMLInputElement>(null);
	const commentInputRef = useRef<HTMLInputElement>(null);
	const kbInputRef = useRef<HTMLInputElement>(null);
	const moreWrapRef = useRef<HTMLDivElement>(null);
	const moreBtnRef = useRef<HTMLButtonElement>(null);
	const touchTrackerRef = useRef(createTouchStageTracker());
	const viewportFrozenRef = useRef(false);
	const syncViewportRef = useRef<((force: boolean) => void) | null>(null);
	const sawKbHandoffAt = useRef<number | null>(null);
	const lastMoveAt = useRef(0);
	const lastInspectAt = useRef(0);
	const lastSentViewport = useRef<{ width: number; height: number; dpr: number } | null>(null);
	const onStatusRef = useRef(onStatusChange);
	onStatusRef.current = onStatusChange;

	const postJson = useCallback(
		async <T,>(path: string, body: unknown): Promise<T | undefined> => {
			const response = await fetch(path, {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
			if (response.status === 401) {
				onUnauthorized();
				return undefined;
			}
			const payload = await response.json().catch(() => ({}));
			if (!response.ok) {
				const message =
					typeof payload?.error === "string"
						? payload.error
						: `Request failed (${response.status})`;
				throw new Error(message);
			}
			return payload as T;
		},
		[onUnauthorized],
	);

	useEffect(() => {
		const url = `/api/bots/${encodeURIComponent(slug)}/browser/stream`;
		const source = new EventSource(url);
		const onState = (event: MessageEvent) => {
			try {
				const next = JSON.parse(event.data) as BrowserStatusView;
				setStatus(next);
				if (!next.active) setFrame(null);
				onStatusRef.current?.(next);
			} catch {
				// Ignore malformed SSE payloads.
			}
		};
		const onFrame = (event: MessageEvent) => {
			try {
				const next = JSON.parse(event.data) as BrowserFrameEvent;
				setFrame(next);
			} catch {
				// Ignore malformed SSE payloads.
			}
		};
		source.addEventListener("state", onState);
		source.addEventListener("frame", onFrame);
		return () => {
			source.removeEventListener("state", onState);
			source.removeEventListener("frame", onFrame);
			source.close();
		};
	}, [slug]);

	const interactive = Boolean(status?.active && !commentMode && (status.control || status.handoff));
	const vpWidth = frame?.width ?? status?.width ?? 1280;
	const vpHeight = frame?.height ?? status?.height ?? 800;

	// Auto-open the mobile virtual keyboard bar once per login/2FA handoff on narrow/touch viewports.
	useEffect(() => {
		const handoff = status?.handoff;
		if (!handoff) {
			sawKbHandoffAt.current = null;
			return;
		}
		if (sawKbHandoffAt.current === handoff.at) return;
		if (handoff.reason !== "login" && handoff.reason !== "2fa") return;
		const isMobileOrTouch =
			typeof window !== "undefined" &&
			typeof window.matchMedia === "function" &&
			window.matchMedia("(max-width: 767px), (hover: none)").matches;
		if (!isMobileOrTouch) return;
		sawKbHandoffAt.current = handoff.at;
		setKbOpen(true);
	}, [status?.handoff]);

	// Sync Chrome's viewport to the actual `.browser-stage` dimensions so the page renders full-bleed without letterboxing.
	useEffect(() => {
		const stage = stageRef.current;
		if (!stage) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let disposed = false;

		const sync = (force: boolean) => {
			if (disposed || viewportFrozenRef.current) return;
			const rect = stage.getBoundingClientRect();
			const width = Math.round(rect.width);
			const height = Math.round(rect.height);
			if (width < 200 || height < 200) return;
			const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
			const prev = lastSentViewport.current;
			if (
				!force &&
				prev &&
				Math.abs(prev.width - width) < 4 &&
				Math.abs(prev.height - height) < 4 &&
				Math.abs(prev.dpr - dpr) < 0.05
			) {
				return;
			}
			lastSentViewport.current = { width, height, dpr };
			void postJson<BrowserStatusView>(`/api/bots/${encodeURIComponent(slug)}/browser/viewport`, {
				width,
				height,
				dpr,
			})
				.then((next) => {
					if (!disposed && next) {
						setStatus(next);
						onStatusRef.current?.(next);
					}
				})
				.catch(() => {});
		};

		syncViewportRef.current = sync;
		sync(true);
		const schedule = () => {
			if (timer) clearTimeout(timer);
			timer = setTimeout(() => sync(false), 150);
		};
		if (typeof ResizeObserver === "undefined") {
			window.addEventListener("resize", schedule);
			return () => {
				disposed = true;
				syncViewportRef.current = null;
				if (timer) clearTimeout(timer);
				window.removeEventListener("resize", schedule);
			};
		}
		const observer = new ResizeObserver(schedule);
		observer.observe(stage);
		return () => {
			disposed = true;
			syncViewportRef.current = null;
			if (timer) clearTimeout(timer);
			observer.disconnect();
		};
	}, [slug, postJson]);

	// Freeze remote Chrome viewport resizes while the mobile keyboard bar is open or focused, then re-sync when closed.
	const activeKb = kbOpen && interactive;
	useEffect(() => {
		if (!interactive) {
			touchTrackerRef.current.onCancel();
			if (kbFocused) setKbFocused(false);
			if (kbOpen) setKbOpen(false);
		}
		const frozen = shouldFreezeBrowserViewport({
			kbBarOpen: activeKb,
			kbFocused: kbFocused && activeKb,
		});
		const wasFrozen = viewportFrozenRef.current;
		viewportFrozenRef.current = frozen;
		if (wasFrozen && !frozen) syncViewportRef.current?.(false);
	}, [activeKb, interactive, kbFocused, kbOpen]);

	useEffect(() => {
		if (!moreOpen) return;
		const onDown = (event: globalThis.PointerEvent) => {
			if (event.target instanceof Node && moreWrapRef.current?.contains(event.target)) return;
			setMoreOpen(false);
		};
		const onKey = (event: globalThis.KeyboardEvent) => {
			if (event.key === "Escape" && !event.defaultPrevented) {
				event.preventDefault();
				setMoreOpen(false);
				moreBtnRef.current?.focus();
			}
		};
		document.addEventListener("pointerdown", onDown);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", onDown);
			document.removeEventListener("keydown", onKey);
		};
	}, [moreOpen]);

	const imageDrawBox = useCallback(() => {
		const el = imgRef.current;
		if (!el) return null;
		const rect = el.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) return null;
		let drawLeft = rect.left;
		let drawTop = rect.top;
		let drawWidth = rect.width;
		let drawHeight = rect.height;
		if (el.naturalWidth > 0 && el.naturalHeight > 0) {
			const imgRatio = el.naturalWidth / el.naturalHeight;
			const boxRatio = rect.width / rect.height;
			if (imgRatio > boxRatio) {
				drawHeight = rect.width / imgRatio;
				drawTop = rect.top + (rect.height - drawHeight) / 2;
			} else {
				drawWidth = rect.height * imgRatio;
				drawLeft = rect.left + (rect.width - drawWidth) / 2;
			}
		}
		return { drawLeft, drawTop, drawWidth, drawHeight, stageRect: rect };
	}, []);

	const toViewportCoords = (clientX: number, clientY: number): { x: number; y: number } | null => {
		const box = imageDrawBox();
		if (!box) return null;
		const x = Math.round(((clientX - box.drawLeft) / box.drawWidth) * vpWidth);
		const y = Math.round(((clientY - box.drawTop) / box.drawHeight) * vpHeight);
		return {
			x: Math.max(0, Math.min(vpWidth, x)),
			y: Math.max(0, Math.min(vpHeight, y)),
		};
	};

	// Draw blue highlight box on `<canvas>` overlay in Comment mode (CSP clean).
	useEffect(() => {
		const canvas = overlayRef.current;
		const stage = stageRef.current;
		if (!canvas || !stage) return;
		const rect = stage.getBoundingClientRect();
		const dpr = Math.min(2, window.devicePixelRatio || 1);
		const w = Math.max(1, Math.round(rect.width * dpr));
		const h = Math.max(1, Math.round(rect.height * dpr));
		if (canvas.width !== w) canvas.width = w;
		if (canvas.height !== h) canvas.height = h;
		const ctx = canvas.getContext("2d");
		if (!ctx) return;
		ctx.clearRect(0, 0, w, h);
		const target = commentMode ? (pickedEl ?? hoveredEl) : null;
		if (!target) return;
		const box = imageDrawBox();
		if (!box) return;
		const offsetX = box.drawLeft - rect.left;
		const offsetY = box.drawTop - rect.top;
		const scaleX = box.drawWidth / Math.max(1, vpWidth);
		const scaleY = box.drawHeight / Math.max(1, vpHeight);
		const rx = (offsetX + target.rect.x * scaleX) * dpr;
		const ry = (offsetY + target.rect.y * scaleY) * dpr;
		const rw = Math.max(4, target.rect.width * scaleX * dpr);
		const rh = Math.max(4, target.rect.height * scaleY * dpr);
		ctx.fillStyle = "rgba(91, 149, 234, 0.14)";
		ctx.strokeStyle = "#5b95ea";
		ctx.lineWidth = 2 * dpr;
		ctx.fillRect(rx, ry, rw, rh);
		ctx.strokeRect(rx, ry, rw, rh);
	}, [commentMode, pickedEl, hoveredEl, vpWidth, vpHeight, imageDrawBox]);

	const sendInput = useCallback(
		(payload: Record<string, unknown>) => {
			if (!interactive) return;
			void postJson(`/api/bots/${encodeURIComponent(slug)}/browser/input`, payload).catch((err) => {
				setError(err instanceof Error ? err.message : String(err));
			});
		},
		[interactive, postJson, slug],
	);

	const inspectAt = useCallback(
		async (x: number, y: number): Promise<BrowserInspectResult | null> => {
			const res = await postJson<{ element: BrowserInspectResult | null }>(
				`/api/bots/${encodeURIComponent(slug)}/browser/inspect`,
				{ x, y },
			);
			return res?.element ?? null;
		},
		[postJson, slug],
	);

	const onStageClick = (event: MouseEvent<HTMLDivElement>) => {
		if (touchTrackerRef.current.shouldSuppressClick(performance.now())) return;
		const coords = toViewportCoords(event.clientX, event.clientY);
		if (!coords) return;
		if (commentMode && status?.active) {
			setError(null);
			void inspectAt(coords.x, coords.y)
				.then((el) => {
					if (el) {
						setPickedEl(el);
						setTimeout(() => commentInputRef.current?.focus(), 0);
					}
				})
				.catch((err) => setError(err instanceof Error ? err.message : String(err)));
			return;
		}
		if (!interactive) return;
		stageRef.current?.focus();
		setError(null);
		sendInput({ kind: "click", x: coords.x, y: coords.y, button: "left" });
	};

	const onStageContextMenu = (event: MouseEvent<HTMLDivElement>) => {
		if (!interactive) return;
		event.preventDefault();
		stageRef.current?.focus();
		const coords = toViewportCoords(event.clientX, event.clientY);
		if (!coords) return;
		sendInput({ kind: "click", x: coords.x, y: coords.y, button: "right" });
	};

	const onStagePointerDown = (event: PointerEvent<HTMLDivElement>) => {
		if (!interactive || event.pointerType !== "touch") return;
		try {
			event.currentTarget.setPointerCapture?.(event.pointerId);
		} catch {
			// Ignore synthetic or already-released pointers without dropping touch tracking.
		}
		touchTrackerRef.current.onDown(event.pointerId, event.clientX, event.clientY);
	};

	const onStagePointerMove = (event: PointerEvent<HTMLDivElement>) => {
		const now = performance.now();
		if (interactive && event.pointerType === "touch") {
			const result = touchTrackerRef.current.onMove(
				event.pointerId,
				event.clientX,
				event.clientY,
				now,
			);
			if (result?.kind === "wheel") {
				const coords = toViewportCoords(event.clientX, event.clientY) ?? {
					x: Math.round(vpWidth / 2),
					y: Math.round(vpHeight / 2),
				};
				sendInput({
					kind: "wheel",
					x: coords.x,
					y: coords.y,
					deltaX: result.deltaX,
					deltaY: result.deltaY,
				});
			}
			return;
		}
		if (commentMode && status?.active && !pickedEl) {
			if (now - lastInspectAt.current < 140) return;
			lastInspectAt.current = now;
			const coords = toViewportCoords(event.clientX, event.clientY);
			if (!coords) return;
			void inspectAt(coords.x, coords.y)
				.then((el) => setHoveredEl(el))
				.catch(() => {});
			return;
		}
		if (!interactive) return;
		if (now - lastMoveAt.current < 80) return;
		lastMoveAt.current = now;
		const coords = toViewportCoords(event.clientX, event.clientY);
		if (!coords) return;
		sendInput({ kind: "move", x: coords.x, y: coords.y });
	};

	const onStagePointerUp = (event: PointerEvent<HTMLDivElement>) => {
		if (event.pointerType !== "touch") return;
		const result = touchTrackerRef.current.onUp(
			event.pointerId,
			event.clientX,
			event.clientY,
			performance.now(),
		);
		if (!interactive) return;
		if (result?.kind === "tap") {
			const coords = toViewportCoords(result.x, result.y);
			if (!coords) return;
			setError(null);
			sendInput({ kind: "click", x: coords.x, y: coords.y, button: "left" });
		}
	};

	const onStagePointerCancel = (event: PointerEvent<HTMLDivElement>) => {
		if (event.pointerType === "touch") touchTrackerRef.current.onCancel(event.pointerId);
	};

	const sendKbText = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (!interactive || !kbText) return;
		sendInput({ kind: "text", text: kbText });
		setKbText("");
	};

	const onStageWheel = (event: WheelEvent<HTMLDivElement>) => {
		if (!interactive) return;
		const coords = toViewportCoords(event.clientX, event.clientY) ?? {
			x: Math.round(vpWidth / 2),
			y: Math.round(vpHeight / 2),
		};
		sendInput({
			kind: "wheel",
			x: coords.x,
			y: coords.y,
			deltaX: Math.round(event.deltaX),
			deltaY: Math.round(event.deltaY),
		});
	};

	const onStageKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (!interactive) return;
		if (event.metaKey || event.ctrlKey || event.altKey) return;
		if (SPECIAL_KEYS.has(event.key)) {
			event.preventDefault();
			sendInput({ kind: "keydown", key: event.key === " " ? "Space" : event.key });
			return;
		}
		if (event.key.length === 1) {
			event.preventDefault();
			sendInput({ kind: "text", text: event.key });
		}
	};

	const lastNavN = useRef(0);
	const runNavRef = useRef<
		(op: "back" | "forward" | "reload" | "goto" | "close", url?: string) => Promise<void>
	>(async () => {});

	useEffect(() => {
		if (!initialStatus?.active && !navigateTo) urlInputRef.current?.focus();
	}, [initialStatus?.active, navigateTo]);

	useEffect(() => {
		if (!navigateTo || navigateTo.n === lastNavN.current) return;
		lastNavN.current = navigateTo.n;
		setEditingUrl(false);
		setUrlDraft(navigateTo.url);
		void runNavRef.current("goto", navigateTo.url);
	}, [navigateTo]);

	useEffect(() => {
		if (!editingUrl) setUrlDraft(status?.url ?? "");
	}, [status?.url, editingUrl]);

	const runNav = async (op: "back" | "forward" | "reload" | "goto" | "close", url?: string) => {
		setBusy(true);
		setError(null);
		try {
			const next = await postJson<BrowserStatusView>(
				`/api/bots/${encodeURIComponent(slug)}/browser/nav`,
				url !== undefined ? { op, url } : { op },
			);
			if (next) {
				setStatus(next);
				if (!next.active) {
					setFrame(null);
					setCommentMode(false);
					setPickedEl(null);
					setHoveredEl(null);
				}
				onStatusRef.current?.(next);
			}
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};
	runNavRef.current = runNav;

	const onAddressSubmit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const target = urlDraft.trim();
		if (!target) return;
		setEditingUrl(false);
		urlInputRef.current?.blur();
		void runNav("goto", target);
	};

	const captureFrameFile = useCallback(async (): Promise<File | undefined> => {
		if (!frame) return undefined;
		const framePath = `/api/bots/${encodeURIComponent(slug)}/browser/frame/${frame.seq}`;
		const res = await fetch(framePath, { credentials: "same-origin" });
		if (res.status === 401) {
			onUnauthorized();
			return undefined;
		}
		if (!res.ok) throw new Error(`Could not capture screenshot (${res.status})`);
		const blob = await res.blob();
		const name = `browser-${(status?.host || slug).replace(/[^a-z0-9.-]+/gi, "-")}.jpg`;
		return new File([blob], name, { type: "image/jpeg", lastModified: Date.now() });
	}, [frame, slug, status?.host, onUnauthorized]);

	const attachScreenshot = async () => {
		if (!frame || !onAttachScreenshot) return;
		setBusy(true);
		setError(null);
		try {
			const file = await captureFrameFile();
			if (file) onAttachScreenshot(file);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	const submitComment = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const note = commentText.trim();
		if (!note || !pickedEl) return;
		setBusy(true);
		setError(null);
		try {
			if (onAttachScreenshot && frame) {
				const file = await captureFrameFile();
				if (file) onAttachScreenshot(file);
			}
			const elDesc = `${pickedEl.role || pickedEl.tag} "${pickedEl.label.slice(0, 60)}"`;
			const prefix = status?.url ? `On ${status.url} (${elDesc})` : `Regarding ${elDesc}`;
			onCompose?.(`${prefix}: ${note}`);
			setCommentText("");
			setPickedEl(null);
			setHoveredEl(null);
			setCommentMode(false);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	const toggleControl = async () => {
		if (!status) return;
		setBusy(true);
		setError(null);
		try {
			const next = await postJson<BrowserStatusView>(
				`/api/bots/${encodeURIComponent(slug)}/browser/control`,
				{ enabled: !status.control },
			);
			if (next) {
				setStatus(next);
				onStatusRef.current?.(next);
				if (next.control) {
					setCommentMode(false);
					setPickedEl(null);
					stageRef.current?.focus();
				}
			}
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	const decideHandoff = async (decision: "continue" | "cancel") => {
		setBusy(true);
		setError(null);
		try {
			const result = await postJson<{ ok: boolean; status: BrowserStatusView }>(
				`/api/bots/${encodeURIComponent(slug)}/browser/handoff`,
				{ decision },
			);
			if (result?.status) {
				setStatus(result.status);
				onStatusRef.current?.(result.status);
			}
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	const { origin } = splitUrl(status?.url ?? "");
	const forgetSiteCookies = async (host: string): Promise<void> => {
		setBusy(true);
		setError(null);
		setNotice(null);
		try {
			const res = await postJson<{ ok: boolean; cleared: boolean; host: string }>(
				`/api/bots/${encodeURIComponent(slug)}/browser/forget-site`,
				{ host },
			);
			if (res) {
				setNotice(
					res.cleared
						? tr("Cleared site data for {host}.", { host: res.host })
						: tr("No saved site data found for {host}.", { host: res.host }),
				);
			}
		} catch (err) {
			setError(err instanceof Error ? err.message : tr("Couldn't clear site data."));
		} finally {
			setBusy(false);
		}
	};

	const safeExternal = safeHttpUrl(status?.url ?? "");
	const currentHost = (() => {
		if (!safeExternal) return null;
		try {
			return new URL(safeExternal).hostname.toLowerCase() || null;
		} catch {
			return null;
		}
	})();
	const isHttps = safeExternal?.startsWith("https://") ?? false;
	const frameUrl = frame
		? `/api/bots/${encodeURIComponent(slug)}/browser/frame/${frame.seq}`
		: null;
	const downloads = status?.downloads ?? [];

	return (
		<aside
			id="browser-pane"
			className={expanded ? "browser-pane expanded" : "browser-pane"}
			aria-label={tr("{name} live browser", { name: botName })}
		>
			<div className="browser-bar">
				<div className="browser-bar-actions browser-desktop-only">
					<button
						type="button"
						className="browser-icon-btn"
						aria-label={tr("Back")}
						title={tr("Back")}
						disabled={busy || !status?.active || status.canGoBack === false}
						onClick={() => void runNav("back")}
					>
						<Icon name="arrow-left" size={16} />
					</button>
					<button
						type="button"
						className="browser-icon-btn"
						aria-label={tr("Forward")}
						title={tr("Forward")}
						disabled={busy || !status?.active || status.canGoForward === false}
						onClick={() => void runNav("forward")}
					>
						<Icon name="arrow-right" size={16} />
					</button>
					<button
						type="button"
						className="browser-icon-btn"
						aria-label={tr("Reload")}
						title={tr("Reload")}
						disabled={busy || !status?.active}
						onClick={() => void runNav("reload")}
					>
						<Icon name="refresh" size={16} />
					</button>
				</div>
				<form className="browser-url-form" onSubmit={onAddressSubmit}>
					<span className="browser-url-icon" aria-hidden="true">
						<Icon name={isHttps ? "lock" : "globe"} size={14} />
					</span>
					<input
						ref={urlInputRef}
						type="text"
						className="browser-url-input"
						aria-label={tr("Browser address")}
						placeholder={tr("Enter website address…")}
						value={urlDraft}
						disabled={busy}
						onFocus={(event) => {
							setEditingUrl(true);
							event.currentTarget.select();
						}}
						onBlur={() => {
							setEditingUrl(false);
							setUrlDraft(status?.url ?? "");
						}}
						onChange={(event) => setUrlDraft(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === "Escape") {
								event.preventDefault();
								setEditingUrl(false);
								setUrlDraft(status?.url ?? "");
								event.currentTarget.blur();
							}
						}}
					/>
				</form>
				<div className="browser-bar-end">
					<button
						type="button"
						className={
							downloadsOpen
								? "browser-icon-btn browser-desktop-only active"
								: "browser-icon-btn browser-desktop-only"
						}
						aria-label={tr("Downloads")}
						title={tr("Downloads")}
						aria-expanded={downloadsOpen}
						onClick={() => setDownloadsOpen((prev) => !prev)}
					>
						<Icon name="install" size={16} />
					</button>
					<button
						type="button"
						className={
							commentMode
								? "browser-icon-btn browser-desktop-only active"
								: "browser-icon-btn browser-desktop-only"
						}
						aria-label={tr("Comment on page")}
						title={tr("Point and comment on an element")}
						aria-pressed={commentMode}
						disabled={busy || !status?.active}
						onClick={() => {
							const next = !commentMode;
							setCommentMode(next);
							setPickedEl(null);
							setHoveredEl(null);
							setCommentText("");
						}}
					>
						<Icon name="target" size={16} />
					</button>
					<button
						type="button"
						className="browser-icon-btn browser-desktop-only"
						aria-label={tr("Attach screenshot to chat")}
						title={tr("Attach screenshot to chat")}
						disabled={busy || !frameUrl}
						onClick={() => void attachScreenshot()}
					>
						<Icon name="camera" size={16} />
					</button>
					{safeExternal ? (
						<a
							className="browser-icon-btn browser-desktop-only"
							href={safeExternal}
							target="_blank"
							rel="noopener noreferrer"
							aria-label={tr("Open in new tab")}
							title={tr("Open in new tab")}
						>
							<Icon name="external-link" size={16} />
						</a>
					) : (
						<button
							type="button"
							className="browser-icon-btn browser-desktop-only"
							aria-label={tr("Open in new tab")}
							title={tr("Open in new tab")}
							disabled
						>
							<Icon name="external-link" size={16} />
						</button>
					)}
					<button
						type="button"
						className={status?.control ? "browser-ctrl-btn active" : "browser-ctrl-btn"}
						aria-pressed={Boolean(status?.control)}
						disabled={busy || !status?.active}
						onClick={() => void toggleControl()}
					>
						{status?.control ? tr("Release control") : tr("Take control")}
					</button>
					{status?.active && currentHost ? (
						<button
							type="button"
							className="browser-icon-btn browser-desktop-only"
							aria-label={tr("Clear site data for {host}", { host: currentHost })}
							title={tr("Clear site data for {host}", { host: currentHost })}
							disabled={busy}
							onClick={() => void forgetSiteCookies(currentHost)}
						>
							<Icon name="trash" size={14} />
						</button>
					) : null}
					{status?.active ? (
						<button
							type="button"
							className="browser-icon-btn browser-desktop-only"
							aria-label={tr("Close browser session")}
							title={tr("Close browser session")}
							disabled={busy}
							onClick={() => void runNav("close")}
						>
							<Icon name="stop" size={14} />
						</button>
					) : null}
					<button
						type="button"
						className="browser-icon-btn browser-expand-btn browser-desktop-only"
						aria-label={expanded ? tr("Restore split view") : tr("Expand browser")}
						title={expanded ? tr("Restore split view") : tr("Expand browser")}
						aria-pressed={expanded}
						onClick={() => setExpanded((prev) => !prev)}
					>
						<Icon name="monitor" size={16} />
					</button>
					<button
						type="button"
						className="browser-icon-btn"
						aria-label={tr("Hide browser pane")}
						title={tr("Hide browser pane")}
						onClick={onClose}
					>
						<Icon name="x" size={16} />
					</button>
				</div>

				{downloadsOpen ? (
					<section className="browser-popover" aria-label={tr("Downloads")}>
						<div className="browser-popover-head">
							<span>{tr("Downloads")}</span>
							<button
								type="button"
								className="browser-icon-btn"
								aria-label={tr("Close downloads")}
								onClick={() => setDownloadsOpen(false)}
							>
								<Icon name="x" size={14} />
							</button>
						</div>
						{downloads.length === 0 ? (
							<p className="browser-popover-empty">{tr("No recent downloads")}</p>
						) : (
							<ul className="browser-downloads-list">
								{downloads.map((item) => (
									<li key={item.guid} className="browser-download-row">
										<div className="browser-download-info">
											<span className="browser-download-name">{item.filename}</span>
											<span className="browser-download-meta">
												{item.state === "completed"
													? formatBytes(item.receivedBytes || item.totalBytes)
													: item.state === "canceled"
														? tr("Cancelled")
														: tr("Downloading…")}
											</span>
										</div>
										{item.state === "completed" && item.relativePath ? (
											<a
												className="browser-download-link"
												href={`/api/bots/${encodeURIComponent(slug)}/library/file?path=${encodeURIComponent(item.relativePath)}&download=1`}
												download={item.filename}
											>
												{tr("Save")}
											</a>
										) : null}
									</li>
								))}
							</ul>
						)}
					</section>
				) : null}
			</div>

			{pickedEl ? (
				<form className="browser-comment-box" onSubmit={(event) => void submitComment(event)}>
					<div className="browser-comment-target">
						<span className="browser-comment-badge">{pickedEl.role || pickedEl.tag}</span>
						<span className="browser-comment-label">{pickedEl.label}</span>
					</div>
					<input
						ref={commentInputRef}
						type="text"
						className="browser-comment-input"
						aria-label={tr("Leave a comment")}
						placeholder={tr("Leave a comment")}
						value={commentText}
						onChange={(event) => setCommentText(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === "Escape") {
								event.preventDefault();
								setPickedEl(null);
								setCommentText("");
							}
						}}
					/>
					<div className="browser-comment-actions">
						<button
							type="button"
							className="browser-handoff-cancel"
							onClick={() => {
								setPickedEl(null);
								setCommentText("");
							}}
						>
							{tr("Cancel")}
						</button>
						<button
							type="submit"
							className="browser-handoff-primary"
							disabled={busy || commentText.trim().length === 0}
						>
							{tr("Add Comment")}
						</button>
					</div>
				</form>
			) : null}

			{status?.handoff ? (
				<div className="browser-handoff" role="status">
					<div className="browser-handoff-copy">
						<span className="browser-handoff-label">
							{tr(HANDOFF_LABELS[status.handoff.reason] ?? "Your turn")}
						</span>
						<p className="browser-handoff-msg">{status.handoff.message}</p>
						<p className="quiet">
							{tr(
								"After you continue, {name} can read text left in open fields and use sign-in sessions saved for this bot.",
								{ name: botName },
							)}
						</p>
					</div>
					<div className="browser-handoff-actions">
						<button
							type="button"
							className="browser-handoff-primary"
							disabled={busy}
							onClick={() => void decideHandoff("continue")}
						>
							{tr("Done — continue")}
						</button>
						{currentHost ? (
							<button
								type="button"
								className="browser-handoff-cancel"
								disabled={busy}
								onClick={() => void forgetSiteCookies(currentHost)}
							>
								{tr("Clear site data for {host}", { host: currentHost })}
							</button>
						) : null}
						<button
							type="button"
							className="browser-handoff-cancel"
							disabled={busy}
							onClick={() => void decideHandoff("cancel")}
						>
							{tr("Cancel")}
						</button>
					</div>
				</div>
			) : null}

			{notice ? (
				<div className="browser-notice" role="status">
					<span>{notice}</span>
					<button type="button" className="browser-icon-btn" onClick={() => setNotice(null)}>
						<Icon name="x" size={14} />
					</button>
				</div>
			) : null}

			{error ? (
				<div className="browser-error" role="alert">
					<span>{error}</span>
					<button type="button" className="browser-icon-btn" onClick={() => setError(null)}>
						<Icon name="x" size={14} />
					</button>
				</div>
			) : null}

			<div
				ref={stageRef}
				role="application"
				className={
					commentMode
						? "browser-stage comment-mode"
						: interactive
							? "browser-stage interactive"
							: "browser-stage"
				}
				tabIndex={interactive ? 0 : -1}
				aria-label={
					commentMode
						? tr("Point and click an element to leave a comment")
						: interactive
							? tr("Interactive browser view — click or type to control")
							: tr("Live browser preview (view only)")
				}
				onClick={onStageClick}
				onContextMenu={onStageContextMenu}
				onPointerDown={onStagePointerDown}
				onPointerMove={onStagePointerMove}
				onPointerUp={onStagePointerUp}
				onPointerCancel={onStagePointerCancel}
				onPointerLeave={() => {
					if (commentMode && !pickedEl) setHoveredEl(null);
				}}
				onWheel={onStageWheel}
				onKeyDown={onStageKeyDown}
			>
				{status?.fillingLogin ? (
					<div className="browser-empty">
						<p>{tr("Signing in securely with Vault…")}</p>
						<span className="browser-empty-sub">
							{tr("Live view pauses while credentials are filled.")}
						</span>
					</div>
				) : !status?.active ? (
					<div className="browser-empty">
						<p>{tr("No active browser tab")}</p>
						<span className="browser-empty-sub">
							{tr("Type a website address above or ask {name} to open a page.", { name: botName })}
						</span>
					</div>
				) : frameUrl ? (
					<>
						<img
							ref={imgRef}
							className="browser-frame"
							src={frameUrl}
							alt={status.title || origin}
							draggable={false}
						/>
						<canvas ref={overlayRef} className="browser-overlay" />
					</>
				) : (
					<div className="browser-empty">
						<p>{tr("Connecting live view…")}</p>
					</div>
				)}
			</div>

			{kbOpen && interactive ? (
				<section className="browser-kb-bar" aria-label={tr("Keyboard")}>
					<form className="browser-kb-form" onSubmit={sendKbText}>
						<input
							ref={kbInputRef}
							type="text"
							className="browser-kb-input"
							aria-label={tr("Type text to send…")}
							placeholder={tr("Type text to send…")}
							autoComplete="off"
							autoCapitalize="off"
							autoCorrect="off"
							spellCheck={false}
							value={kbText}
							onFocus={() => setKbFocused(true)}
							onBlur={() => setKbFocused(false)}
							onChange={(event) => setKbText(event.target.value)}
						/>
						<button type="submit" className="browser-kb-key primary" disabled={!kbText}>
							{tr("Send text")}
						</button>
						<button
							type="button"
							className="browser-icon-btn"
							aria-label={tr("Close keyboard bar")}
							onClick={() => {
								setKbFocused(false);
								setKbOpen(false);
							}}
						>
							<Icon name="x" size={16} />
						</button>
					</form>
					<div className="browser-kb-keys">
						<button
							type="button"
							className="browser-kb-key"
							onClick={() => sendInput({ kind: "keydown", key: "Enter" })}
						>
							{tr("Enter")}
						</button>
						<button
							type="button"
							className="browser-kb-key"
							onClick={() => sendInput({ kind: "keydown", key: "Tab" })}
						>
							{tr("Tab")}
						</button>
						<button
							type="button"
							className="browser-kb-key"
							onClick={() => sendInput({ kind: "keydown", key: "Backspace" })}
						>
							{tr("Backspace")}
						</button>
					</div>
				</section>
			) : null}

			<div
				ref={moreWrapRef}
				className="browser-mobile-bar"
				role="toolbar"
				aria-label={tr("Browser navigation")}
			>
				<button
					type="button"
					className="browser-icon-btn"
					aria-label={tr("Back")}
					disabled={busy || !status?.active || status.canGoBack === false}
					onClick={() => void runNav("back")}
				>
					<Icon name="arrow-left" size={16} />
				</button>
				<button
					type="button"
					className="browser-icon-btn"
					aria-label={tr("Forward")}
					disabled={busy || !status?.active || status.canGoForward === false}
					onClick={() => void runNav("forward")}
				>
					<Icon name="arrow-right" size={16} />
				</button>
				<button
					type="button"
					className="browser-icon-btn"
					aria-label={tr("Reload")}
					disabled={busy || !status?.active}
					onClick={() => void runNav("reload")}
				>
					<Icon name="refresh" size={16} />
				</button>
				<button
					type="button"
					className={kbOpen && interactive ? "browser-icon-btn active" : "browser-icon-btn"}
					aria-label={tr("Keyboard")}
					aria-pressed={kbOpen && interactive}
					disabled={busy || !interactive}
					onClick={() => {
						setMoreOpen(false);
						const next = !kbOpen;
						setKbOpen(next);
						if (!next) setKbFocused(false);
					}}
				>
					<Icon name="keyboard" size={16} />
				</button>
				<button
					type="button"
					className="browser-icon-btn"
					aria-label={tr("Attach screenshot to chat")}
					disabled={busy || !frameUrl}
					onClick={() => {
						setMoreOpen(false);
						void attachScreenshot();
					}}
				>
					<Icon name="camera" size={16} />
				</button>
				<button
					ref={moreBtnRef}
					type="button"
					className={moreOpen ? "browser-icon-btn active" : "browser-icon-btn"}
					aria-label={tr("More browser actions")}
					aria-expanded={moreOpen}
					onClick={() => setMoreOpen((prev) => !prev)}
				>
					<Icon name="more" size={16} />
				</button>
				{moreOpen ? (
					<div className="browser-more-popover" role="menu" aria-label={tr("More browser actions")}>
						<button
							type="button"
							role="menuitem"
							className="menu-item"
							onClick={() => {
								setMoreOpen(false);
								setDownloadsOpen((prev) => !prev);
							}}
						>
							<Icon name="install" size={14} />
							<span>{tr("Downloads")}</span>
						</button>
						<button
							type="button"
							role="menuitem"
							className="menu-item"
							disabled={busy || !status?.active}
							onClick={() => {
								setMoreOpen(false);
								const next = !commentMode;
								setCommentMode(next);
								setPickedEl(null);
								setHoveredEl(null);
								setCommentText("");
							}}
						>
							<Icon name="target" size={14} />
							<span>{tr("Comment on page")}</span>
						</button>
						{safeExternal ? (
							<a
								role="menuitem"
								className="menu-item"
								href={safeExternal}
								target="_blank"
								rel="noopener noreferrer"
								onClick={() => setMoreOpen(false)}
							>
								<Icon name="external-link" size={14} />
								<span>{tr("Open in new tab")}</span>
							</a>
						) : null}
						{currentHost ? (
							<button
								type="button"
								role="menuitem"
								className="menu-item"
								disabled={busy}
								onClick={() => {
									setMoreOpen(false);
									void forgetSiteCookies(currentHost);
								}}
							>
								<Icon name="trash" size={14} />
								<span>{tr("Clear site data for {host}", { host: currentHost })}</span>
							</button>
						) : null}
						{status?.active ? (
							<button
								type="button"
								role="menuitem"
								className="menu-item danger-item"
								disabled={busy}
								onClick={() => {
									setMoreOpen(false);
									void runNav("close");
								}}
							>
								<Icon name="stop" size={14} />
								<span>{tr("Close browser session")}</span>
							</button>
						) : null}
					</div>
				) : null}
			</div>

			<div className="browser-foot">
				<span>
					{commentMode
						? tr("Comment mode — click any element to add a note to chat.")
						: interactive
							? tr("You have control — click and type directly in the page.")
							: status?.active
								? `${tr("View only")} · ${trPlural(status.tabCount, "{n} tab", "{n} tabs")}`
								: tr("Idle")}
				</span>
				{status?.active ? (
					<span className="browser-foot-vp">
						{vpWidth}×{vpHeight}
					</span>
				) : null}
			</div>
		</aside>
	);
}
