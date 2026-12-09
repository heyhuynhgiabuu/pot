// The time zone picker's logic (docs/settings-design.md, Grok Bot S35): the IANA zone list, the search filter, the time
// in one zone and the keyboard rules of the combobox + listbox. Pure: no React, no DOM, no clock of its own.

/** Every IANA zone this browser knows, A–Z (`Intl.supportedValuesOf`; about 420 names in current ICU). */
export function zoneList(): string[] {
	try {
		return [...new Set(Intl.supportedValuesOf("timeZone"))].sort();
	} catch {
		return [];
	}
}

/**
 * The list the picker offers: `zoneList()` plus any of `extra` that Intl spells differently there — it lists
 * `Asia/Saigon` while the server stores `Asia/Ho_Chi_Minh`, and the chosen zone must have a row with the ✓ on it.
 */
export function zoneChoices(...extra: string[]): string[] {
	const zones = zoneList();
	const missing = extra.filter((zone) => zone !== "" && !zones.includes(zone));
	return missing.length === 0 ? zones : [...zones, ...new Set(missing)].sort();
}

/** One formatter per zone, kept: the list asks for every zone's time again every minute. */
const formatters = new Map<string, Intl.DateTimeFormat>();

/** The time in `zone` now, as the owner reads a clock ("8:50 AM"); "" for a name Intl refuses. */
export function zoneTime(zone: string, now: number): string {
	let format = formatters.get(zone);
	if (!format) {
		try {
			format = new Intl.DateTimeFormat("en-US", {
				timeZone: zone,
				hour: "numeric",
				minute: "2-digit",
				hour12: true,
			});
		} catch {
			return "";
		}
		formatters.set(zone, format);
	}
	try {
		return format.format(now);
	} catch {
		return "";
	}
}

/** The words of a zone for searching: lower case, `_` and `/` read as spaces, runs of spaces as one. */
function searchText(text: string): string {
	return text.toLowerCase().replaceAll(/[_/]/g, " ").replaceAll(/\s+/gu, " ").trim();
}

/**
 * The zones whose name contains `query`, in the list's order. Case does not matter and `_` reads as a space, so
 * "ho chi" finds `Asia/Ho_Chi_Minh`; an empty query keeps every zone.
 */
export function filterZones(zones: readonly string[], query: string): string[] {
	const needle = searchText(query);
	if (needle === "") return [...zones];
	return zones.filter((zone) => searchText(zone).includes(needle));
}

/** The picker button's words: "Auto-detect (Asia/Saigon)" while nobody chose a zone, else the zone itself. */
export function zoneLabel(zone: string, autoDetected: boolean): string {
	return autoDetected ? `Auto-detect (${zone})` : zone;
}

/** What a key press does in the open picker. */
export type PickerAction =
	| { kind: "move"; active: number }
	| { kind: "choose" }
	| { kind: "close" };

/**
 * The action of `key` in the picker's list of `count` rows with row `active` active (row 0 is "Auto-detect"):
 * ↑/↓ move one row and stop at the ends, Home/End jump, Enter chooses, Esc closes the popover. Undefined: not ours.
 */
export function pickerKey(key: string, active: number, count: number): PickerAction | undefined {
	if (count <= 0) return key === "Escape" ? { kind: "close" } : undefined;
	const last = count - 1;
	const here = Math.min(Math.max(active, 0), last);
	switch (key) {
		case "ArrowDown":
			return { kind: "move", active: Math.min(here + 1, last) };
		case "ArrowUp":
			return { kind: "move", active: Math.max(here - 1, 0) };
		case "Home":
			return { kind: "move", active: 0 };
		case "End":
			return { kind: "move", active: last };
		case "Enter":
			return { kind: "choose" };
		case "Escape":
			return { kind: "close" };
		default:
			return undefined;
	}
}

/**
 * The row a search starts on (row 0 is "Auto-detect"): its first match when something is typed, so Enter after
 * "tokyo" picks Tokyo and never resets the zone to Auto-detect by accident; "Auto-detect" for an empty search.
 */
export function firstActive(query: string, matches: number): number {
	return query.trim() !== "" && matches > 0 ? 1 : 0;
}
