// M2.2 Markdown renderer (web/src/markdown.tsx: marked Lexer → React elements, lowlight highlighting). Node cannot run
// .tsx, so the component is bundled with esbuild (as render.test.ts does) and rendered to static markup: these tests
// look at what a browser would be given. Also covered: the safety rules (raw HTML is text, only http/https/mailto
// links, images are links) and batched per-render CPU scaling from 50 KB to 200 KB adversarial inputs.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { before } from "node:test";
import { build } from "esbuild";

const root = path.resolve(import.meta.dirname, "../..");

type Md = {
	render(text: string): string;
	safeHref(href: string, autolink?: boolean): string | undefined;
	split(text: string): string[];
	preloadHighlight(): Promise<void>;
	loadHighlight(): Promise<unknown>;
	setHighlightLoaderForTest(loader?: () => Promise<never>): void;
};
let md: Md;

before(async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-md-"));
	try {
		const outfile = path.join(dir, "md.cjs");
		await build({
			stdin: {
				contents: `
					import { renderToStaticMarkup } from "react-dom/server";
					import { createElement } from "react";
					import { Markdown, safeHref, splitMarkdown } from "./web/src/markdown.tsx";
					import { loadHighlight, preloadHighlight, setHighlightLoaderForTest } from "./web/src/Code.tsx";
					export const render = (text) => renderToStaticMarkup(createElement(Markdown, { text }));
					export { safeHref, preloadHighlight, loadHighlight, setHighlightLoaderForTest };
					export const split = splitMarkdown;
				`,
				resolveDir: root,
				loader: "ts",
				sourcefile: "md-entry.ts",
			},
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		md = createRequire(import.meta.url)(outfile) as Md;
		await md.preloadHighlight();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const html = (text: string): string => md.render(text);

test("markdown: paragraphs, line breaks, headings (shifted down: # is h3)", () => {
	assert.equal(html("one\ntwo\n\nthree"), '<div class="md"><p>one<br/>two</p><p>three</p></div>');
	assert.match(
		html("# Title\n## Sub\n###### six\nbody"),
		/<h3>Title<\/h3><h4>Sub<\/h4><h6>six<\/h6>/,
	);
	assert.match(html("#hashtag and ####### seven"), /<p>#hashtag and ####### seven<\/p>/);
	assert.equal(html("a\r\nb"), html("a\nb"), "CRLF is a newline");
	assert.equal(html(""), '<div class="md"></div>');
	assert.equal(html("\n\n  \n"), '<div class="md"></div>');
});

test("markdown: bold, italic, strikethrough, inline code; nested", () => {
	assert.match(
		html("**b** and *i* and __b2__ and _i2_ and ~~gone~~ and `c`"),
		/<strong>b<\/strong> and <em>i<\/em> and <strong>b2<\/strong> and <em>i2<\/em> and <del>gone<\/del> and <code>c<\/code>/,
	);
	assert.match(html("*a **b** c*"), /<em>a <strong>b<\/strong> c<\/em>/);
	assert.match(html("snake_case_name stays"), /<p>snake_case_name stays<\/p>/);
	assert.match(html("`a<b> &amp; c`"), /<code>a&lt;b&gt; &amp;amp; c<\/code>/, "code is verbatim");
});

test("markdown: unclosed markers stay literal (streaming partial text)", () => {
	const partial = html("typing **unclosed and `tick and [link](https://a.test");
	assert.doesNotMatch(partial, /<strong>|<em>/);
	assert.match(partial, /typing \*\*unclosed and `tick and \[link\]\(<a href="https:\/\/a\.test"/);
	assert.match(html("*never closed"), /<p>\*never closed<\/p>/);
	assert.match(html("[text](no close"), /<p>\[text\]\(no close<\/p>/);
});

test("markdown: an unclosed fence (streamed code) renders as a code block; known languages are highlighted", () => {
	const open = html("Here:\n\n```ts\nconst x: number = 1;\nlet y");
	assert.match(open, /<div class="code-block">/);
	assert.match(open, /<span>ts<\/span>/);
	assert.match(open, /<span class="hljs-keyword">const<\/span>/);
	assert.match(open, /let<\/span> y<\/code><\/pre>/);
	assert.match(html("```bash\necho hi # c\n```"), /<span class="hljs-comment"># c<\/span>/);
	assert.match(html('```sh\necho "hi"\n```'), /hljs-string/, "sh is an alias of bash");
	const unknown = html("```nosuchlang\n<b>kept</b>  x\n```");
	assert.match(
		unknown,
		/<code>&lt;b&gt;kept&lt;\/b&gt; {2}x<\/code>/,
		"unknown language: plain, escaped, spacing kept",
	);
	assert.doesNotMatch(unknown, /hljs-/);
	const markup = html("```html\n<script>alert(1)</script>\n```");
	assert.doesNotMatch(markup, /<script>/);
	assert.match(markup, /&lt;/);
	assert.match(html("```\nplain *no* **markup**\n```"), /plain \*no\* \*\*markup\*\*/);
	assert.match(html("~~~py\nprint(1)\n~~~"), /<span>py<\/span>/);
});

test("markdown: lists (bullets, numbered with start, nested, task items) and blockquotes", () => {
	assert.match(html("- one\n- two"), /<ul><li>one<\/li><li>two<\/li><\/ul>/);
	assert.match(html("3. three\n4. four"), /<ol start="3"><li>three<\/li><li>four<\/li><\/ol>/);
	assert.match(
		html("- a\n  - b\n  - c\n- d"),
		/<ul><li>a<ul><li>b<\/li><li>c<\/li><\/ul><\/li><li>d<\/li><\/ul>/,
	);
	const tasks = html("- [x] done\n- [ ] todo");
	assert.match(
		tasks,
		/<li class="task"><input type="checkbox" disabled="" readOnly="" checked=""\/>done<\/li>/,
	);
	assert.match(tasks, /<input type="checkbox" disabled="" readOnly=""\/>todo/);
	assert.match(
		html("> quoted **bold**\n> > deeper"),
		/<blockquote><p>quoted <strong>bold<\/strong><\/p><blockquote><p>deeper<\/p><\/blockquote><\/blockquote>/,
	);
	assert.match(html("> quoted"), /<blockquote><p>quoted<\/p><\/blockquote>/);
	assert.match(html("a\n\n---\n\nb"), /<hr\/>/);
});

test("markdown: tables (header, alignment, inline markup in cells)", () => {
	const table = html("| a | b |\n|---|--:|\n| 1 | **2** |\n| `x` | [l](https://e.x) |");
	assert.match(
		table,
		/<div class="table-wrap"><table><thead><tr><th class="align-left">a<\/th><th class="align-right">b<\/th><\/tr><\/thead>/,
	);
	assert.match(table, /<td class="align-right"><strong>2<\/strong><\/td>/);
	assert.match(table, /<td class="align-left"><code>x<\/code><\/td>/);
	assert.match(table, /<a href="https:\/\/e\.x"/);
	assert.doesNotMatch(html("| a | <script>x</script> |\n|---|---|\n| 1 | 2 |"), /<script>/);
});

test("markdown: links — only http, https and mailto get an href; everything else stays text", () => {
	const ok = html("[ok](https://example.com/x?a=1&b=2) [m](mailto:a@b.co) [h](http://h.example)");
	assert.match(
		ok,
		/<a href="https:\/\/example\.com\/x\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">ok<\/a>/,
	);
	assert.match(ok, /<a href="mailto:a@b\.co"/);
	assert.match(ok, /<a href="http:\/\/h\.example"/);
	const bad = html(
		"[a](javascript:alert(1)) [b](JaVaScRiPt:alert(2)) [c](data:text/html,x) [d](//evil.test) [e](/rel) [f](#frag) [g](java\tscript:x) [h](vbscript:x)",
	);
	assert.doesNotMatch(bad, /href=/i, "no link at all is made from an unsafe destination");
	assert.match(bad, /<p>a b c d e f \[g\]\(java\tscript:x\) h/, "the labels stay as text");
	assert.match(
		html("see https://example.org/y. and www.example.com"),
		/<a href="https:\/\/example\.org\/y" /,
	);
	assert.match(html("<https://auto.link/p>"), /<a href="https:\/\/auto\.link\/p"/);
	assert.match(html("[nested [link](https://a.b)](https://c.d)"), /<a href="https:\/\/c\.d"/);
	// Escapes survive: `&amp;` inside a destination is decoded once.
	assert.match(html("[q](https://a.b/?x=1&amp;y=2)"), /href="https:\/\/a\.b\/\?x=1&amp;y=2"/);
	for (const url of ["https://a.b", "http://a.b/c", "mailto:a@b.co", "HTTPS://A.B"])
		assert.ok(md.safeHref(url), url);
	for (const url of [
		"",
		"javascript:x",
		"data:text/html,x",
		"ftp://a.b",
		"https://a b",
		"https://a\nb",
		" ",
		"https:",
		"/x",
		`https://a.b/${"x".repeat(3000)}`,
	]) {
		assert.equal(md.safeHref(url), undefined, JSON.stringify(url));
	}
});

test("markdown: images are never loaded: a link named by the alt text (or nothing at all when the URL is unsafe)", () => {
	const image = html(
		"![a cat](https://img.example/cat.png) and ![x](javascript:alert(1)) and ![](data:image/png;base64,AAAA)",
	);
	assert.doesNotMatch(image, /<img/i);
	assert.match(image, /<a href="https:\/\/img\.example\/cat\.png"[^>]*>a cat<\/a>/);
	assert.doesNotMatch(image, /href="(javascript|data):/i);
	assert.match(image, /and x and/, "an unsafe image shows its alt text only");
	assert.doesNotMatch(html("[![badge](https://b.example/b.svg)](https://t.example)"), /<img/i);
});

test("markdown: raw HTML (block and inline) is shown as text, never as markup", () => {
	const raw = html(
		"<img src=x onerror=alert(3)> <script>alert(4)</script> <b>bold?</b>\n\n<div onclick=x>block</div>\n\n<!-- hidden? -->",
	);
	assert.doesNotMatch(raw, /<img|<script|<b>|<div onclick|<!--/i);
	assert.match(
		raw,
		/&lt;img src=x onerror=alert\(3\)&gt; &lt;script&gt;alert\(4\)&lt;\/script&gt; &lt;b&gt;bold\?&lt;\/b&gt;/,
	);
	assert.match(raw, /&lt;div onclick=x&gt;block&lt;\/div&gt;/);
	assert.match(raw, /&lt;!-- hidden\? --&gt;/);
	assert.match(
		html('<a href="javascript:alert(1)">x</a>'),
		/&lt;a href=&quot;javascript:alert\(1\)&quot;&gt;x&lt;\/a&gt;/,
	);
	assert.doesNotMatch(html("<iframe src=//evil></iframe>"), /<iframe/);
});

test("markdown: character references are decoded once, never into markup", () => {
	assert.match(
		html("a &amp; b &copy; &#169; &#x41; &lt;b&gt;"),
		/<p>a &amp; b © © A &lt;b&gt;<\/p>/,
	);
	assert.match(html("&#38;copy;"), /&amp;copy;/, "a decoded reference is not decoded again");
	assert.doesNotMatch(html("&lt;script&gt;alert(1)&lt;/script&gt;"), /<script>/);
	assert.match(html("&notareal; &#0; &#xD800;"), /&amp;notareal; \ufffd \ufffd/);
	// Object.prototype member names are not references (they used to decode to the function's source text).
	assert.match(html("&constructor; &toString;"), /<p>&amp;constructor; &amp;toString;<\/p>/);
});

test("markdown: fence labels that name Object.prototype members are plain code, not a crash", () => {
	for (const label of ["constructor", "__proto__", "Constructor", "toString", "hasOwnProperty"]) {
		const out = html(`\`\`\`${label}\nx = 1\n\`\`\``);
		assert.match(out, /<pre/, label);
		assert.match(out, /x = 1/, label);
	}
});

test("markdown: blocks are split so a streaming message re-renders only its last block", () => {
	const blocks = md.split("# T\n\npara one\nline\n\n- a\n- b\n\n```js\ncode\n```\n\nlast");
	assert.equal(blocks.length, 5);
	assert.deepEqual(md.split("abc\n\ndef").length, 2);
	// Reference-style links still resolve through their definition.
	assert.match(
		html("see [ref][r]\n\n[r]: https://ref.example/x"),
		/<a href="https:\/\/ref\.example\/x"/,
	);
	assert.doesNotMatch(
		html("[r]: https://ref.example/x"),
		/ref\.example/,
		"a definition alone shows nothing",
	);
});

test("markdown: never throws on odd input, and every href and tag it emits is safe (seeded fuzz)", () => {
	let seed = 12345;
	const random = () => {
		seed = (seed * 1664525 + 1013904223) >>> 0;
		return seed / 0x100000000;
	};
	const pieces = [
		"*",
		"**",
		"***",
		"_",
		"__",
		"`",
		"``",
		"```",
		"~~~",
		"[",
		"]",
		"(",
		")",
		"](",
		"![",
		"\n",
		"\n\n",
		" ",
		"  ",
		"\t",
		">",
		"> ",
		"- ",
		"1. ",
		"# ",
		"|",
		"|---|",
		"\\",
		"<",
		">",
		"&",
		"&amp;",
		'"',
		"http://",
		"https://a.b",
		"mailto:x@y.z",
		"javascript:",
		"<script>",
		"<img src=x onerror=1>",
		"a",
		"b",
		"snake_case",
		"日本",
		"\u0000",
		"\r\n",
		"\u2028",
		"😀",
		"x".repeat(50),
	];
	const allowedTags = new Set([
		"div",
		"p",
		"br",
		"hr",
		"h3",
		"h4",
		"h5",
		"h6",
		"strong",
		"em",
		"del",
		"code",
		"pre",
		"a",
		"ul",
		"ol",
		"li",
		"blockquote",
		"table",
		"thead",
		"tbody",
		"tr",
		"th",
		"td",
		"span",
		"button",
		"input",
		// the code block's Copy button carries an inline SVG icon (web/src/icons.tsx)
		"svg",
		"path",
	]);
	for (let round = 0; round < 1500; round++) {
		let text = "";
		const count = Math.floor(random() * 60);
		for (let i = 0; i < count; i++) text += pieces[Math.floor(random() * pieces.length)];
		let out = "";
		assert.doesNotThrow(() => {
			out = html(text);
		}, JSON.stringify(text));
		for (const match of out.matchAll(/href="([^"]*)"/g)) {
			const href = (match[1] ?? "").replaceAll("&amp;", "&");
			assert.ok(md.safeHref(href), `unsafe href ${href} from ${JSON.stringify(text)}`);
		}
		for (const match of out.matchAll(/<\/?([a-zA-Z0-9]+)/g)) {
			assert.ok(allowedTags.has(match[1] ?? ""), `tag <${match[1]}> from ${JSON.stringify(text)}`);
		}
		assert.doesNotMatch(out, /<(script|img|iframe)/i, JSON.stringify(text));
	}
	for (const text of [
		"\ud800",
		"\udc00x",
		"*".repeat(5000),
		"`".repeat(5000),
		"[".repeat(5000),
		"(".repeat(5000),
		"",
	]) {
		assert.doesNotThrow(() => html(text));
	}
});

test("markdown: batched adversarial renders scale near-linearly from 50 KB to 200 KB", () => {
	const adversarialInputs = (size: number): Record<string, string> => {
		const repeat = (unit: string) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
		return {
			"plain prose": repeat("The quick brown fox jumps over the lazy dog. "),
			"unclosed stars": repeat("*a "),
			"unclosed double stars": repeat("**a "),
			"unclosed underscores": repeat("_a "),
			"opener then no closer": `*${repeat("a b ")}`,
			"star runs": "*".repeat(size),
			"backtick runs of growing length": repeat(
				`${Array.from({ length: 100 }, (_, i) => "`".repeat(i + 1)).join(" a ")} a `,
			),
			"unclosed backticks": repeat("`a "),
			"open brackets": "[".repeat(size),
			"bracket text, no url": repeat("[a]("),
			"link openers without closers": repeat("[a](b"),
			"bare scheme repeated": repeat("http://"),
			"https repeated no spaces": repeat("https://a.b"),
			"mailto repeated": repeat("mailto:"),
			"unclosed fences": repeat("```a\n"),
			"fences of two kinds": repeat("```a\n~~~b\n"),
			"one huge code block": `\`\`\`js\n${repeat("const a = 1; // x\n")}\n\`\`\``,
			"nested quotes": repeat(">>>>>>>>>>>>>>>>>>>> x\n"),
			"nested list indent": repeat("- a\n  - b\n    - c\n      - d\n"),
			"many list items": repeat("- item\n"),
			"many ordered": repeat("1. item\n"),
			"many paragraphs": repeat("para\n\n"),
			headings: repeat("# h\n"),
			"table rows": `| a | b |\n|---|---|\n${repeat("| 1 | 2 |\n")}`,
			"mixed marker soup": repeat("*a* _b_ `c` [d](https://e.f) **g** ~h~ "),
			"whitespace run": `# ${" ".repeat(size)}x`,
			escaped: repeat("\\*"),
			"long single word": "a".repeat(size),
		};
	};
	const smallInputs = adversarialInputs(50_000);
	const largeInputs = adversarialInputs(200_000);
	for (const [name, text] of Object.entries(largeInputs)) {
		const small = smallInputs[name];
		const measure = (input: string) => {
			html(input);
			let best = Number.POSITIVE_INFINITY;
			for (let run = 0; run < 2; run++) {
				// Batching reduces timer noise; thread CPU excludes descheduling and other worker threads.
				const started = process.threadCpuUsage();
				let count = 0;
				let ms = 0;
				do {
					html(input);
					count++;
					const { user, system } = process.threadCpuUsage(started);
					ms = (user + system) / 1000;
					if (count === 1) {
						assert.ok(ms <= 10_000, `${name}: ${ms.toFixed(1)} CPU ms exceeds 10 s hang guard`);
					}
				} while (ms < 50 && count < 1000);
				best = Math.min(best, ms / count);
			}
			return best;
		};
		const smallMs = measure(small);
		const largeMs = measure(text);
		// Skip only when the minimum batched average for a single 200 KB render is below 1 CPU ms.
		if (largeMs >= 1 && largeMs > smallMs * 8) {
			// Retry both sizes so transient GC or runner pauses do not fail the scaling check.
			const retrySmallMs = measure(small);
			const retryLargeMs = measure(text);
			const describe = (smallMs: number, largeMs: number) =>
				`${largeMs.toFixed(1)} CPU ms at 200 KB / ${smallMs.toFixed(1)} CPU ms at 50 KB = ${(largeMs / smallMs).toFixed(2)}x`;
			assert.ok(
				retryLargeMs <= retrySmallMs * 8,
				`${name}: first ${describe(smallMs, largeMs)}; retry ${describe(retrySmallMs, retryLargeMs)} exceeds 8x scaling limit`,
			);
		}
	}
});

test("highlight lazy-load failure degrades to plain code inside <pre> without breaking markdown and clears cache for retry", async () => {
	try {
		let attempts = 0;
		md.setHighlightLoaderForTest(() => {
			attempts++;
			return Promise.reject(new Error("chunk 404"));
		});
		const failed = await md.loadHighlight();
		assert.equal(failed, undefined, "failed import resolves to undefined without throwing");
		assert.equal(attempts, 1);

		const plain = html("Intro **bold**\n\n```ts\nconst x = 1;\n```\n\nOutro");
		assert.doesNotMatch(plain, /md-plain/, "surrounding markdown stays formatted");
		assert.match(plain, /<p>Intro <strong>bold<\/strong><\/p>/);
		assert.match(plain, /<p>Outro<\/p>/);
		assert.match(plain, /<pre class="hljs"><code>const x = 1;<\/code><\/pre>/);

		// A second attempt is not latched to the earlier failure and retries the loader.
		const failedAgain = await md.loadHighlight();
		assert.equal(failedAgain, undefined);
		assert.equal(attempts, 2, "highlightPromise was cleared so a later attempt retried");
	} finally {
		md.setHighlightLoaderForTest(undefined);
		await md.preloadHighlight();
	}
	const recovered = html("```ts\nconst x = 1;\n```");
	assert.match(recovered, /<span class="hljs-keyword">const<\/span>/);
});
