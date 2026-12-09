// The Share menu of a bot's chat header (docs/share-plan.md slice S6; "What Grok does": Share top right), as pure
// functions: the two chat messages the menu sends on the person's behalf, the items the menu offers for a share state,
// and the sentences of the Delete confirmation. No React, no DOM, no fetch.
//
// What the menu offers is decided by the server's `GET /api/bots/:slug/share` alone and nothing else (the same rule as the
// card, D7): one item before a link exists — "Create a copy", which asks the bot to stage a template — and, once something
// is published, the three Grok shows: View template details, Update template and Delete template.

import type { ShareState } from "./share-state.ts";
import type { MenuItem } from "./sidebar.ts";

/** The button's words, and the menu's accessible name. */
export const SHARE_LABEL = "Share";
export const SHARE_MENU_LABEL = "Share this bot";

/**
 * The message "Create a copy" sends as the user (the plan's own words, and what the bot's lead prompt recognises: it then
 * runs `stage_template`, which stages a draft nothing is public from).
 */
export const CREATE_COPY_MESSAGE =
	"Create a public template of yourself that I can share with somebody else";

/** The message "Update template" sends: a fresh stage, from the bot's current memory; the card then offers Update link. */
export const UPDATE_TEMPLATE_MESSAGE =
	"Update my shared template with my latest setup — stage a new version of it";

/** The Delete confirmation (dialog.ts rules: Cancel first, Esc cancels, Tab stays inside), and what follows it. */
export const DELETE_TITLE = "Delete this template?";
export const DELETE_TEXT =
	"The link stops working immediately and cannot be turned back on — publishing again makes a new link. Your bot is unchanged.";
export const DELETE_CONFIRM = "Delete template";
export const DELETED_NOTICE = "Template deleted";

/** What the menu says while the share state is being read (never a dead item: this is not a menu item). */
export const MENU_LOADING = "Reading the share settings…";

/**
 * The menu's items, in order, for a share state:
 * - nothing published (or nothing staged yet): one item, "Create a copy / Share a template link";
 * - a link exists: the three Grok items — View template details, Update template, Delete template (red) — and no Publish
 *   (publishing happened on the card; the menu never publishes anything itself).
 *
 * `undefined` = the state is not loaded yet: no items at all, so nothing can be pressed that has nothing to do.
 */
export function shareMenuItems(share: ShareState | undefined): MenuItem[] {
	if (share === undefined) return [];
	const published = share.published;
	if (published === undefined) {
		return [{ action: "share-create", label: "Create a copy", hint: "Share a template link" }];
	}
	return [
		{
			action: "share-details",
			label: "View template details",
			hint: "See the shared copy",
		},
		{
			action: "share-update",
			label: "Update template",
			hint: "Sync your latest changes",
		},
		{
			action: "share-delete",
			label: "Delete template",
			hint: "Turn off the public link",
			danger: true,
			separated: true,
		},
	];
}

/** The menu's items in a line, for a test or a log: their labels, in order. */
export function shareMenuLabels(share: ShareState | undefined): string[] {
	return shareMenuItems(share).map((item) => item.label);
}
