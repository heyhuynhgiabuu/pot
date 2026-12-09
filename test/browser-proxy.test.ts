// Adversarial SSRF, DNS-pinning, CONNECT tunnel, and HTTP proxy tests for `src/core/browser-proxy.ts` (Slice 1).
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import test from "node:test";
import { startBrowserProxy } from "../src/core/browser-proxy.ts";

function sendRawConnect(
	proxyPort: number,
	authority: string,
	payloadAfterConnect?: string,
): Promise<{ statusLine: string; rest: string }> {
	return new Promise((resolve, reject) => {
		const socket = net.connect({ host: "127.0.0.1", port: proxyPort });
		let buf = "";
		let headersDone = false;
		let statusLine = "";
		let rest = "";
		socket.once("error", reject);
		socket.on("connect", () => {
			socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
		});
		socket.on("data", (chunk: Buffer) => {
			buf += chunk.toString("utf8");
			if (!headersDone) {
				const idx = buf.indexOf("\r\n\r\n");
				if (idx === -1) return;
				headersDone = true;
				statusLine = buf.slice(0, buf.indexOf("\r\n"));
				rest = buf.slice(idx + 4);
				if (statusLine.includes(" 200 ") && payloadAfterConnect) {
					socket.write(payloadAfterConnect);
					socket.end();
				} else if (!statusLine.includes(" 200 ")) {
					socket.end();
				}
			} else {
				rest += chunk.toString("utf8");
			}
		});
		socket.on("end", () => resolve({ statusLine, rest }));
		socket.on("close", () => resolve({ statusLine, rest }));
	});
}

function sendProxyHttp(
	proxyPort: number,
	targetUrl: string,
): Promise<{ statusCode: number; body: string }> {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				host: "127.0.0.1",
				port: proxyPort,
				path: targetUrl,
				method: "GET",
				headers: { Host: "example.com" },
			},
			(res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => {
					body += chunk;
				});
				res.on("end", () => resolve({ statusCode: res.statusCode ?? 0, body }));
			},
		);
		req.on("error", reject);
		req.end();
	});
}

test("browser proxy blocks loopback, private, CGNAT, metadata, IPv6, IPv4-mapped, and invalid authorities on CONNECT and HTTP", async () => {
	const dnsMap: Record<string, { address: string; family: number }[]> = {
		"rebind-loopback.example": [{ address: "127.0.0.1", family: 4 }],
		"rebind-metadata.example": [{ address: "169.254.169.254", family: 4 }],
		"mixed-private.example": [
			{ address: "93.184.216.34", family: 4 },
			{ address: "10.0.0.5", family: 4 },
		],
		"mapped-v6.example": [{ address: "::ffff:127.0.0.1", family: 6 }],
	};
	let connectCalls = 0;
	const proxy = await startBrowserProxy({
		resolveDns: async (host) => dnsMap[host] ?? [{ address: "127.0.0.1", family: 4 }],
		connectSocket: () => {
			connectCalls++;
			throw new Error("must never connect to blocked targets");
		},
	});
	try {
		const blockedConnects = [
			"127.0.0.1:8787",
			"localhost:8787",
			"[::1]:8787",
			"10.0.0.1:443",
			"172.16.0.1:443",
			"192.168.1.1:443",
			"100.64.0.1:443",
			"169.254.169.254:80",
			"[::ffff:127.0.0.1]:443",
			"[::ffff:169.254.169.254]:80",
			"rebind-loopback.example:443",
			"rebind-metadata.example:443",
			"mixed-private.example:443",
			"mapped-v6.example:443",
			"example.com:0",
			"example.com:99999",
			"user:pass@example.com:443",
		];
		for (const authority of blockedConnects) {
			const res = await sendRawConnect(proxy.port, authority);
			assert.match(res.statusLine, /^HTTP\/1\.1 403 /, `expected 403 for CONNECT ${authority}`);
		}

		const blockedHttp = [
			"http://127.0.0.1:8787/api/bots",
			"http://localhost:8787/",
			"http://169.254.169.254/latest/meta-data/",
			"http://10.0.0.1/",
			"http://[::1]:8787/",
			"http://rebind-loopback.example/",
			"http://mixed-private.example/",
			"https://example.com/",
			"file:///etc/passwd",
		];
		for (const url of blockedHttp) {
			const res = await sendProxyHttp(proxy.port, url);
			assert.equal(res.statusCode, 403, `expected 403 for HTTP ${url}`);
		}
		assert.equal(connectCalls, 0);
	} finally {
		await proxy.close();
		await proxy.close(); // idempotent
	}
});

test("browser proxy resolves DNS once and connects directly to the pinned public IP for CONNECT and HTTP", async () => {
	// Local test echo & HTTP servers reached only through the test's injected `connectSocket` hook.
	const echoServer = net.createServer((socket) => {
		socket.on("data", (chunk) => {
			socket.write(`ECHO:${chunk.toString("utf8")}`);
			socket.end();
		});
	});
	await new Promise<void>((resolve) => echoServer.listen(0, "127.0.0.1", resolve));
	const echoPort = (echoServer.address() as net.AddressInfo).port;

	const httpServer = http.createServer((req, res) => {
		res.writeHead(200, { "Content-Type": "text/plain" });
		res.end(`OK:${req.url}:${req.headers.host}`);
	});
	await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
	const httpPort = (httpServer.address() as net.AddressInfo).port;

	let dnsCalls = 0;
	const seenTargets: { host: string; port: number; family: 4 | 6 }[] = [];
	const proxy = await startBrowserProxy({
		resolveDns: async (hostname) => {
			dnsCalls += 1;
			// Second call would rebind to loopback if the proxy failed to pin DNS.
			if (hostname === "public.example" && dnsCalls <= 2) {
				return [{ address: "93.184.216.34", family: 4 }];
			}
			return [{ address: "127.0.0.1", family: 4 }];
		},
		connectSocket: (target) => {
			seenTargets.push(target);
			const localPort = target.port === 443 ? echoPort : httpPort;
			return net.connect({ host: "127.0.0.1", port: localPort });
		},
	});

	try {
		const tunnel = await sendRawConnect(proxy.port, "public.example:443", "hello-tunnel");
		assert.match(tunnel.statusLine, /^HTTP\/1\.1 200 /);
		assert.equal(tunnel.rest, "ECHO:hello-tunnel");
		assert.deepEqual(seenTargets[0], { host: "93.184.216.34", port: 443, family: 4 });
		assert.equal(dnsCalls, 1);

		const plain = await sendProxyHttp(proxy.port, "http://public.example/hello?x=1");
		assert.equal(plain.statusCode, 200);
		assert.equal(plain.body, "OK:/hello?x=1:example.com");
		assert.deepEqual(seenTargets[1], { host: "93.184.216.34", port: 80, family: 4 });
		assert.equal(dnsCalls, 2);

		// Third call resolves to loopback (simulated DNS rebinding) and must be blocked with 403.
		const rebound = await sendRawConnect(proxy.port, "public.example:443");
		assert.match(rebound.statusLine, /^HTTP\/1\.1 403 /);
		assert.equal(seenTargets.length, 2);
	} finally {
		await proxy.close();
		echoServer.close();
		httpServer.close();
	}
});
