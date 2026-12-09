// The run-trace switch's HTTP side (src/web/trace-api.ts): GET reads the stored switch and whether this run records,
// PUT flips it (0600 in state/), unknown fields and non-booleans are 400, and the file is what the next start reads.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { traceEnabled } from "../../src/core/run-trace.ts";
import { tempDir, withServer } from "./helpers.ts";

test("the trace switch starts off, flips both ways, and is stored where the next start reads it", async () => {
	await withServer(async (h) => {
		const before = await h.get("/api/settings/trace");
		assert.equal(before.status, 200);
		assert.deepEqual(
			before.json,
			{ enabled: false, active: false, stopped: false },
			"off by default, nothing records",
		);

		const on = await h.request("PUT", "/api/settings/trace", { body: { enabled: true } });
		assert.equal(on.status, 200);
		assert.deepEqual(
			on.json,
			{ enabled: true, active: false, stopped: false },
			"stored now, recording from the next start (this run opened without it)",
		);
		const file = path.join(h.dataDir, "state", "trace.json");
		assert.equal(statSync(file).mode & 0o777, 0o600, "the switch file is private");
		assert.equal(
			traceEnabled(path.join(h.dataDir, "state")),
			true,
			"the gate reads what was stored",
		);
		assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { enabled: true });

		const off = await h.request("PUT", "/api/settings/trace", { body: { enabled: false } });
		assert.equal(off.status, 200);
		assert.equal(off.json.enabled, false);
		assert.equal(traceEnabled(path.join(h.dataDir, "state")), false);
	});
});

test("the trace switch refuses a non-boolean and unknown fields with 400", async () => {
	await withServer(async (h) => {
		for (const body of [{ enabled: "yes" }, { enabled: 1 }, {}, { enabled: true, extra: 1 }]) {
			const reply = await h.request("PUT", "/api/settings/trace", { body });
			assert.equal(reply.status, 400, `400 for ${JSON.stringify(body)}`);
		}
		assert.equal(traceEnabled(path.join(h.dataDir, "state")), false, "nothing was stored");
	});
});

test("a run that opened with the switch on answers active: true", async () => {
	const dataDir = tempDir();
	mkdirSync(path.join(dataDir, "state"), { recursive: true, mode: 0o700 });
	writeFileSync(path.join(dataDir, "state", "trace.json"), '{"enabled":true}\n', { mode: 0o600 });
	await withServer(
		async (h) => {
			const reply = await h.get("/api/settings/trace");
			assert.equal(reply.status, 200);
			assert.deepEqual(
				reply.json,
				{ enabled: true, active: true, stopped: false },
				"this run records",
			);
		},
		{ dataDir },
	);
});
