// Icons (docs/design.md §9): a small local set of inline SVG, 16px (14px beside 12–13px text), stroke currentColor,
// stroke-width 1.75, aria-hidden — every icon has a text label nearby (visible or screen-reader only).
// Also the avatar (§11): a role glyph (glyphs.tsx), else the initial; the colour is a CSS class (`av-0…7`), never an
// inline style — or, for a bot with a stored avatar, its blob (a fill attribute of the SVG; the span carries the
// eye colour as the one custom property, `--blob-dot`, for app.css's third waiting dot).
import { type CSSProperties, createContext, useContext } from "react";
import type { ConnectorPresetIcon } from "../../src/shared/connector-presets.ts";
import { APP_LOGOS, type PopularProviderLogoId, PROVIDER_LOGOS } from "./app-logos.ts";
import {
	type AvatarSize,
	type AvatarState,
	avatarGlyph,
	avatarImageUrl,
	avatarIndex,
	avatarInitial,
	BLOB_EYES,
	type StoredAvatar,
} from "./avatar.ts";
import { Blob, Glyph, PiWalker } from "./glyphs.tsx";
import { tr } from "./i18n.ts";

export type IconName =
	| "file"
	| "pencil"
	| "terminal"
	| "globe"
	| "credit-card"
	| "bot"
	| "note"
	| "dot"
	| "spinner"
	| "alert"
	| "plus"
	| "x"
	| "send"
	| "stop"
	| "copy"
	| "check"
	| "chevron-right"
	| "chevron-down"
	| "menu"
	| "info"
	| "user"
	| "arrow-left"
	| "arrow-right"
	| "external-link"
	| "logout"
	| "install"
	| "refresh"
	| "trash"
	| "clock"
	| "more"
	| "search"
	| "smile-plus"
	| "reply"
	| "apps-plus"
	| "usage"
	| "settings"
	| "sidebar"
	| "users"
	| "monitor"
	| "image"
	| "pin"
	| "share"
	| "bell"
	| "shield"
	| "lock"
	| "sparkle"
	| "target"
	| "camera"
	| "mic"
	| "mic-off"
	| "live-voice";

