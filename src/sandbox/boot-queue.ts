// One VM boot at a time per process, so each boot gets the whole machine (the sandbox fix for slow hosts).
//
// Why: pi-env's `Connection` gives a start 60 s from spawn to the daemon's answer (`node_modules/@earendil-works/pi-env/
// dist/connection.js` START_TIMEOUT_MS; before the launcher's heartbeat the 30 s silence watchdog cut it sooner).
// Without KVM a boot takes ~26 s alone and more when several boot together, so bots that start together were cut off
// (measured on the aarch64 VPS: 1 VM 26.4 s ok; 2, 3, 4 VMs failed at 30.1 s). `Connection` awaits an async `command`
// before it spawns (connection.js `#start`), so waiting here costs no start time.

/** How long a boot may hold the slot before it is given up, a little above the 60 s pi-env allows a start. */
export const BOOT_SLOT_MS = 65_000;

/** Hands out the boot slot to one caller at a time, in the order they ask. */
export type BootQueue = {
	/** Resolves with a release function once every earlier holder released; releasing twice is harmless. */
	acquire: () => Promise<() => void>;
};

/** Makes a boot queue; a holder that never releases is released after `slotMs`. */
export function createBootQueue(slotMs: number = BOOT_SLOT_MS): BootQueue {
	let tail: Promise<void> = Promise.resolve();
	return {
		acquire() {
			let release: () => void = () => {};
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			const turn = tail.then(() => {
				const timer = setTimeout(release, slotMs);
				timer.unref();
				void held.then(() => clearTimeout(timer));
				return release;
			});
			tail = turn.then(() => held);
			return turn;
		},
	};
}
