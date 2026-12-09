// The Timezone row's control (docs/settings-design.md, Grok Bot S35): a button "Auto-detect (Asia/Saigon) ▾" that opens
// a popover with a "Search timezone" field and the list of zones — first "Auto-detect (…)", then every IANA zone A–Z,
// each with the time there now and a ✓ on the chosen one. Choosing saves it (PUT /api/settings/timezone, the same route
// the old text form used) and moves every routine. Keyboard: the combobox + listbox pattern from timezone.ts.
import { useMemo, useState } from "react";
import { Alert } from "./Alert.tsx";
import { api, type TimezoneInfo, UnauthorizedError } from "./api.ts";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { filterZones, firstActive, zoneChoices, zoneLabel, zoneTime } from "./timezone.ts";
import { useTimeZonePicker } from "./useTimeZonePicker.ts";

/** The value of the "Auto-detect" row: the zone this computer is in, never a stored choice. */
const AUTO = "";

/** The id of the option at `at` (the combobox's aria-activedescendant). */
function optionId(at: number): string {
	return `tz-option-${at}`;
}

export function TimeZonePicker(props: {
	/** The zone routines run on (the stored one, else the server's). */
	zone: string;
	/** Nobody chose one: the button reads "Auto-detect (…)". */
	autoDetected: boolean;
	/** The zone this computer is in: what "Auto-detect" means (the server runs on the same computer). */
	detected: string;
	onSaved: (info: TimezoneInfo) => void;
	onUnauthorized: () => void;
	/** The clock behind the times; the app leaves it out (the real clock, looked at again every minute while open). */
	now?: number;
	/** Open the popover on the first render, with `defaultQuery` typed: a server-side render shows the open list. */
	defaultOpen?: boolean;
	defaultQuery?: string;
}) {
	const { zone, autoDetected, detected, onSaved, onUnauthorized } = props;
	const initialQuery = props.defaultQuery ?? "";
	const [query, setQuery] = useState(initialQuery);
	// Every zone once per mount (about 420 names): the times are the part that changes.
	const zones = useMemo(() => zoneChoices(zone, detected), [zone, detected]);
	const [active, setActive] = useState(() =>
		firstActive(initialQuery, filterZones(zones, initialQuery).length),
	);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | undefined>();
	const rows = filterZones(zones, query);
	// Row 0 is "Auto-detect", then the zones the search left.
	const options = [AUTO, ...rows];

	const { open, setOpen, now, button, field, list, popover, root, close } = useTimeZonePicker({
		defaultOpen: props.defaultOpen === true,
		fixedNow: props.now,
		active,
		query,
		saving,
		rows: options,
		onActive: setActive,
		onChoose: (value) => choose(value),
	});

	// A search starts at its first match (Enter after typing "tokyo" picks Tokyo, never "Auto-detect" by accident);
	// an empty search starts at "Auto-detect".
	const updateQuery = (next: string): void => {
		setQuery(next);
		setActive(firstActive(next, filterZones(zones, next).length));
	};

	const choose = async (value: string): Promise<void> => {
		if (saving) return; // one save at a time (a double click sends one PUT)
		// Already the chosen zone (or already auto-detected): nothing to save, nothing moves.
		if (value === AUTO ? autoDetected : !autoDetected && zone === value) {
			close();
			return;
		}
		setSaving(true);
		setError(undefined);
		try {
			// Auto-detect stores nothing (it keeps following this computer); a place is stored as chosen.
			const saved = await (value === AUTO ? api.autoTimezone() : api.setTimezone(value));
			close();
			onSaved(saved);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSaving(false);
		}
	};

	const option = (value: string, at: number) => {
		const label = value === AUTO ? tr("Auto-detect ({zone})", { zone: detected }) : value;
		const selected = value === AUTO ? autoDetected : !autoDetected && zone === value;
		return (
			// A button, like the menu's items: the list is walked with the arrow keys, so no row is a Tab stop.
			<button
				key={value === AUTO ? "auto" : value}
				type="button"
				id={optionId(at)}
				role="option"
				tabIndex={-1}
				aria-selected={selected}
				data-active={at === active ? "true" : undefined}
				className={at === active ? "tz-option active" : "tz-option"}
				onClick={() => void choose(value)}
				onMouseEnter={() => setActive(at)}
			>
				<span className="tz-name">{label}</span>
				<span className="tz-time tnum">{zoneTime(value === AUTO ? detected : value, now)}</span>
				{selected ? <Icon name="check" size={14} /> : null}
			</button>
		);
	};

	return (
		<div className="tz" ref={root}>
			<button
				type="button"
				ref={button}
				className="tz-button"
				aria-haspopup="listbox"
				aria-expanded={open}
				aria-busy={saving}
				onClick={() => (open ? close() : setOpen(true))}
			>
				{/* Auto-detected: the words name this computer's zone, which is what routines run on then. */}
				<span>
					{autoDetected ? tr("Auto-detect ({zone})", { zone: detected }) : zoneLabel(zone, false)}
				</span>
				<Icon name="chevron-down" size={14} />
			</button>
			{open ? (
				<div className="tz-popover" ref={popover}>
					<div className="tz-search">
						<Icon name="search" size={14} />
						<input
							ref={field}
							role="combobox"
							aria-expanded="true"
							aria-controls="tz-listbox"
							aria-activedescendant={optionId(active)}
							aria-autocomplete="list"
							aria-label={tr("Search timezone")}
							placeholder={tr("Search timezone")}
							value={query}
							onChange={(event) => updateQuery(event.target.value)}
							autoCapitalize="none"
							autoCorrect="off"
							spellCheck={false}
						/>
						{query === "" ? null : (
							<button
								type="button"
								className="ghost icon-btn tz-clear"
								aria-label={tr("Clear search")}
								onClick={() => {
									updateQuery("");
									field.current?.focus();
								}}
							>
								<Icon name="x" size={14} />
							</button>
						)}
					</div>
					<div
						className="tz-list"
						id="tz-listbox"
						role="listbox"
						aria-label={tr("Time zones")}
						ref={list}
					>
						{options.map(option)}
					</div>
				</div>
			) : null}
			{error ? <Alert message={tr("Couldn't save the time zone.")} details={error} live /> : null}
		</div>
	);
}