const PATHS: Record<IconName, string> = {
	file: "M4 1.5h5l3 3v10H4z M9 1.5v3h3",
	pencil: "M3 13l1-3 7-7 2 2-7 7z",
	terminal: "M2 3.5h12v9H2z M4.5 6.5l2 1.5-2 1.5 M8 10.5h3",
	globe:
		"M8 1.5a6.5 6.5 0 100 13 6.5 6.5 0 000-13z M1.5 8h13 M8 1.5c2 2 2 11 0 13 M8 1.5c-2 2-2 11 0 13",
	"credit-card":
		"M3 3.5h10a1.5 1.5 0 011.5 1.5v6a1.5 1.5 0 01-1.5 1.5H3A1.5 1.5 0 011.5 11V5A1.5 1.5 0 013 3.5z M1.5 6.5h13 M4 10h3",
	bot: "M3 5.5h10v7H3z M8 5.5V3 M6 9h.01 M10 9h.01",
	note: "M3.5 2h9v12h-9z M5.5 5h5 M5.5 8h5 M5.5 11h3",
	dot: "M8 6.5a1.5 1.5 0 100 3 1.5 1.5 0 000-3z",
	spinner: "M8 2a6 6 0 106 6",
	alert: "M8 2l6.5 11.5h-13z M8 6.5v3 M8 11.5h.01",
	plus: "M8 3v10 M3 8h10",
	x: "M4 4l8 8 M12 4l-8 8",
	send: "M8 13V3 M3.5 7.5L8 3l4.5 4.5",
	stop: "M4.5 4.5h7v7h-7z",
	copy: "M5.5 5.5h8v8h-8z M10.5 5.5v-3h-8v8h3",
	check: "M3 8.5l3.5 3.5L13 4.5",
	"chevron-right": "M6 3.5L10.5 8 6 12.5",
	"chevron-down": "M3.5 6L8 10.5 12.5 6",
	menu: "M2.5 4.5h11 M2.5 8h11 M2.5 11.5h11",
	info: "M8 2a6 6 0 100 12A6 6 0 008 2z M8 7.5v3.5 M8 5h.01",
	user: "M8 7.5a2.75 2.75 0 100-5.5 2.75 2.75 0 000 5.5z M2.5 14c0-2.8 2.4-4.5 5.5-4.5s5.5 1.7 5.5 4.5",
	"arrow-left": "M13 8H3 M7.5 3.5L3 8l4.5 4.5",
	"arrow-right": "M3 8h10 M8.5 3.5L13 8l-4.5 4.5",
	"external-link":
		"M9.5 2.5h4v4 M13.5 2.5L7.5 8.5 M11.5 9v3.5a1 1 0 01-1 1h-7a1 1 0 01-1-1v-7a1 1 0 011-1H7",
	logout: "M6.5 2.5h-4v11h4 M10 5l3 3-3 3 M13 8H6.5",
	install: "M8 2v8 M5 7l3 3 3-3 M2.5 10v3.5h11V10",
	refresh: "M13 8a5 5 0 11-1.6-3.7 M13 2.5v3h-3",
	clock: "M8 2.5a5.5 5.5 0 100 11 5.5 5.5 0 000-11z M8 5v3.2l2.2 1.3",
	more: "M3.5 7a1 1 0 100 2 1 1 0 000-2z M8 7a1 1 0 100 2 1 1 0 000-2z M12.5 7a1 1 0 100 2 1 1 0 000-2z",
	"smile-plus":
		"M7 2.5a5.5 5.5 0 100 11 5.5 5.5 0 000-11z M4.8 9.2c.5.9 1.3 1.4 2.2 1.4s1.7-.5 2.2-1.4 M5.3 6.2h.01 M8.7 6.2h.01 M13 2v4 M11 4h4",
	reply: "M6 3.5L2.5 7 6 10.5 M2.5 7h7a4 4 0 014 4v1.5",
	search: "M7 2.5a4.5 4.5 0 100 9 4.5 4.5 0 000-9z M10.4 10.4L14 14",
	"apps-plus": "M2.5 2.5h4v4h-4z M9.5 2.5h4v4h-4z M2.5 9.5h4v4h-4z M11.5 9.5v4 M9.5 11.5h4",
	usage: "M2.5 13.5h11 M4.5 13.5V8.5 M8 13.5V3 M11.5 13.5V6",
	settings: "M2.5 4.5h6 M11.5 4.5h2 M9 3v3 M2.5 11.5h2 M7.5 11.5h6 M6 10v3",
	sidebar: "M2.5 3.5h11v9h-11z M6 3.5v9",
	users:
		"M6 7.5a2.25 2.25 0 100-4.5 2.25 2.25 0 000 4.5z M1.5 13c0-2.3 2-3.75 4.5-3.75S10.5 10.7 10.5 13 M10.5 3.2a2.25 2.25 0 010 4.3 M11.5 9.4c1.6.3 3 1.5 3 3.6",
	monitor: "M2.5 3h11v7.5h-11z M6 13.5h4 M8 10.5v3",
	image: "M2.5 3h11v10h-11z M2.5 11l3.5-3.5 3 3 2-2 3 3 M10.5 6h.01",
	trash: "M3 4.5h10 M6 4.5v-2h4v2 M4.5 4.5l.5 9h6l.5-9",
	pin: "M5.8 2.5h4.4l-1 3.2 2.3 2.6H4.5l2.3-2.6z M8 8.3v5.2",
	// The chat header's Share (docs/share-plan.md slice S6): an arrow up out of a tray, as Grok draws it.
	share: "M8 10.5V2 M4.5 5.5L8 2l3.5 3.5 M2.5 9.5v3.5h11V9.5",
	// The rail's "Needs you" entry: a bell with its clapper (docs/design.md §3, "Needs you").
	bell: "M4 11.5V7a4 4 0 018 0v4.5l1 1.5H3z M6.5 14a1.5 1.5 0 003 0",
	shield: "M8 2l5 2v3.5c0 3.1-2.1 5.6-5 6.5-2.9-.9-5-3.4-5-6.5V4z",
	lock: "M5.5 7V5a2.5 2.5 0 015 0v2 M3.5 7h9a1 1 0 011 1v4.5a1 1 0 01-1 1h-9a1 1 0 01-1-1V8a1 1 0 011-1z",
	sparkle: "M8 2l1.6 4.4L14 8l-4.4 1.6L8 14l-1.6-4.4L2 8l4.4-1.6z",
	target: "M8 2a6 6 0 100 12A6 6 0 008 2z M8 5.5a2.5 2.5 0 100 5 2.5 2.5 0 000-5z",
	camera:
		"M2 5.5a1 1 0 011-1h2l1-1.5h4l1 1.5h2a1 1 0 011 1v6.5a1 1 0 01-1 1H3a1 1 0 01-1-1z M8 6.5a2.25 2.25 0 100 4.5 2.25 2.25 0 000-4.5z",
	mic: "M8 2.25a2.25 2.25 0 00-2.25 2.25v3a2.25 2.25 0 004.5 0v-3A2.25 2.25 0 008 2.25z M3.75 7.5a4.25 4.25 0 008.5 0 M8 11.75V14 M5.75 14h4.5",
	"mic-off":
		"M2.5 2.5l11 11 M6.25 4.5v3a1.75 1.75 0 003.1 1.1 M10.25 6.8V4.5a2.25 2.25 0 00-3.7-1.7 M3.75 7.5a4.25 4.25 0 006.9 3.3 M8 11.75V14 M5.75 14h4.5",
	"live-voice": "M3 6.5v3 M6.25 4v8 M9.75 2.5v11 M13 5.5v5",
};

