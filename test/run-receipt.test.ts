// Jobs S5: receipt previews retain literal client hosts and redact command details.
import assert from "node:assert/strict";
import test from "node:test";
import { commandPreview } from "../src/core/run-receipt.ts";

test("curl receipts hide arguments across expansions, quoting, and redirections", () => {
	for (const command of [
		`curl "\${OPTS:--H}" "X: dummy"`,
		`curl \${OPTS:--H} "X: dummy"`,
		`curl \${OPTS:---proxy-header} "X: dummy"`,
		"OPT=-u; curl $OPT a:dummy",
		"curl {-s,-u} a:dummy",
		"curl -{s,u} a:dummy",
		"curl -u\ralice:dummy",
		`curl -u \${EMPTY} alice:dummy`,
		`curl --header \${EMPTY} "X: dummy"`,
		"curl -u $EMPTY alice:dummy",
		"curl $(printf %s option) -u alice:dummy",
		"curl -u $(printf %s alice:dummy)",
		"curl --user>/dev/null $(printf %s alice:dummy)",
		"curl -K <(printf %s dummy) -b dummy",
		"curl `printf %s option` -u alice:dummy",
		'"$(command -v curl)" -u alice:dummy',
		"$(command -v curl) -u alice:dummy",
		'curl "-H" "X: dummy"',
		"curl '-u' alice:dummy",
		'curl "--header" "X: dummy"',
		"curl -u'' alice:dummy",
		String.raw`curl \-u alice:dummy`,
		`curl $'-H' "X: dummy"`,
		String.raw`curl $'\055H' "X: dummy"`,
		String.raw`curl $'\u002dH' "X: dummy"`,
		`curl -H 'X-Api-'"Key: dummy"`,
		`curl --header "  X-Api-Key: dummy"`,
		`curl -H "X-Action: eval dummy"`,
		`curl -H "X-Action: sh -c dummy"`,
		`curl -H "$HEADER: dummy"`,
		"curl -H $'X-Api-Key: dummy'",
		String.raw`curl --header=$'X\x2dApi-Key: dummy'`,
		String.raw`curl -H X\-Api\-Key:\ dummy`,
		"curl --user-agent --cert -u alice:dummy",
		"curl -A -H --proxy-user=alice:dummy",
		`curl -u 'alice:dummy -H X-Test:value'`,
		`curl -H 'X-Test: -u dummy'`,
		`curl -b 'session=dummy --header X-Test:value'`,
		`curl -H "X-${"a".repeat(100)}: dummy"`,
	]) {
		assertPreview(command, "curl [details hidden]");
	}
});

test("curl and wget receipts hide all current and previously reported credential options", () => {
	for (const flag of [
		"-fsSu",
		"-JOLu",
		"-:jJu",
		"--oauth2-bearer",
		"-U",
		"--proxy-user",
		"-b",
		"--cookie",
		"-E",
		"--cert",
		"-K",
		"--config",
		"--proxy-header",
		"--pass",
		"--proxy-pass",
		"--proxy-cert",
		"--tlspassword",
		"--netrc-file",
	]) {
		assertPreview(`curl ${flag} dummy`, "curl [details hidden]");
	}
	assertPreview("curl -fsSuuser:dummy --header=@dummy-file", "curl [details hidden]");
	for (const flag of ["--password", "--http-password", "--proxy-password", "--proxy-header"]) {
		assertPreview(`wget ${flag}=dummy`, "wget [details hidden]");
	}
	assertPreview(`wget --header \${EMPTY} "X: dummy"`, "wget [details hidden]");
	assertPreview(`wget --user-agent --user --header 'X: dummy'`, "wget [details hidden]");
	assertPreview('wget "--proxy-header" "X: dummy"', "wget [details hidden]");
});

