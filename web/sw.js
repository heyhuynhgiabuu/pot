// Service worker (M7a, docs/m7-design.md D2): makes the app installable and answers a navigation with a small offline
// page when the network is down. It caches that one page and nothing else: no data, no stream, no scripts or styles
// (they are not content-hashed, so a cached copy would be a stale-UI trap). Every other request is left alone (no
// respondWith), so the browser's own HTTP cache rules apply.
// Web Push (M7b2): `push` shows ONE generic notification (the payload is only {kind, target}: never message text) and
// `notificationclick` focuses or opens the app at that bot or group chat. Neither touches fetch or the cache.
// Bump VERSION whenever web/offline.html changes: a browser reinstalls the worker (and re-caches that page) only
// when the bytes of this file change.
const VERSION = 6;
// Kill switch: a release that sets this to true unregisters the worker on every client at its next update check.
const KILL = false;
const CACHE = `pot-offline-v${VERSION}`;
const OFFLINE = "/offline.html";

self.addEventListener("install", (event) => {
	event.waitUntil(
		(KILL ? Promise.resolve() : caches.open(CACHE).then((cache) => cache.add(new Request(OFFLINE, { cache: "reload" })))).then(
			() => self.skipWaiting(),
		),
	);
});

self.addEventListener("activate", (event) => {
	event.waitUntil(
		caches
			.keys()
			.then((keys) => Promise.all(keys.filter((key) => KILL || key !== CACHE).map((key) => caches.delete(key))))
			.then(() => (KILL ? self.registration.unregister() : self.clients.claim())),
	);
});

self.addEventListener("fetch", (event) => {
	const { request } = event;
	if (KILL || request.mode !== "navigate" || request.method !== "GET") return;
	const { pathname } = new URL(request.url);
	if (pathname.startsWith("/api/") || pathname === "/signin") return;
	// The request goes through unchanged (cookies, redirects, a 401 page all stay the server's); only a network
	// failure, never an HTTP status, falls back to the offline page.
	const offlineFallback = () =>
		new Response("Offline", {
			status: 503,
			headers: { "Content-Type": "text/plain; charset=utf-8" },
		});
	event.respondWith(
		fetch(request).catch(() =>
			caches
				.match(OFFLINE)
				.then((cached) => cached ?? offlineFallback())
				.catch(() => offlineFallback()),
		),
	);
});

// ── Web Push (M7b2, docs/m7-design.md) ────────────────────────────────────────────────────────────────────────────
// A bot's address (lowercase letter, then letters, digits, "-", at most 32) or a group chat (`room:r<number>`). Anything
// else in a payload is ignored: the notification then has no target and a click just opens the app.
const TARGET = /^(?:[a-z][a-z0-9-]{0,31}|room:r[0-9]{1,12})$/;
const VALID_KINDS = new Set(["approval", "error", "reply"]);
const VALID_BLOCKED_KINDS = new Set(["permission", "question", "auth"]);

function notificationTitle(kind, blockedKind) {
	if (kind === "approval") {
		if (blockedKind === "auth") return "A bot needs sign-in";
		if (blockedKind === "question") return "A bot has a question";
		return "A bot needs you";
	}
	if (kind === "error") return "A bot didn't finish";
	return "New reply";
}

