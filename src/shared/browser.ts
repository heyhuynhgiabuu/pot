// Shared browser live-status, frame, handoff, and input types (docs/browser-design.md Slice 3).
// Imported by both the server (`src/core/*`, `src/web/*`) and the web UI (`web/src/*`); zero runtime imports.

/** Reason a bot paused for human assistance in the Live Browser Side Pane. */
export type BrowserHandoffReason = "captcha" | "2fa" | "login" | "payment" | "other";

/** Durable pending handoff state persisted in `BrowserHandoffDoc`. */
export type BrowserHandoffRecord = {
	botKey: string;
	conversationId: string;
	reason: BrowserHandoffReason;
	message: string;
	url: string;
	at: number;
};

/** One file downloaded inside a bot's browser session (saved under `<workspace>/downloads/`). */
export type BrowserDownloadItem = {
	readonly guid: string;
	readonly filename: string;
	readonly relativePath?: string;
	readonly state: "inProgress" | "completed" | "canceled";
	readonly receivedBytes: number;
	readonly totalBytes: number;
	readonly at: number;
};

/** Element metadata returned when the owner points/clicks an element in Comment mode. */
export type BrowserInspectResult = {
	readonly tag: string;
	readonly role?: string;
	readonly label: string;
	readonly text: string;
	readonly rect: {
		readonly x: number;
		readonly y: number;
		readonly width: number;
		readonly height: number;
	};
};

/** Live browser session status exposed by the CDP engine. */
export type BrowserLiveStatus = {
	readonly active: boolean;
	readonly url?: string;
	readonly title?: string;
	readonly host?: string;
	readonly tabId?: string;
	readonly tabCount: number;
	readonly width: number;
	readonly height: number;
	readonly control: boolean;
	readonly fillingLogin: boolean;
	readonly frameSeq: number;
	readonly canGoBack?: boolean;
	readonly canGoForward?: boolean;
	readonly downloads?: readonly BrowserDownloadItem[];
};

/** Public live browser status returned by `GET /api/bots/:slug/browser` and SSE `state` events. */
export type BrowserStatusView = BrowserLiveStatus & {
	handoff: BrowserHandoffRecord | null;
};

/** Metadata emitted over SSE whenever a new JPEG screencast frame is buffered in memory. */
export type BrowserFrameEvent = {
	readonly seq: number;
	readonly width: number;
	readonly height: number;
};

/** One human mouse/keyboard event relayed from the Live Browser Side Pane to CDP. */
export type BrowserHumanInput =
	| {
			readonly kind: "click";
			readonly x: number;
			readonly y: number;
			readonly button?: "left" | "right";
	  }
	| { readonly kind: "move"; readonly x: number; readonly y: number }
	| {
			readonly kind: "wheel";
			readonly x: number;
			readonly y: number;
			readonly deltaX: number;
			readonly deltaY: number;
	  }
	| { readonly kind: "keydown"; readonly key: string }
	| { readonly kind: "text"; readonly text: string };