export function Icon({ name, size = 16 }: { name: IconName; size?: 12 | 14 | 16 | 20 }) {
	return (
		<svg
			className={name === "spinner" ? "icon spin" : "icon"}
			viewBox="0 0 16 16"
			width={size}
			height={size}
			fill={name === "stop" ? "currentColor" : "none"}
			stroke="currentColor"
			strokeWidth="1.75"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<path d={PATHS[name]} />
		</svg>
	);
}

/** Semantic icon names for chat tool-step rows (Standard Icon 16px, MIT, inlined below). */
export type StepIconName =
	| "file"
	| "pencil"
	| "terminal"
	| "globe"
	| "search"
	| "bot"
	| "note"
	| "clock"
	| "share"
	| "alert"
	| "dot";

type StepGlyph = {
	stroke: readonly string[];
	rects?: readonly { x: number; y: number; width: number; height: number; rx: number }[];
	fill?: readonly string[];
};

/*
 * Standard Icon 16px (https://github.com/Standard-Icon/standardicon), MIT License:
 *
 * Copyright (c) 2026 Morgan Knutson
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
const STEP_ICONS: Record<StepIconName, StepGlyph> = {
	file: {
		stroke: [
			"M4.543 2.499H9.481L12.444 5.499V12.501C12.444 12.766 12.34 13.021 12.155 13.208C11.969 13.396 11.718 13.501 11.456 13.501H4.543C4.281 13.501 4.03 13.396 3.845 13.208C3.66 13.021 3.556 12.766 3.556 12.501V3.499C3.556 3.234 3.66 2.979 3.845 2.792C4.03 2.604 4.281 2.499 4.543 2.499Z",
			"M9.09 2.651V4.908C9.09 5.46 9.538 5.908 10.09 5.908H12.306",
			"M5.984 8H10.015M5.984 10.463H10.015",
		],
	},
	pencil: {
		stroke: [
			"M2.5 13.5L5.928 12.942L12.906 5.965C13.286 5.584 13.5 5.068 13.5 4.53C13.5 3.991 13.286 3.475 12.906 3.094C12.525 2.714 12.009 2.5 11.47 2.5C10.932 2.5 10.416 2.714 10.035 3.094L3.058 10.072L2.5 13.5Z",
			"M9.572 4.071L11.929 6.428",
		],
	},
	terminal: {
		rects: [{ x: 2.5, y: 3.5, width: 11, height: 9, rx: 1 }],
		stroke: ["M5.2 6L6.5 8L5.2 10", "M8.144 10.036H10.644"],
	},
	globe: {
		stroke: [
			"M14.17 8C14.17 8.81 14.01 9.613 13.7 10.361C13.39 11.11 12.936 11.79 12.363 12.363C11.79 12.936 11.11 13.39 10.361 13.7C9.613 14.01 8.81 14.17 8 14.17C7.19 14.17 6.387 14.01 5.639 13.7C4.89 13.39 4.21 12.936 3.637 12.363C3.064 11.79 2.61 11.11 2.3 10.361C1.99 9.613 1.83 8.81 1.83 8C1.83 7.19 1.99 6.387 2.3 5.639C2.61 4.89 3.064 4.21 3.637 3.637C4.21 3.064 4.89 2.61 5.639 2.3C6.387 1.99 7.19 1.83 8 1.83C8.81 1.83 9.613 1.99 10.361 2.3C11.11 2.61 11.79 3.064 12.363 3.637C12.936 4.21 13.39 4.89 13.7 5.639C14.01 6.387 14.17 7.19 14.17 8Z",
			"M1.83 8H14.17",
			"M8 1.83C9.763 3.593 10.644 5.796 10.644 8C10.644 10.204 9.763 12.407 8 14.17C6.237 12.407 5.355 10.204 5.355 8C5.355 5.796 6.237 3.593 8 1.83Z",
		],
	},
	search: {
		stroke: [
			"M13.5 13.5L10.655 10.655M2.5 7.241C2.5 4.623 4.623 2.5 7.241 2.5C9.86 2.5 11.983 4.623 11.983 7.241C11.983 9.86 9.86 11.983 7.241 11.983C4.623 11.983 2.5 9.86 2.5 7.241Z",
		],
	},
	bot: {
		rects: [{ x: 1.312, y: 4.685, width: 13.3753, height: 6.62771, rx: 3.31386 }],
		stroke: ["M11.513 7.582L11.513 8.418", "M4.794 7.582L4.794 8.418"],
	},
	note: {
		stroke: [
			"M3.5 2.5H12.5C12.765 2.5 13.02 2.605 13.207 2.793C13.395 2.98 13.5 3.235 13.5 3.5V9.5L9.5 13.5H3.5C3.235 13.5 2.98 13.395 2.793 13.207C2.605 13.02 2.5 12.765 2.5 12.5V3.5C2.5 3.235 2.605 2.98 2.793 2.793C2.98 2.605 3.235 2.5 3.5 2.5Z",
			"M13.5 9.5H10.5C10.235 9.5 9.98 9.605 9.793 9.793C9.605 9.98 9.5 10.235 9.5 10.5V13.5",
		],
	},
	clock: {
		stroke: [
			"M14.17 8C14.17 8.81 14.01 9.613 13.7 10.361C13.39 11.11 12.94 11.79 12.36 12.363C11.79 12.936 11.11 13.39 10.36 13.7C9.61 14.01 8.81 14.17 8 14.17C7.19 14.17 6.39 14.01 5.64 13.7C4.89 13.39 4.21 12.936 3.64 12.363C3.06 11.79 2.61 11.11 2.3 10.361C1.99 9.613 1.83 8.81 1.83 8C1.83 7.19 1.99 6.387 2.3 5.639C2.61 4.89 3.06 4.21 3.64 3.637C4.21 3.064 4.89 2.61 5.64 2.3C6.39 1.99 7.19 1.83 8 1.83C8.81 1.83 9.61 1.99 10.36 2.3C11.11 2.61 11.79 3.064 12.36 3.637C12.94 4.21 13.39 4.89 13.7 5.639C14.01 6.387 14.17 7.19 14.17 8Z",
			"M8 4.474V8L10.42 9.432",
		],
	},
	share: {
		stroke: [
			"M11.5 8.096C12.328 8.096 13 8.768 13 9.596V11.98C13 12.378 12.842 12.759 12.561 13.041C12.279 13.322 11.898 13.48 11.5 13.48H4.5C4.102 13.48 3.721 13.322 3.439 13.041C3.158 12.759 3 12.378 3 11.98V9.596C3 8.768 3.672 8.096 4.5 8.096",
			"M8 9.906V2.52M10.783 5.302L8 2.52L5.217 5.302",
		],
	},
	alert: {
		stroke: [
			"M6.637 3.904L2.62 10.902C2.111 11.789 2.849 12.833 3.985 12.833H12.015C13.151 12.833 13.889 11.789 13.38 10.903L9.367 3.905C8.804 2.924 7.201 2.923 6.637 3.904Z",
			"M8 6.667L8 8.751",
		],
		fill: [
			"M8.562 10.36C8.562 10.67 8.31 10.922 8 10.922C7.689 10.922 7.438 10.67 7.438 10.36C7.438 10.049 7.689 9.798 8 9.798C8.31 9.798 8.562 10.049 8.562 10.36Z",
		],
	},
	dot: {
		stroke: ["M8 6.5a1.5 1.5 0 100 3 1.5 1.5 0 000-3z"],
	},
};

function isAppLogoKey(key: string): key is ConnectorPresetIcon {
	return Object.hasOwn(APP_LOGOS, key);
}

/** Inline 16px-grid glyph for a chat tool-step row; uses a catalog app logo when `appServer` matches `APP_LOGOS`. */
export function StepIcon({
	name,
	appServer,
	size = 14,
}: {
	name: StepIconName;
	appServer?: string;
	size?: 14 | 16;
}) {
	if (appServer?.startsWith("app-") && name !== "alert") {
		const key = appServer.slice("app-".length);
		const logo = isAppLogoKey(key) ? APP_LOGOS[key] : undefined;
		if (logo) {
			const logoSize = size - 1;
			return (
				<svg
					className="step-app-logo"
					viewBox="0 0 24 24"
					width={logoSize}
					height={logoSize}
					fill={"parts" in logo ? "none" : logo.fill}
					aria-hidden="true"
				>
					{"parts" in logo ? (
						logo.parts.map((part) => <path key={part.path} d={part.path} fill={part.fill} />)
					) : (
						<path d={logo.path} />
					)}
				</svg>
			);
		}
	}
	const glyph = STEP_ICONS[name];
	return (
		<svg
			className="icon step-glyph"
			viewBox="0 0 16 16"
			width={size}
			height={size}
			fill="none"
			stroke="currentColor"
			strokeWidth="1.182"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			{glyph.rects?.map((rect) => (
				<rect
					key={`${rect.x}-${rect.y}-${rect.width}`}
					x={rect.x}
					y={rect.y}
					width={rect.width}
					height={rect.height}
					rx={rect.rx}
				/>
			))}
			{glyph.stroke.map((d) => (
				<path key={d} d={d} />
			))}
			{glyph.fill?.map((d) => (
				<path key={d} d={d} fill="currentColor" stroke="none" />
			))}
		</svg>
	);
}