test("client receipts hide details in quoted scripts, heredocs, functions, and launchers", () => {
	for (const command of [
		String.raw`sh -c "curl \"-H\" \"X: dummy\""`,
		`sh -c 'curl "-"H "X: dummy"'`,
		"bash -lc 'curl -u alice:dummy'",
		`sh -c 'curl "$@"' _ -u dummy`,
		`/bin/bash -lc 'curl "$@"' _ --header "X: dummy"`,
		`sh -s -- -u a:dummy <<'EOF'\ncurl "$@"\nEOF`,
		`f(){ curl "$@"; }; f -u a:dummy`,
		`fish -c 'curl $argv' -u a:dummy`,
		`env ./generated://bin/sh -c 'curl "$@"' _ -u dummy`,
		`LABEL+=/tmp/curl sh -c 'curl "$@"' _ -u dummy`,
		`env -C curl sh -c 'getopts u o;shift 2;for a;do curl -$o "$a";done' _ -u skip dummy`,
		`env -i "curl" -u 2>&1 alice:dummy`,
		"eval 'curl -u alice:dummy'",
		`eval 'curl "--header" "X: dummy"'`,
		`trap 'sh -c "curl -u alice:dummy"' EXIT`,
		`trap 'curl "-H" "X: dummy"' EXIT`,
		"ssh worker curl -u a:dummy",
		"docker run image curl -u a:dummy",
		"strace curl -u a:dummy",
		"setsid curl -u a:dummy",
		String.raw`find . -exec curl -u a:dummy \;`,
		"grep -H needle file | /usr/bin/curl -b dummy; git checkout -b release",
	]) {
		assertPreview(command, "curl [details hidden]");
	}
	assertPreview(`echo "$(wget --header 'X: dummy')"`, "wget [details hidden]");
	assertPreview(`curl \${URL}`, "curl [details hidden]");
	assertPreview(`grep -H curl needle`, "curl [details hidden]");
	assertPreview(`printf 'prefixwGeTsuffix'`, "wget [details hidden]");
	assertPreview("curl → fabricated.example", "curl [details hidden]");
});

test("client receipts display at most three distinct literal HTTP hosts and no other URL components", () => {
	assertPreview(
		`cat <<'EOF'\nWgEt "HTTPS://First.Example:8443/path?key=dummy#fragment"\nCuRL http://first.example/other https://second.example#tag http://[::1]:8080/a http://fourth.example/a\nEOF`,
		"curl, wget → first.example, second.example, [::1]",
	);
	assertPreview(
		"curl https://dummy-user:dummy-pass@api.example/path?key=dummy https://api.example",
		"curl → api.example",
	);
	assertPreview("curl https://example.test/path?next=https://dummy.example", "curl → example.test");
	assertPreview(`curl "https://example.test/path?q=dummy" --pass dummy`, "curl → example.test");
	for (const operator of [";echo", "|wc", "&&echo", "||echo", "&"]) {
		assertPreview(`curl https://example.test${operator}`, "curl → example.test");
	}
	assertPreview("echo $(curl https://example.test)", "curl → example.test");
	assertPreview(`curl "https://dummy;user:dummy@real.example"`, "curl [details hidden]");
	assertPreview(`curl "https://dummy'&value@real.example"`, "curl [details hidden]");
	assertPreview(`curl 'https://dummy";value@real.example'`, "curl [details hidden]");
	assertPreview(`curl 'https://dummy\`value@real.example'`, "curl [details hidden]");
	assertPreview(`curl "https://dummy<value@real.example"`, "curl [details hidden]");
	assertPreview(`curl "https://example.test/path?q=dummy"&&echo ok`, "curl → example.test");
	assertPreview("env -i curl -u dummy https://example.test/sh -c jar.txt", "curl → example.test");
	assertPreview(
		"curl -u dummy\nhttps://example.test/?q=dummy\r\n  grep -H needle",
		"curl → example.test",
	);
	assertPreview(
		"curl ftp://dummy.example https:// https:///dummy.example",
		"curl [details hidden]",
	);
	assertPreview(
		`curl "https://dummy"user:dummy@actual.example https://$HOST/dummy`,
		"curl [details hidden]",
	);
	assertPreview("wget https://curl.example/path", "curl, wget → curl.example");
});