self.addEventListener("push", (event) => {
	if (KILL) return;
	let kind = "reply";
	let blockedKind = "";
	let target = "";
	let badgeCount;
	try {
		const data = event.data ? event.data.json() : {};
		if (typeof data.kind === "string" && VALID_KINDS.has(data.kind)) kind = data.kind;
		if (
			kind === "approval" &&
			typeof data.blockedKind === "string" &&
			VALID_BLOCKED_KINDS.has(data.blockedKind)
		) {
			blockedKind = data.blockedKind;
		}
		if (typeof data.target === "string" && TARGET.test(data.target)) target = data.target;
		if (
			typeof data.badgeCount === "number" &&
			Number.isInteger(data.badgeCount) &&
			data.badgeCount >= 0
		) {
			badgeCount = data.badgeCount;
		}
	} catch {
		// an unreadable payload still shows the generic notification: Chrome and Safari require a visible one per push
	}
	const payloadData = { kind, target, ...(blockedKind ? { blockedKind } : {}) };
	const notifyPromise = self.registration.showNotification(notificationTitle(kind, blockedKind), {
		body: "Open Pot to see it.",
		icon: "/icon-192.png",
		tag: target ? `pot:${target}` : "pot",
		renotify: true,
		data: payloadData,
	});
	const clientPromise = self.clients
		.matchAll({ type: "window", includeUncontrolled: true })
		.then((windows) => {
			let hasVisible = false;
			for (const client of windows) {
				let sameOrigin = false;
				try {
					sameOrigin = new URL(client.url).origin === self.location.origin;
				} catch {
					sameOrigin = false;
				}
				if (sameOrigin && client.visibilityState === "visible" && client.focused !== false) {
					hasVisible = true;
					client.postMessage({ type: "pot-push-received" });
				}
			}
			if (
				!hasVisible &&
				badgeCount !== undefined &&
				self.navigator &&
				typeof self.navigator.setAppBadge === "function"
			) {
				try {
					const op =
						badgeCount > 0
							? self.navigator.setAppBadge(badgeCount)
							: self.navigator.clearAppBadge?.();
					return Promise.resolve(op).catch(() => {});
				} catch {
					return undefined;
				}
			}
			return undefined;
		})
		.catch(() => {});
	event.waitUntil(Promise.all([notifyPromise, clientPromise]));
});

self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	const target = event.notification.data && event.notification.data.target;
	const valid = typeof target === "string" && TARGET.test(target) ? target : "";
	// Same origin only: a relative URL, with the target as a hash the app reads (web/src/open-target.ts).
	const url = valid ? `/#/open/${encodeURIComponent(valid)}` : "/";
	event.waitUntil(
		self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
			const open = windows.find((client) => {
				try {
					return new URL(client.url).origin === self.location.origin;
				} catch {
					return false;
				}
			});
			if (!open) return self.clients.openWindow(url);
			if (valid) open.postMessage({ type: "pot-open", target: valid });
			return Promise.resolve(open.focus()).catch(() => self.clients.openWindow(url));
		}),
	);
});

// The push service rotated the subscription. Conservative: the worker does not re-subscribe or call the API itself (the
// server may need the session, and a subscription is only ever made on the owner's action); it tells open pages, and the
// settings switch (M7c) can re-subscribe. Until then the owner switches notifications off and on. See m7-design.md.
self.addEventListener("pushsubscriptionchange", (event) => {
	event.waitUntil(
		self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
			for (const client of windows) {
				let sameOrigin = false;
				try {
					sameOrigin = new URL(client.url).origin === self.location.origin;
				} catch {
					sameOrigin = false;
				}
				if (sameOrigin) client.postMessage({ type: "pot-push-changed" });
			}
		}),
	);
});

self.addEventListener("message", (event) => {
	const data = event && event.data;
	if (!data || typeof data !== "object") return;
	if (data.type === "pot-dismiss-all") {
		const work = Promise.resolve(self.registration.getNotifications?.())
			.then((list) => {
				for (const item of list ?? []) item.close();
			})
			.catch(() => {});
		if (typeof event.waitUntil === "function") event.waitUntil(work);
		return;
	}
	if (data.type === "pot-reconcile-approvals") {
		if (!Array.isArray(data.activeTargets)) return;
		const active = new Set();
		for (const target of data.activeTargets) {
			if (typeof target === "string" && TARGET.test(target)) active.add(target);
		}
		const work = Promise.resolve(self.registration.getNotifications?.())
			.then((list) => {
				for (const item of list ?? []) {
					if (item.data?.kind !== "approval") continue;
					const target = typeof item.data?.target === "string" ? item.data.target : "";
					if (!active.has(target)) item.close();
				}
			})
			.catch(() => {});
		if (typeof event.waitUntil === "function") event.waitUntil(work);
		return;
	}
	if (data.type === "pot-dismiss") {
		const valid = typeof data.target === "string" && TARGET.test(data.target) ? data.target : "";
		if (!valid) return;
		const kind = data.kind;
		if (kind !== undefined && (typeof kind !== "string" || !VALID_KINDS.has(kind))) return;
		const work = Promise.resolve(self.registration.getNotifications?.({ tag: `pot:${valid}` }))
			.then((list) => {
				for (const item of list ?? []) {
					if (kind === undefined || item.data?.kind === kind) item.close();
				}
			})
			.catch(() => {});
		if (typeof event.waitUntil === "function") event.waitUntil(work);
	}
});