function isPopularLogoId(id: string): id is PopularProviderLogoId {
	return Object.hasOwn(PROVIDER_LOGOS, id);
}

/** Monochrome inline brand mark for a model provider, falling back to the local globe icon for others. */
export function ProviderMark({ id, size = 16 }: { id: string; size?: 16 | 20 }) {
	const logo = isPopularLogoId(id) ? PROVIDER_LOGOS[id] : undefined;
	if (!logo) return <Icon name="globe" size={size} />;
	return (
		<svg
			className="provider-logo"
			viewBox="0 0 24 24"
			width={size}
			height={size}
			fill={logo.fill}
			aria-hidden="true"
		>
			<path d={logo.path} />
		</svg>
	);
}

/** The stored avatars of the bots that have one, by slug (App fills it from the bot list): every `Avatar` of that bot — rail, rows, pill, chips, rooms — looks it up here. */
export const AvatarsContext = createContext<ReadonlyMap<string, StoredAvatar>>(new Map());

/** The slug of the bot that holds the primary role (App fills it from the bot list): its `Avatar` renders Playful π Walker. */
export const PrimaryContext = createContext<string | undefined>(undefined);

/** The version of the uploaded picture of the bots that have one, by slug (App fills it from the bot list): an `Avatar` of that bot shows the picture in place of the blob, glyph or initial. */
export const AvatarImagesContext = createContext<ReadonlyMap<string, string>>(new Map());