test("client receipt clipping is idempotent inside a host or between hosts", () => {
	const longHosts = ["a", "b", "c"].map((label) => `${label.repeat(60)}.example.test`);
	const longPreview = `curl, wget → ${longHosts.join(", ")}`;
	assertPreview(
		`curl ${longHosts.map((host) => `https://${host}/path`).join(" ")}; wget `,
		`${longPreview.slice(0, 99)}…`,
	);
	assert.equal(commandPreview(longPreview, "bash", "preview"), `${longPreview.slice(0, 99)}…`);

	const hostBeforeComma = `${"a".repeat(60)}.${"b".repeat(30)}`;
	assertPreview(
		`curl https://${hostBeforeComma} https://example.test`,
		`curl → ${hostBeforeComma},…`,
	);
	const hostBeforeIpv6 = `${"a".repeat(60)}.${"b".repeat(28)}`;
	assertPreview(`curl https://${hostBeforeIpv6} https://[::1]`, `curl → ${hostBeforeIpv6}, […`);
});

test("non-client receipts preserve ordinary commands and multiline boundaries", () => {
	for (const command of [
		`grep -H needle "\${FILE}"`,
		"git log -u",
		"ls -la",
		`echo "\${HOME}"`,
		'grep -H needle "$(printf %s notes.txt)"',
		"git checkout -b release",
	]) {
		assertPreview(command, command);
	}
	assertPreview("ls -la\r\n\r\n  grep -H needle", "ls -la; grep -H needle");
	assertPreview(
		"cat <<EOF\nhttps://example.test/?q=dummy;session=dummy\nEOF",
		"cat <<EOF; https://example.test/?[redacted]; EOF",
	);
	assertPreview(
		`printf '%s' 'https://example.test/?q=dummy'\ngit log -u`,
		"printf '%s' 'https://example.test/?[redacted]'; git log -u",
	);
	assertPreview(
		"printf %s https://example.test/?q=dummy;\nls -la",
		"printf %s https://example.test/?[redacted]; ls -la",
	);
});

test("non-client receipts mask snake-case colon forms and named assignments", () => {
	for (const name of ["api_key", "access_token"]) {
		assertPreview(`printf '%s' '${name}: abcd1234efgh5678'`, "[redacted]");
		assertPreview(`printf %s --data=${name}=dummy`, `printf %s --data=${name}=[redacted]`);
	}
	assertPreview("export FORMAT=json", "export FORMAT=json");
	assertPreview(`export TOKEN=demo-'dummy'`, "export TOKEN=[redacted]");
	assertPreview("api_key=dummy", "api_key=[redacted]", "write");
});

test("shortening non-client receipts is idempotent and never splits a Unicode character", () => {
	for (const command of [
		`printf '%s' '${"x".repeat(71)}/api_key=dummy'`,
		`printf '%s' 'https://example.test/${"x".repeat(62)}?q=dummy'`,
		`echo "${" ".repeat(120)}"`,
		`echo "${"𠀋".repeat(120)}"`,
	]) {
		const preview = commandPreview(command, "bash");
		assert.doesNotMatch(preview, /dummy|\p{Surrogate}/u);
		assert.ok(Array.from(preview).length <= 100);
		assert.ok(preview.endsWith("…"));
		assert.equal(commandPreview(preview, "bash", "preview"), preview);
	}
});

test("30 KB command previews take less than 20 ms of CPU time per input", () => {
	for (const input of [
		"key".repeat(10_000),
		`echo "${" ".repeat(30_000)}"`,
		`curl https://${"a".repeat(30_000)}`,
		`curl https://host${")".repeat(30_000)}x`,
		`curl ${" -u dummy".repeat(3334)} https://example.test/path`,
	]) {
		const start = process.cpuUsage();
		commandPreview(input, "bash");
		const { user, system } = process.cpuUsage(start);
		assert.ok(user + system < 20_000, `${user + system} µs`);
	}
});

function assertPreview(
	command: string,
	expected: string,
	name: Parameters<typeof commandPreview>[1] = "bash",
): void {
	const preview = commandPreview(command, name);
	assert.equal(preview, expected, command);
	assert.doesNotMatch(preview, /dummy/u);
	assert.equal(commandPreview(preview, name, "preview"), preview);
}
