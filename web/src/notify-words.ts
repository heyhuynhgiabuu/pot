// The words of the two notification controls (M7c, docs/m7-design.md): the bot's "Notify me" switch and Settings ›
// General's "Notifications on this device". Pure, so the pages' tests need no browser; every sentence is for someone who
// does not know what a push service or a VAPID key is, and says what is really going on.
import { tr } from "./i18n.ts";
import type { PushStatus } from "./push.ts";

/** Under a bot's switch: what it does, in one sentence. */
export const NOTIFY_HELP =
	"Tell me on this device when this bot has answered or needs your OK and you haven't looked after a few minutes.";

/** A group chat has no switch of its own (M7b1 N3): it speaks when any member bot has its switch on. */
export const ROOM_NOTE = "In a group chat, a message tells you when any bot in it has this on.";

/** Under the bot's switch when this device is not set up: the switch alone changes nothing. */
export const DEVICE_OFF_NOTE =
	"This device has notifications off, so this switch does nothing yet.";

/** The same hint when the browser cannot do notifications at all. */
export const DEVICE_UNSUPPORTED_NOTE =
	"This browser can't show notifications, so this switch does nothing here.";

/** The gentle hint under a bot's switch, or undefined when nothing needs saying (this device is on, or its state is unknown). */
export function deviceHint(status: PushStatus | undefined): string | undefined {
	if (status === undefined || status === "on") return undefined;
	return status === "unsupported" ? tr(DEVICE_UNSUPPORTED_NOTE) : tr(DEVICE_OFF_NOTE);
}

/** Where the push service sees what it sees: the honest line every owner should read before turning this on. */
export const PUSH_SERVICE_NOTE =
	"Messages go through your browser maker's push service (Google, Apple or Mozilla). It can see that this device got a message and when, never what it says.";

/** The secure address (HTTPS, or this computer's own address in the browser's eyes), and the iPhone's own rule — in plain words: no protocol name on screen. */
export const SECURE_NOTE =
	"Notifications work only when you open Pot from its secure address, or on this computer itself. On an iPhone, they work only in Pot added to the Home Screen.";

/** The one server setting an owner may have to touch (docs/m7-design.md P2: `PI_BOT_PUSH_SUBJECT`), named by what it is, never by its variable name. */
export const SUBJECT_NOTE =
	"If nothing arrives, whoever set up Pot may need to give the server a contact address: it is set on the computer that runs Pot, not on this page. The push service asks for one before it delivers.";

export type DeviceState = {
	/** What the device's state is called: "On", "Off", "Blocked", "Not available here", "Add Pot to your Home Screen first". */
	state: string;
	/** Why, or what to do about it (one sentence). */
	why: string;
	/** The one button, if there is something to do. No button at all when the browser cannot do it: never a dead one. */
	action: "enable" | "disable" | undefined;
};

/**
 * The device row for a status from `getStatus()`. `iosInstall` = an iPhone/iPad tab where the app must be added to the
 * Home Screen first; `secure` = the page is on HTTPS or localhost. Anything else unsupported says so plainly, without the
 * protocol's name (docs/design.md §10). `undefined`
 * is the moment before the browser has answered (the read is a promise): the row says so and offers nothing yet.
 */
export function deviceState(
	status: PushStatus | undefined,
	options: { iosInstall: boolean; secure: boolean },
): DeviceState {
	switch (status) {
		case undefined:
			return { state: "Checking…", why: "", action: undefined };
		case "on":
			return {
				state: "On",
				why: "This device gets a message when a bot with its switch on has answered or needs your OK and you haven't looked after a few minutes.",
				action: "disable",
			};
		case "denied":
			return {
				state: "Blocked",
				why: "Your browser blocks notifications for Pot. Allow them for this page in the browser's settings, then look again.",
				action: undefined,
			};
		case "unsupported":
			return options.iosInstall
				? {
						state: "Add Pot to your Home Screen first",
						why: "On an iPhone or iPad, notifications come only to Pot added to the Home Screen: open Pot in Safari, tap Share, then Add to Home Screen.",
						action: undefined,
					}
				: {
						state: "Not available here",
						why: options.secure
							? "This browser can't show notifications."
							: "This page is not on a secure address, and notifications need one: open Pot from its secure address, or on this computer itself.",
						action: undefined,
					};
		case "off":
			return {
				state: "Off",
				why: "This device gets no messages yet.",
				action: "enable",
			};
	}
}
