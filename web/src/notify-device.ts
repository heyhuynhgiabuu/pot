// The device side of notifications (M7c, docs/m7-design.md): reading this browser's push status once, and renewing the
// subscription when the push service rotated it (the worker's `pushsubscriptionchange` says so, and only a device whose
// owner turned notifications on renews: never a prompt, never a subscription nobody asked for).
import {
	browserPushEnv,
	getStatus,
	loadPushWanted,
	type PushEnv,
	type PushStatus,
	pushChangedInMessage,
	resubscribe,
} from "./push.ts";

/** This browser's push objects, or undefined where there is none (a server render, an old browser, blocked globals). */
export function pushEnvHere(): PushEnv | undefined {
	try {
		return typeof navigator === "undefined" ? undefined : browserPushEnv();
	} catch {
		return undefined;
	}
}

/** `getStatus()` of this browser, "unsupported" when it has no push at all. It never prompts. */
export async function readPushStatus(
	env: PushEnv | undefined = pushEnvHere(),
): Promise<PushStatus> {
	if (!env) return "unsupported";
	try {
		return await getStatus(env);
	} catch {
		return "off";
	}
}

/**
 * The worker says the push service rotated or dropped this device's subscription: subscribe again and tell the server,
 * but only where the owner had notifications on (`loadPushWanted`) and the browser still allows them. Resolves to the new
 * status, or undefined when nothing was attempted. A failure is not thrown: the settings row shows what is true.
 */
export async function renewPush(
	env: PushEnv | undefined = pushEnvHere(),
	wanted: boolean = loadPushWanted(),
): Promise<PushStatus | undefined> {
	if (!env || !wanted || env.Notification?.permission !== "granted") return undefined;
	try {
		return await resubscribe(env);
	} catch {
		return "off";
	}
}

/** The worker message type this file answers (`web/sw.js` posts it). */
export function isPushChangedMessage(data: unknown): boolean {
	return pushChangedInMessage(data);
}
