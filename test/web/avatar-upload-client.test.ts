// The browser's side of the avatar upload (api.uploadAvatar in web/src/api.ts), against a fake `fetch`: the raw bytes go in a PUT
// typed by the blob, same-origin credentials, and the server's answers become the app's usual errors.
import assert from "node:assert/strict";
import test from "node:test";
import { ApiError, api, type BotInfo, UnauthorizedError } from "../../web/src/api.ts";

type Seen = { url: string; init: RequestInit };

/** Replace `fetch` for one test; `answer` builds the response. */
async function withFetch(
	answer: () => Response,
	use: (seen: Seen[]) => Promise<void>,
): Promise<void> {
	const real = globalThis.fetch;
	const seen: Seen[] = [];
	globalThis.fetch = (async (url: string, init: RequestInit) => {
		seen.push({ url, init });
		return answer();
	}) as typeof fetch;
	try {
		await use(seen);
	} finally {
		globalThis.fetch = real;
	}
}

const json = (status: number, body: unknown): Response =>
	new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const image = new Blob([new Uint8Array([1, 2, 3])], { type: "image/webp" });
const entry = { slug: "my bot", name: "My bot", avatarImage: "v3" } as unknown as BotInfo;

test("uploadAvatar: PUT the blob itself to /api/bots/<slug>/avatar, typed by the blob, with the session cookie; the bot comes back", async () => {
	await withFetch(
		() => json(200, { bot: entry }),
		async (seen) => {
			const result = await api.uploadAvatar("my bot", image);
			assert.equal(seen.length, 1);
			assert.equal(seen[0]?.url, "/api/bots/my%20bot/avatar", "the slug is escaped");
			assert.equal(seen[0]?.init.method, "PUT");
			assert.equal(seen[0]?.init.credentials, "same-origin");
			assert.deepEqual(seen[0]?.init.headers, { "Content-Type": "image/webp" });
			assert.equal(seen[0]?.init.body, image, "raw bytes, not JSON");
			assert.equal(result.bot.avatarImage, "v3");
		},
	);
	await withFetch(
		() => json(200, entry),
		async () => {
			assert.equal(
				(await api.uploadAvatar("my bot", image)).bot.avatarImage,
				"v3",
				"a bare bot entry is taken too",
			);
		},
	);
	const png = new Blob([new Uint8Array([1])], { type: "image/png" });
	await withFetch(
		() => json(200, { bot: entry }),
		async (seen) => {
			await api.uploadAvatar("scout", png);
			assert.deepEqual(seen[0]?.init.headers, { "Content-Type": "image/png" });
		},
	);
});

test("uploadAvatar: 401 is UnauthorizedError; 413 / 415 / 400 are ApiError carrying the server's sentence", async () => {
	await withFetch(
		() => json(401, { error: "unauthorized" }),
		async () => {
			await assert.rejects(api.uploadAvatar("scout", image), UnauthorizedError);
		},
	);
	for (const status of [413, 415, 400]) {
		await withFetch(
			() => json(status, { error: `refused ${status}` }),
			async () => {
				await assert.rejects(api.uploadAvatar("scout", image), (cause: unknown) => {
					assert.ok(cause instanceof ApiError);
					assert.equal(cause.status, status);
					assert.equal(cause.message, `refused ${status}`);
					return true;
				});
			},
		);
	}
});
