// A fake clock for timer-driven code (notify-policy): `setTimer` returns a cancel function, `advance` fires what is due.

export class FakeTimers {
	now = 0;
	private next = 1;
	private readonly timers = new Map<number, { at: number; fn: () => void }>();

	/** The `setTimer` to inject. */
	setTimer = (fn: () => void, ms: number): (() => void) => {
		const id = this.next++;
		this.timers.set(id, { at: this.now + ms, fn });
		return () => {
			this.timers.delete(id);
		};
	};

	get pending(): number {
		return this.timers.size;
	}

	/** Move the clock forward and run every timer that became due, then let the async decisions settle. */
	async advance(ms: number): Promise<void> {
		this.now += ms;
		for (const [id, timer] of [...this.timers]) {
			if (timer.at <= this.now) {
				this.timers.delete(id);
				timer.fn();
			}
		}
		for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
	}
}
