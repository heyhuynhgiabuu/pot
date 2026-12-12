// The app catalog's logos (docs/app-catalog-design.md §2; docs/design.md §9): each app's mark as inline SVG in the bundle —
// either a single path + fill or multi-colour parts in the 24×24 box — which Connect apps' `ServerIcon` puts on the tinted
// square (`.connector-icon`). Keyed by a preset's `icon` (src/shared/connector-presets.ts): nothing is fetched, no package.
//
// Colour: Todoist (#E44332) and Linear (#5E6AD2) wear their brand colour; Notion's black mark wears `currentColor` (`--ink-2`).
// The four Google Workspace apps (Gmail, Google Calendar, Google Drive, Google Sheets) and the shared Google setup "G" wear
// their official multi-colour brand marks as inline SVG parts (zero remote images): Google Sheets uses `#0F9D58` + `#00662E`
// + `#FFFFFF` (3.2:1 on light `--canvas` `#f5f4f2`, 5.3:1 on dark `--canvas` `#141312`).
import type { ConnectorPresetIcon } from "../../src/shared/connector-presets.ts";

/** One SVG path segment and its fill colour in the 24×24 box. */
export type AppLogoPart = {
	path: string;
	fill: string;
};

/** One app's mark in the 24×24 box: either a single monochrome path or multi-colour parts. */
export type AppLogoMark = AppLogoPart | { parts: readonly AppLogoPart[] };

/** Official multi-colour Google Workspace marks in the 24×24 viewBox (inline SVG only, zero external assets). */
const GMAIL_PARTS: readonly AppLogoPart[] = [
	{ path: "M1.636 21h3.819v-9.273L0 7.636v11.728C0 20.268.732 21 1.636 21z", fill: "#4285F4" },
	{
		path: "M18.545 21h3.819c.904 0 1.636-.732 1.636-1.636V7.636l-5.455 4.091V21z",
		fill: "#34A853",
	},
	{
		path: "M18.545 4.636v7.091L24 7.636V5.455c0-2.023-2.309-3.178-3.927-1.964l-1.528 1.145z",
		fill: "#FBBC04",
	},
	{
		path: "M5.455 11.727V4.636L12 9.545l6.545-4.909v7.091L12 16.636l-6.545-4.909z",
		fill: "#EA4335",
	},
	{
		path: "M0 5.455v2.181l5.455 4.091V4.636L3.927 3.491C2.309 2.277 0 3.432 0 5.455z",
		fill: "#C5221F",
	},
];

const CALENDAR_PARTS: readonly AppLogoPart[] = [
	{ path: "M5.684 5.684h12.632v12.632H5.684z", fill: "#FFFFFF" },
	{
		path: "M18.316 5.684V0H1.895A1.895 1.895 0 0 0 0 1.895v16.421h5.684V5.684h12.632zm-7.207 6.25v-.065c.272-.144.5-.349.687-.617s.279-.595.279-.982c0-.379-.099-.72-.3-1.025a2.05 2.05 0 0 0-.832-.714 2.703 2.703 0 0 0-1.197-.257c-.6 0-1.094.156-1.481.467-.386.311-.65.671-.793 1.078l1.085.452c.086-.249.224-.461.413-.633.189-.172.445-.257.767-.257.33 0 .602.088.816.264a.86.86 0 0 1 .322.703c0 .33-.12.589-.36.778-.24.19-.535.284-.886.284h-.567v1.085h.633c.407 0 .748.109 1.02.327.272.218.407.499.407.843 0 .336-.129.614-.387.832s-.565.327-.924.327c-.351 0-.651-.103-.897-.311-.248-.208-.422-.502-.521-.881l-1.096.452c.178.616.505 1.082.977 1.401.472.319.984.478 1.538.477a2.84 2.84 0 0 0 1.293-.291c.382-.193.684-.458.902-.794.218-.336.327-.72.327-1.149 0-.429-.115-.797-.344-1.105a2.067 2.067 0 0 0-.881-.689zm2.093-1.931l.602.913L15 10.045v5.744h1.187V8.446h-.827l-2.158 1.557z",
		fill: "#4285F4",
	},
	{ path: "M22.105 0h-3.789v5.684H24V1.895A1.895 1.895 0 0 0 22.105 0z", fill: "#1967D2" },
	{ path: "M18.316 5.684H24v12.632h-5.684V5.684z", fill: "#FBBC04" },
	{ path: "M5.684 18.316h12.632V24H5.684v-5.684z", fill: "#34A853" },
	{ path: "M0 18.316v3.789C0 23.152.848 24 1.895 24h3.789v-5.684H0z", fill: "#188038" },
	{ path: "M18.316 24L24 18.316h-5.684V24z", fill: "#EA4335" },
];

