// The time zone picker's logic (web/src/timezone.ts, docs/settings-design.md, Grok Bot S35): the zone list, the search,
// the time in a zone and the keyboard rules. Pure functions; no DOM and no browser here.
import assert from "node:assert/strict";
import test from "node:test";
import {
	filterZones,
	firstActive,
	pickerKey,
	zoneChoices,
	zoneLabel,
	zoneList,
	zoneTime,
} from "../../web/src/timezone.ts";

/** Mon 18 Nov 2026, 01:50 UTC — 8:50 AM in Asia/Ho_Chi_Minh (UTC+7). */
const NOW = Date.UTC(2026, 10, 18, 1, 50);

test("zone list: every zone Intl knows, A–Z, no duplicates", () => {
	const zones = zoneList();
	assert.ok(zones.length > 100, `${zones.length} zones`);
	assert.deepEqual(zones, [...zones].sort(), "sorted");
	assert.equal(new Set(zones).size, zones.length, "each zone once");
	assert.ok(zones.includes("Europe/London"));
	assert.ok(zones.includes("America/New_York"));
});

test("zone choices: the list plus the stored zone when Intl spells it differently, still A–Z and once", () => {
	// Nothing extra: the plain list, untouched.
	assert.deepEqual(zoneChoices("Europe/London", ""), zoneList());
	// Intl here lists Asia/Saigon; the server stores Asia/Ho_Chi_Minh. Both are offered, so the ✓ has a row.
	const names = zoneChoices("Asia/Ho_Chi_Minh", "Asia/Ho_Chi_Minh", "Not/AZone");
	for (const zone of ["Asia/Ho_Chi_Minh", "Not/AZone"]) assert.ok(names.includes(zone), zone);
	assert.deepEqual(names, [...names].sort());
	assert.equal(new Set(names).size, names.length);
	assert.equal(
		names.length,
		zoneList().length +
			[...new Set(["Asia/Ho_Chi_Minh", "Not/AZone"].filter((zone) => !zoneList().includes(zone)))]
				.length,
	);
});

test("search: case does not matter and `_`/`/` read as spaces, so 'ho chi' finds Asia/Ho_Chi_Minh", () => {
	const zones = zoneChoices("Asia/Ho_Chi_Minh");
	assert.deepEqual(filterZones(zones, "ho chi"), ["Asia/Ho_Chi_Minh"]);
	assert.deepEqual(filterZones(zones, "HO_CHI"), ["Asia/Ho_Chi_Minh"]);
	assert.deepEqual(filterZones(zones, "  Ho   Chi  "), ["Asia/Ho_Chi_Minh"]);
	assert.deepEqual(filterZones(zones, "asia/sai"), ["Asia/Saigon"], "the slash is a space too");
	assert.deepEqual(filterZones(zones, ""), zones, "an empty search keeps every zone");
	assert.deepEqual(filterZones(zones, "   "), zones, "spaces alone are no search either");
	assert.deepEqual(filterZones(zones, "zzzz"), [], "nothing matches: nothing listed");
	assert.deepEqual(
		filterZones(["Asia/Ho_Chi_Minh", "Europe/London"], "on"),
		["Europe/London"],
		"a substring, in the list's order",
	);
});

test("the time in a zone: the owner's clock, 12-hour, nothing for a name Intl refuses", () => {
	assert.equal(zoneTime("Asia/Ho_Chi_Minh", NOW), "8:50 AM");
	assert.equal(zoneTime("UTC", NOW), "1:50 AM");
	assert.equal(
		zoneTime("America/New_York", NOW),
		"8:50 PM",
		"the day before, still the wall clock",
	);
	assert.equal(zoneTime("Asia/Kathmandu", NOW), "7:35 AM", "45 minutes off the hour");
	assert.equal(zoneTime("Not/AZone", NOW), "");
	// Noon and midnight read as a clock does, not as 0:00.
	const midnight = Date.UTC(2026, 10, 18, 0, 0);
	assert.equal(zoneTime("UTC", midnight), "12:00 AM");
	assert.equal(zoneTime("UTC", midnight + 12 * 3600_000), "12:00 PM");
});

test("the button's words: the zone itself, or Auto-detect with the zone this computer is in", () => {
	assert.equal(zoneLabel("Asia/Ho_Chi_Minh", false), "Asia/Ho_Chi_Minh");
	assert.equal(zoneLabel("Asia/Saigon", true), "Auto-detect (Asia/Saigon)");
});

test("keys: ↑/↓ move one row and stop at the ends, Home/End jump, Enter chooses, Esc closes, anything else is not ours", () => {
	assert.deepEqual(pickerKey("ArrowDown", 0, 3), { kind: "move", active: 1 });
	assert.deepEqual(pickerKey("ArrowUp", 2, 3), { kind: "move", active: 1 });
	assert.deepEqual(pickerKey("ArrowUp", 0, 3), { kind: "move", active: 0 }, "stops at the top");
	assert.deepEqual(
		pickerKey("ArrowDown", 2, 3),
		{ kind: "move", active: 2 },
		"stops at the bottom",
	);
	assert.deepEqual(pickerKey("Home", 2, 3), { kind: "move", active: 0 });
	assert.deepEqual(pickerKey("End", 0, 3), { kind: "move", active: 2 });
	assert.deepEqual(pickerKey("Enter", 1, 3), { kind: "choose" });
	assert.deepEqual(pickerKey("Escape", 1, 3), { kind: "close" });
	for (const key of ["a", "Tab", " ", "ArrowLeft", "PageDown"]) {
		assert.equal(pickerKey(key, 1, 3), undefined, key);
	}
	// An out-of-range active row is pulled back into the list, never past its ends.
	assert.deepEqual(pickerKey("ArrowDown", 9, 3), { kind: "move", active: 2 });
	assert.deepEqual(pickerKey("ArrowUp", -4, 3), { kind: "move", active: 0 });
	// No rows at all: only Esc means anything.
	assert.equal(pickerKey("ArrowDown", 0, 0), undefined);
	assert.deepEqual(pickerKey("Escape", 0, 0), { kind: "close" });
});

test("a search starts on its first match (Enter after typing never picks Auto-detect); an empty one on Auto-detect", () => {
	assert.equal(firstActive("tokyo", 1), 1);
	assert.equal(firstActive("  ho chi ", 3), 1);
	assert.equal(firstActive("", 418), 0);
	assert.equal(firstActive("   ", 418), 0);
	assert.equal(firstActive("zzzz", 0), 0, "no match: only Auto-detect is left");
});
