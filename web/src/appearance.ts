// Browser-local appearance choices for Settings Wave 1 (docs/settings-design.md).

/** Theme choices, in the order shown in Settings. */
export const THEMES = { system: "Follow System", light: "Light", dark: "Dark" } as const;
/** A fixed accent uses the corresponding existing avatar palette color. */
export const ACCENTS = {
	bot: "Bot color",
	"2": "Red",
	"3": "Orange",
	"5": "Green",
	"6": "Teal",
	"7": "Blue",
	"8": "Purple",
	"9": "Pink",
} as const;

/** Closed union of composer context ring visibility modes (Pot UI v5 Slice 3). */
export type ContextRingMode = "off" | "auto" | "on";

type Preferences = {
	theme: keyof typeof THEMES;
	accent: keyof typeof ACCENTS;
	spelling: boolean;
	reduceMotion: boolean;
	contextRing: ContextRingMode;
};
const defaults: Preferences = {
	theme: "system",
	accent: "bot",
	spelling: true,
	reduceMotion: false,
	contextRing: "auto",
};
const key = "pibot.appearance";
const eventName = "pibot-appearance";
let current: Preferences | undefined;

/** Get the saved choices; blocked or invalid storage leaves the defaults in place. */
export function readAppearance(): Preferences {
	if (current) return current;
	try {
		const raw: {
			theme?: unknown;
			accent?: unknown;
			spelling?: unknown;
			reduceMotion?: unknown;
			contextRing?: unknown;
		} | null = JSON.parse(localStorage.getItem(key) ?? "{}");
		if (raw && typeof raw === "object") {
			current = {
				theme:
					typeof raw.theme === "string" && Object.hasOwn(THEMES, raw.theme)
						? (raw.theme as Preferences["theme"])
						: defaults.theme,
				accent:
					typeof raw.accent === "string" && Object.hasOwn(ACCENTS, raw.accent)
						? (raw.accent as Preferences["accent"])
						: defaults.accent,
				spelling: typeof raw.spelling === "boolean" ? raw.spelling : defaults.spelling,
				reduceMotion:
					typeof raw.reduceMotion === "boolean" ? raw.reduceMotion : defaults.reduceMotion,
				contextRing:
					raw.contextRing === "off" || raw.contextRing === "on" || raw.contextRing === "auto"
						? raw.contextRing
						: defaults.contextRing,
			};
			return current;
		}
	} catch {
		// The choice can still be changed for this page view.
	}
	current = defaults;
	return current;
}

/** Persist a choice and notify mounted controls and the composer without reloading. */
export function setAppearance(change: Partial<Preferences>): void {
	current = { ...readAppearance(), ...change };
	try {
		localStorage.setItem(key, JSON.stringify(current));
	} catch {
		// Keep the in-page choice.
	}
	window.dispatchEvent(new CustomEvent(eventName, { detail: current }));
}

/** Subscribe to changes on this page or in another tab, if storage is available. */
export function subscribeAppearance(listener: () => void): () => void {
	const storage = (event: StorageEvent) => {
		if (event.key !== key && event.key !== null) return;
		current = undefined;
		listener();
	};
	const change = (event: Event) => {
		current = (event as CustomEvent<Preferences>).detail;
		listener();
	};
	window.addEventListener("storage", storage);
	window.addEventListener(eventName, change);
	return () => {
		window.removeEventListener("storage", storage);
		window.removeEventListener(eventName, change);
	};
}

/** The default snapshot for a render without a browser. */
export function defaultAppearance(): Preferences {
	return defaults;
}