const DRIVE_PARTS: readonly AppLogoPart[] = [
	{
		path: "M1.815 19.442l1.058 1.78c.22.385.536.687.907.907l3.78-6.543H0c0 .426.11.852.33 1.237l1.485 2.619z",
		fill: "#0066DA",
	},
	{
		path: "M12 7.893L8.22 1.35a2.52 2.52 0 0 0-.907.907L.33 14.349A2.47 2.47 0 0 0 0 15.586h7.56L12 7.893z",
		fill: "#00AC47",
	},
	{
		path: "M20.22 22.129c.371-.22.687-.522.907-.907l2.543-4.399c.22-.385.33-.811.33-1.237h-7.56l3.78 6.543z",
		fill: "#EA4335",
	},
	{
		path: "M12 7.893l3.78-6.543a2.47 2.47 0 0 0-1.237-.33H9.457c-.426 0-.852.124-1.237.33L12 7.893z",
		fill: "#00832D",
	},
	{
		path: "M16.44 15.586H7.56l-3.78 6.543c.371.22.797.33 1.237.33h13.966c.44 0 .866-.124 1.237-.33l-3.78-6.543z",
		fill: "#2684FC",
	},
	{
		path: "M20.178 8.278L16.687 2.257a2.52 2.52 0 0 0-.907-.907L12 7.893l4.44 7.693H24c0-.426-.11-.852-.33-1.237l-3.492-6.071z",
		fill: "#FFBA00",
	},
];

const SHEETS_PARTS: readonly AppLogoPart[] = [
	{
		path: "M14.727 0H4.909C4.005 0 3.273.732 3.273 1.636v20.728C3.273 23.268 4.005 24 4.909 24h14.182c.904 0 1.636-.732 1.636-1.636V6L14.727 0z",
		fill: "#0F9D58",
	},
	{ path: "M14.727 0v6h6l-6-6z", fill: "#00662E" },
	{
		path: "M6.55 10.2h10.9v1.35H6.55zm0 3.325h10.9v1.35H6.55zm0 3.325h10.9v1.35H6.55zM6.55 10.2h1.35v8H6.55zm4.775 0h1.35v8h-1.35zm4.775 0h1.35v8H16.1z",
		fill: "#FFFFFF",
	},
];

/**
 * Google's official 4-colour "G", for the one row that covers all four apps — Connect apps › Google setup.
 * Not a preset: it is not keyed by `ConnectorPresetIcon` and wears no single app's artwork.
 */
export const GOOGLE_SETUP_MARK = {
	parts: [
		{
			path: "M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z",
			fill: "#4285F4",
		},
		{
			path: "M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z",
			fill: "#34A853",
		},
		{
			path: "M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18A10.96 10.96 0 0 0 1 12c0 1.77.42 3.45 1.18 4.93l3.66-2.84z",
			fill: "#FBBC05",
		},
		{
			path: "M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z",
			fill: "#EA4335",
		},
	],
} as const satisfies AppLogoMark;

/**
 * Every catalog app's logo, by its `icon` key. Checked against `Record<ConnectorPresetIcon, AppLogoMark>`, so an app
 * added to the catalog without a logo here fails `npm run check` rather than drawing a globe.
 */
export const APP_LOGOS = {
	todoist: {
		path: "M21 0H3C1.35 0 0 1.35 0 3v3.858s3.854 2.24 4.098 2.38c.31.18.694.177 1.004 0 .26-.147 8.02-4.608 8.136-4.675.279-.161.58-.107.748-.01.164.097.606.348.84.48.232.134.221.502.013.622l-9.712 5.59c-.346.2-.69.204-1.048.002C3.478 10.907.998 9.463 0 8.882v2.02l4.098 2.38c.31.18.694.177 1.004 0 .26-.147 8.02-4.609 8.136-4.676.279-.16.58-.106.748-.008.164.096.606.347.84.48.232.133.221.5.013.62-.208.121-9.288 5.346-9.712 5.59-.346.2-.69.205-1.048.002C3.478 14.951.998 13.506 0 12.926v2.02l4.098 2.38c.31.18.694.177 1.004 0 .26-.147 8.02-4.609 8.136-4.676.279-.16.58-.106.748-.009.164.097.606.348.84.48.232.133.221.502.013.622l-9.712 5.59c-.346.199-.69.204-1.048.001C3.478 18.994.998 17.55 0 16.97V21c0 1.65 1.35 3 3 3h18c1.65 0 3-1.35 3-3V3c0-1.65-1.35-3-3-3z",
		fill: "#E44332",
	},
	notion: {
		path: "M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933zM1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632z",
		fill: "currentColor",
	},
	linear: {
		path: "M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z",
		fill: "#5E6AD2",
	},
	gmail: { parts: GMAIL_PARTS },
	"google-calendar": { parts: CALENDAR_PARTS },
	"google-drive": { parts: DRIVE_PARTS },
	"google-sheets": { parts: SHEETS_PARTS },
} as const satisfies Record<ConnectorPresetIcon, AppLogoMark>;
