#!/usr/bin/env node
// Fake `tailscale` for test/tailscale.test.ts (docs/secure-access-design.md S1). The test copies it into a temp dir as the
// binary. Each run appends { argv, pid, env } as one JSON line to argv.log in that dir, then answers with the first line
// of replies.jsonl in that dir (removed as used). A reply line is one of
//   @ok             exit 0, no output
//   @print <text>   print <text> (a fixture, as JSON), exit 0
//   @exit N <text>  exit N with <text> on stderr
//   @hang           write its pid to ./pid, then never answer until killed
//   @stubborn       the same, but it ignores SIGTERM (gives up by itself after 30 s, so a broken runner leaves no orphan)
//   @big            print 2 MiB, over the module's output cap
// The answers live next to the script, never in its environment: the module passes the binary PATH and HOME only.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const dir = import.meta.dirname;
const entry = { argv: process.argv.slice(2), pid: process.pid, env: Object.keys(process.env).sort() };
appendFileSync(path.join(dir, "argv.log"), `${JSON.stringify(entry)}\n`);

const file = path.join(dir, "replies.jsonl");
const lines = readFileSync(file, "utf8").split("\n");
const reply = lines.shift() ?? "";
writeFileSync(file, lines.join("\n"));

process.stdout.on("error", () => process.exit(1));

function runReply(line) {
	const space = line.indexOf(" ");
	const how = space < 0 ? line : line.slice(0, space);
	const text = space < 0 ? "" : line.slice(space + 1);
	switch (how) {
		case "@delay": {
			const at = text.indexOf(" ");
			const ms = Number(at < 0 ? text : text.slice(0, at));
			const rest = at < 0 ? "" : text.slice(at + 1);
			if (!Number.isFinite(ms) || ms < 0) {
				process.stderr.write(`fake-tailscale: bad delay: ${JSON.stringify(line)}\n`);
				process.exit(1);
			}
			setTimeout(() => runReply(rest), ms);
			break;
		}
		case "@ok":
			process.exit(0);
		case "@print":
			process.stdout.write(text, () => process.exit(0));
			break;
		case "@exit": {
			const at = text.indexOf(" ");
			process.stderr.write(at < 0 ? "" : `${text.slice(at + 1)}\n`);
			process.exit(Number(at < 0 ? text : text.slice(0, at)));
		}
		case "@hang":
			writeFileSync(path.join(dir, "pid"), String(process.pid));
			setInterval(() => {}, 1000);
			break;
		case "@stubborn":
			process.on("SIGTERM", () => {});
			writeFileSync(path.join(dir, "pid"), String(process.pid));
			setTimeout(() => process.exit(0), 30_000);
			setInterval(() => {}, 1000);
			break;
		case "@big":
			process.stdout.write("x".repeat(2 * 1024 * 1024), () => process.exit(0));
			break;
		default:
			process.stderr.write(`fake-tailscale: bad or missing reply: ${JSON.stringify(line)}\n`);
			process.exit(1);
	}
}

runReply(reply);
