// Settings Wave 1: set the theme before the stylesheet can paint.
import { readAppearance, subscribeAppearance } from "./appearance.ts";

const dark = matchMedia("(prefers-color-scheme: dark)");
const root = document.documentElement;
const lightMeta = document.querySelector('meta[name="theme-color"][media$="light)"]');
const darkMeta = document.querySelector('meta[name="theme-color"][media$="dark)"]');

function apply() {
	const { theme, accent, reduceMotion } = readAppearance();
	root.dataset.theme = theme === "system" ? (dark.matches ? "dark" : "light") : theme;
	root.dataset.accent = accent;
	if (reduceMotion) root.dataset.motion = "reduced";
	else delete root.dataset.motion;
	lightMeta?.setAttribute(
		"media",
		theme === "system" ? "(prefers-color-scheme: light)" : theme === "light" ? "all" : "not all",
	);
	darkMeta?.setAttribute(
		"media",
		theme === "system" ? "(prefers-color-scheme: dark)" : theme === "dark" ? "all" : "not all",
	);
}

apply();
dark.addEventListener("change", apply);
subscribeAppearance(apply);
