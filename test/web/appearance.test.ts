// Settings Wave 1: the app preference store and the served pre-paint script agree in the browser.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { createContext, Script } from "node:vm";
import { build } from "esbuild";
import { buildUi } from "../../scripts/build-ui.ts";

type Preferences = {
	theme: string;
	accent: string;
	spelling: boolean;
	reduceMotion: boolean;
	contextRing: string;
};
type Appearance = {
	readAppearance(): Preferences;
	setAppearance(change: Partial<Preferences>): void;
	subscribeAppearance(listener: () => void): () => void;
};

const webSrc = path.resolve(import.meta.dirname, "../../web/src");
const storageKey = "pibot.appearance";
let uiDir: string;
let boot: Script;
let appStore: Script;

before(async () => {
	uiDir = mkdtempSync(path.join(os.tmpdir(), "pibot-appearance-"));
	const [, app] = await Promise.all([
		buildUi(uiDir),
		build({
			entryPoints: [path.join(webSrc, "appearance.ts")],
			bundle: true,
			format: "iife",
			globalName: "appearance",
			write: false,
		}),
	]);
	boot = new Script(readFileSync(path.join(uiDir, "appearance.js"), "utf8"));
	appStore = new Script(app.outputFiles[0].text);
});
after(() => rmSync(uiDir, { recursive: true, force: true }));

function browser({ dark = false, saved }: { dark?: boolean; saved?: string } = {}) {
	const window = new EventTarget();
	const media = Object.assign(new EventTarget(), { matches: dark });
	const values = new Map<string, string>();
	if (saved !== undefined) values.set(storageKey, saved);
	const dataset = { theme: "", accent: "" };
	const context = createContext({
		CustomEvent,
		window,
		localStorage: {
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => values.set(key, value),
		},
		document: { documentElement: { dataset }, querySelector: () => null },
		matchMedia(query: string) {
			assert.equal(query, "(prefers-color-scheme: dark)");
			return media;
		},
	});
	boot.runInContext(context);
	const beforeApp = { ...dataset };
	appStore.runInContext(context);
	return {
		app: context.appearance as Appearance,
		beforeApp,
		dataset,
		values,
		systemTheme(matches: boolean) {
			media.matches = matches;
			media.dispatchEvent(new Event("change"));
		},
		otherTab(saved: string | null, key: string | null = storageKey) {
			if (key === null) values.clear();
			else if (saved === null) values.delete(key);
			else values.set(key, saved);
			window.dispatchEvent(Object.assign(new Event("storage"), { key, newValue: saved }));
		},
	};
}

test("app appearance changes persist and update the page and composer preference immediately", () => {
	const { app, dataset, values, systemTheme } = browser();
	const spellings: boolean[] = [];
	const unsubscribe = app.subscribeAppearance(() => spellings.push(app.readAppearance().spelling));

	app.setAppearance({ theme: "dark", accent: "7", spelling: false, reduceMotion: true });
	assert.deepEqual(JSON.parse(values.get(storageKey) ?? ""), {
		theme: "dark",
		accent: "7",
		spelling: false,
		reduceMotion: true,
		contextRing: "auto",
	});
	assert.deepEqual(dataset, { theme: "dark", accent: "7", motion: "reduced" });
	systemTheme(false);
	assert.equal(dataset.theme, "dark", "an explicit theme overrides the system");

	app.setAppearance({ theme: "system", spelling: true, reduceMotion: false, contextRing: "on" });
	assert.equal(app.readAppearance().contextRing, "on");
	assert.deepEqual(dataset, { theme: "light", accent: "7" });
	systemTheme(true);
	assert.equal(dataset.theme, "dark", "Follow System reacts to a system theme change");
	assert.deepEqual(spellings, [false, true]);
	unsubscribe();

	const composer = readFileSync(path.join(webSrc, "Composer.tsx"), "utf8");
	assert.match(
		composer,
		/useSyncExternalStore\(subscribeAppearance, readAppearance, defaultAppearance\)/,
	);
	assert.match(composer, /<textarea\b[^>]*\bspellCheck=\{spelling\}/);
});

test("another tab's storage changes update both bundles while unrelated keys are ignored", () => {
	const { app, dataset, otherTab } = browser();
	assert.equal(app.readAppearance().spelling, true);
	const spellings: boolean[] = [];
	const unsubscribe = app.subscribeAppearance(() => spellings.push(app.readAppearance().spelling));

	otherTab(JSON.stringify({ theme: "dark", accent: "9", spelling: false, reduceMotion: true }));
	assert.deepEqual(dataset, { theme: "dark", accent: "9", motion: "reduced" });
	assert.deepEqual(
		{ ...app.readAppearance() },
		{ theme: "dark", accent: "9", spelling: false, reduceMotion: true, contextRing: "auto" },
	);
	otherTab("also changed", "unrelated");
	assert.deepEqual(spellings, [false]);
	otherTab(JSON.stringify({ contextRing: "invalid" }));
	assert.equal(app.readAppearance().contextRing, "auto");
	otherTab(JSON.stringify({ contextRing: "off" }));
	assert.equal(app.readAppearance().contextRing, "off");
	otherTab(null, null);
	assert.deepEqual(dataset, { theme: "light", accent: "bot" });
	assert.equal(app.readAppearance().contextRing, "auto");
	assert.deepEqual(spellings, [false, true, true, true]);
	unsubscribe();
});

test("appearance.js resolves the app's stored theme before the app runs", () => {
	for (const dark of [false, true]) {
		const system = dark ? "dark" : "light";
		const cases = [
			{ saved: JSON.stringify({ theme: "light", accent: "2" }), theme: "light", accent: "2" },
			{ saved: JSON.stringify({ theme: "dark", accent: "8" }), theme: "dark", accent: "8" },
			{ saved: JSON.stringify({ theme: "system" }), theme: "system", accent: "bot" },
			{
				saved: JSON.stringify({ theme: "invalid", accent: "invalid" }),
				theme: "system",
				accent: "bot",
			},
			{ saved: "not JSON", theme: "system", accent: "bot" },
			{ saved: undefined, theme: "system", accent: "bot" },
		];
		for (const { saved, theme, accent } of cases) {
			const { app, beforeApp } = browser({ dark, saved });
			const preferences = app.readAppearance();
			const label = `${system} system with ${saved ?? "no saved preferences"}`;
			assert.equal(preferences.theme, theme, label);
			assert.equal(preferences.accent, accent, label);
			assert.deepEqual(
				beforeApp,
				{
					theme: preferences.theme === "system" ? system : preferences.theme,
					accent: preferences.accent,
				},
				label,
			);
		}
	}
});
