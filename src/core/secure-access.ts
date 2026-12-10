// Secure access S2 (docs/secure-access-design.md §3): the one Tailscale control of the server, bound to the port pi-bot
// actually listens on, holding the last state it read. The web server asks it two things: whether a `Host` name is pi-bot's
// Tailscale address (`has`: true only while the held state is `on`, so at the next read after Serve is off or exposed the
// name is gone from the allow-list), and what to answer the owner (`state`, `turnOn`, `turnOff`). Every answer is S1's
// result with `canTurnOff` always there; raw CLI text never reaches this file either. A read or a change that throws leaves
// `error` held, so the name goes, and the caller still hears that it failed.
import {
	createTailscale,
	type TailscaleDeps,
	type TailscaleResult,
	type TailscaleState,
} from "./tailscale.ts";

/** What the routes answer: S1's result with `canTurnOff` always a yes/no (the Settings page needs one), or `unavailable`
 * when pi-bot is not bound on loopback (Serve could not forward to it), in which case nothing is ever run. */
export type SecureAccessReply = {
	state: TailscaleState | "unavailable";
	address?: string;
	canTurnOff: boolean;
};

export type SecureAccess = {
	/** True for exactly one name, pi-bot's Tailscale device name, and only while the state is `on`. Compared whole and
	 * lowercased (the caller lowercases too): never a wildcard, never a suffix. False before the first read. */
	has(name: string): boolean;
	/** The held state; read first when none is held yet. */
	state(): Promise<SecureAccessReply>;
	/** Reads the state again (through S1's 2 s reuse) and holds it; a read that throws holds `error` and rethrows. */
	refresh(): Promise<SecureAccessReply>;
	/** Turns Serve on; the answer is the state read back after the turn-on, now held. A run that throws holds `error` and rethrows. */
	turnOn(): Promise<SecureAccessReply>;
	/** Turns Serve off; the answer is the state read back after the turn-off, now held. */
	turnOff(): Promise<SecureAccessReply>;
};

/** What `createSecureAccess` takes: S1's deps, the port Serve forwards to, and an optional state-change listener. */
export type SecureAccessDeps = TailscaleDeps & {
	port: number;
	onChange?: (reply: SecureAccessReply) => void;
};

const replyOf = (result: TailscaleResult): SecureAccessReply => ({
	...result,
	canTurnOff: result.canTurnOff === true,
});

/** Builds the control over S1 for one port: every call answers the held state, and the Tailscale name is given out only
 * while that state is `on`. */
export function createSecureAccess(deps: SecureAccessDeps): SecureAccess {
	const { port, onChange, ...tailscaleDeps } = deps;
	const tailscale = createTailscale(tailscaleDeps);
	let held: { reply: SecureAccessReply; name: string } | undefined;
	/** Holds `result` and, only while it is `on`, the device name its address is built on (S1 checked the name). */
	const keep = (result: TailscaleResult): SecureAccessReply => {
		const reply = replyOf(result);
		held = {
			reply,
			name: reply.state === "on" ? (reply.address ?? "").slice("https://".length) : "",
		};
		try {
			onChange?.(reply);
		} catch {
			// A listener error (e.g. best-effort server.json sync) must never corrupt the held state.
		}
		return reply;
	};

	/** Runs one S1 call and holds its answer. When it throws, nothing is known about Serve: `error` is held (so the Tailscale
	 * name goes) and the caller still hears that it failed. */
	const through = async (work: () => Promise<TailscaleResult>): Promise<SecureAccessReply> => {
		try {
			return keep(await work());
		} catch (error) {
			keep({ state: "error" });
			throw error;
		}
	};

	return {
		has: (name) => held !== undefined && held.name !== "" && held.name === name,
		state: async () => {
			if (held) return held.reply;
			return through(() => tailscale.state(port));
		},
		refresh: () => through(() => tailscale.state(port)),
		turnOn: () => through(() => tailscale.turnOn(port)),
		turnOff: () => through(() => tailscale.turnOff(port)),
	};
}