/**
 * The bot's uploaded picture when it has one (found by slug in `AvatarImagesContext`; a circle, `object-fit: cover`), else
 * Playful π Walker when `slug === primary`, else its stored avatar (a blob in its colour, chosen in New bot) when it has
 * one — given as `avatar`, else found by slug in `AvatarsContext` — otherwise glyph (else initial) on a fixed colour chosen
 * by the slug. `role`: the bot's role text, read for a role keyword.
 * `status`: the dot at the bottom-right (sidebar rows only). The main bot (`PrimaryContext`) adds screen-reader text
 * "Main bot" unless `badge={false}`.
 * `state`: the bot's state in the chat (avatar.ts `avatarState`) — a `data-state` attribute the app.css animations
 * key on. Chat.tsx maps the run's facts to every state; the Sidebar passes only "thinking" for a busy bot (the same
 * fact that shows the green status dot).
 */
export function Avatar(props: {
	slug: string;
	name: string;
	role?: string;
	size?: AvatarSize;
	status?: "working" | "failed";
	badge?: boolean;
	avatar?: StoredAvatar;
	state?: AvatarState;
}) {
	const { slug, name, role = "", size = 32, status, badge = true, state } = props;
	const stored = useContext(AvatarsContext).get(slug);
	const version = useContext(AvatarImagesContext).get(slug);
	const primary = useContext(PrimaryContext);
	const isPrimary = primary !== undefined && slug === primary;
	const blob = props.avatar ?? stored;
	const glyph = blob || isPrimary ? undefined : avatarGlyph(slug, name, role);
	// The `av-N` colour stays behind the picture (it shows while the picture loads, and through a transparent one).
	// `working` marks a busy bot's avatar; only a blob's body breathes for it (app.css), the others keep their ping dot.
	const working = status === "working" ? " working" : "";
	const disc =
		version !== undefined ? (
			<span
				className={`avatar s${size} av-${avatarIndex(slug)} image-avatar${working}`}
				data-primary={isPrimary ? "true" : undefined}
				aria-hidden="true"
			>
				<img src={avatarImageUrl(slug, version)} alt="" draggable={false} />
				{status ? <span className={`status-dot ${status}`} /> : null}
			</span>
		) : isPrimary ? (
			<span
				className={`avatar s${size} blob-avatar${working}`}
				data-shape="pi-walker"
				data-primary="true"
				data-state={state}
				aria-hidden="true"
			>
				<PiWalker avatar={blob} size={size} />
				{status ? <span className={`status-dot ${status}`} /> : null}
			</span>
		) : blob ? (
			<span
				className={`avatar s${size} blob-avatar${working}`}
				data-shape={blob.shape}
				data-state={state}
				// The body colour as a custom property: the waiting state turns the eyes and the span's ::before into
				// three dots that wear it (app.css), so they stay the bot's own colour while the body hides.
				style={{ "--blob-dot": BLOB_EYES } as CSSProperties}
				aria-hidden="true"
			>
				<Blob avatar={blob} size={size} />
				{status ? <span className={`status-dot ${status}`} /> : null}
			</span>
		) : (
			<span
				className={`avatar s${size} av-${avatarIndex(slug)}${working}`}
				data-state={state}
				aria-hidden="true"
			>
				{glyph ? (
					<Glyph id={glyph} size={size <= 24 ? 14 : size === 64 ? 20 : 16} />
				) : (
					avatarInitial(name, slug)
				)}
				{status ? <span className={`status-dot ${status}`} /> : null}
			</span>
		);
	if (!badge || !isPrimary) return disc;
	return (
		<>
			{disc}
			<span className="sr-only" role="img" aria-label={tr("Main bot")} />
		</>
	);
}
