// Markdown for model output: marked's Lexer → React elements, never HTML. Approach from earendil-works/pi
// `apps/p2/src/web/Markdown.tsx` (block-wise memoisation so a streaming message re-parses only its last block;
// character references decoded without a document), adapted for pi-bot:
//  - raw HTML (block or inline) is shown as text, with no tag whitelist;
//  - links only for http/https/mailto (`safeHref`), opened in a new tab with `noopener noreferrer`; images become links;
//  - no `style` attributes (CSP `style-src 'self'`) and no raw-HTML escape hatch anywhere (the browser UI sources are scanned for one);
//  - a fixed set of plain elements (no component map); headings are shifted down two levels (h1 → h3) because the
//    answer is page text, not a document.
// Every string reaches the DOM as a React text child or an attribute value (both escaped). A partial message (unclosed
// fence, emphasis or link) is valid input: marked closes what it can and leaves the rest literal.
import { Lexer, type Token, type Tokens } from "marked";
import { Component, Fragment, memo, type ReactNode, useMemo } from "react";
import { CodeBlock } from "./Code.tsx";
import { MentionText } from "./Mentions.tsx";

// GitHub-flavoured (tables, strikethrough, task lists, autolinks); a single newline inside a paragraph is a line break.
const options = { gfm: true, breaks: true };

/** Named character references marked leaves encoded (numeric ones it decodes itself). */
const NAMED: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: "\u00a0",
	copy: "©",
	reg: "®",
	trade: "™",
	hellip: "…",
	mdash: "—",
	ndash: "–",
	lsquo: "‘",
	rsquo: "’",
	ldquo: "“",
	rdquo: "”",
	laquo: "«",
	raquo: "»",
	times: "×",
	divide: "÷",
	deg: "°",
	plusmn: "±",
	middot: "·",
	bull: "•",
	larr: "←",
	rarr: "→",
	uarr: "↑",
	darr: "↓",
	harr: "↔",
	le: "≤",
	ge: "≥",
	ne: "≠",
	infin: "∞",
	minus: "−",
	euro: "€",
	pound: "£",
	yen: "¥",
	cent: "¢",
	sect: "§",
	para: "¶",
	check: "✓",
};

/** Text with character references decoded in one pass (a decoded `&#38;copy;` stays `&copy;`); unknown names stay. */
function entities(text: string): string {
	if (!text.includes("&")) return text;
	return text.replace(
		/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/g,
		(reference, decimal, hex, name) => {
			if (decimal !== undefined || hex !== undefined) {
				const code = decimal !== undefined ? Number(decimal) : Number.parseInt(hex, 16);
				return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
					? "\ufffd"
					: String.fromCodePoint(code);
			}
			return Object.hasOwn(NAMED, name) ? (NAMED[name] ?? reference) : reference;
		},
	);
}

const MAX_URL_CHARS = 2048;

/**
 * The URL when it is an absolute http, https or mailto URL, else undefined (allow-list: `javascript:`, `data:`,
 * relative paths, whitespace/control characters inside the URL are all refused). Autolinks are literal; a written
 * destination may contain character references (`&amp;` in a query).
 */
export function safeHref(href: string, autolink?: boolean): string | undefined {
	const target = (autolink ? href : entities(href)).trim();
	if (target.length === 0 || target.length > MAX_URL_CHARS) return undefined;
	for (let i = 0; i < target.length; i++) {
		const c = target.charCodeAt(i);
		if (c <= 0x20 || (c >= 0x7f && c <= 0x9f)) return undefined;
	}
	if (!/^(?:https?:\/\/|mailto:)/i.test(target)) return undefined;
	try {
		const protocol = new URL(target).protocol;
		return protocol === "http:" || protocol === "https:" || protocol === "mailto:"
			? target
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * A leaf text token's text. marked decodes numeric references but not named ones; decoding its source instead keeps a
 * reference from being decoded twice. Anything else marked changed keeps marked's text.
 */
function leafText(token: Tokens.Text | Tokens.Generic): string {
	const raw = String(token.raw);
	const text = String(token.text);
	return raw === text ||
		raw.replace(/&#(?:\d{1,7}|[xX][0-9a-fA-F]{1,6});/g, (reference) => entities(reference)) === text
		? entities(raw)
		: entities(text);
}

function inlineToken(token: Token, key: string, inLink = false): ReactNode {
	switch (token.type) {
		case "text":
			return token.tokens ? (
				<Fragment key={key}>{inline(token.tokens, key, inLink)}</Fragment>
			) : (
				<MentionText key={key} text={token.escaped ? token.text : leafText(token)} />
			);
		case "checkbox":
			return <input key={key} type="checkbox" checked={Boolean(token.checked)} disabled readOnly />;
		case "escape":
			return <Fragment key={key}>{token.text}</Fragment>;
		case "strong":
			return <strong key={key}>{inline(token.tokens, key, inLink)}</strong>;
		case "em":
			return <em key={key}>{inline(token.tokens, key, inLink)}</em>;
		case "del":
			return <del key={key}>{inline(token.tokens, key, inLink)}</del>;
		case "codespan":
			return <code key={key}>{token.text}</code>;
		case "br":
			return <br key={key} />;
		case "link": {
			// Footnotes are not supported: `[^1]` stays as written.
			if (/^\[\^[^\]]+\]$/.test(token.raw)) return <Fragment key={key}>{token.raw}</Fragment>;
			const href = inLink ? undefined : safeHref(token.href, token.autolink);
			const children = inline(token.tokens, key, true);
			return href ? (
				<a
					key={key}
					href={href}
					title={token.title ?? undefined}
					target="_blank"
					rel="noopener noreferrer"
				>
					{children}
				</a>
			) : (
				<Fragment key={key}>{children}</Fragment>
			);
		}
		case "image": {
			// Images are never loaded: a link to them, named by their description (inside a link: just the label).
			const href = inLink ? undefined : safeHref(token.href);
			const label = entities(token.text || token.href);
			return href ? (
				<a
					key={key}
					href={href}
					title={token.title ?? undefined}
					target="_blank"
					rel="noopener noreferrer"
				>
					{label}
				</a>
			) : (
				<Fragment key={key}>{label}</Fragment>
			);
		}
		default:
			// Raw HTML (token.type "html") and anything unknown: shown as written.
			return <Fragment key={key}>{token.raw}</Fragment>;
	}
}

function inline(tokens: readonly Token[] | undefined, key: string, inLink = false): ReactNode[] {
	return (tokens ?? []).map((token, index) => inlineToken(token, `${key}-${index}`, inLink));
}

function listItem(item: Tokens.ListItem, key: string): ReactNode {
	return (
		<li key={key} className={item.task ? "task" : undefined}>
			{item.tokens.map((child, index) => {
				const id = `${key}-${index}`;
				// A tight item's text is inline; nested blocks (lists, code, paragraphs of loose items) follow it.
				if (child.type === "text" || child.type === "checkbox") return inlineToken(child, id);
				return block(child, id);
			})}
		</li>
	);
}

function block(token: Token, key: string): ReactNode {
	switch (token.type) {
		case "space":
			return null;
		case "def":
			// Link definitions are hidden; footnote definitions stay as written.
			return String(token.tag).startsWith("^") ? <p key={key}>{token.raw.trimEnd()}</p> : null;
		case "heading": {
			const Tag = `h${Math.min(token.depth + 2, 6)}` as "h3" | "h4" | "h5" | "h6";
			return <Tag key={key}>{inline(token.tokens, key)}</Tag>;
		}
		case "paragraph":
		case "text":
			return <p key={key}>{token.tokens ? inline(token.tokens, key) : entities(token.text)}</p>;
		case "code":
			return (
				<CodeBlock key={key} code={token.text} language={token.lang?.split(/\s/)[0] || undefined} />
			);
		case "blockquote":
			return (
				<blockquote key={key}>
					{(token as Tokens.Blockquote).tokens.map((child, index) =>
						block(child, `${key}-${index}`),
					)}
				</blockquote>
			);
		case "hr":
			return <hr key={key} />;
		case "list": {
			const items = (token.items as Tokens.ListItem[]).map((item, index) =>
				listItem(item, `${key}-${index}`),
			);
			if (!token.ordered) return <ul key={key}>{items}</ul>;
			const start = typeof token.start === "number" ? token.start : 1;
			return (
				<ol key={key} start={start === 1 ? undefined : start}>
					{items}
				</ol>
			);
		}
		case "table": {
			const table = token as Tokens.Table;
			const align = (cell: Tokens.TableCell) => `align-${cell.align ?? "left"}`;
			return (
				<div key={key} className="table-wrap">
					<table>
						<thead>
							<tr>
								{table.header.map((cell, index) => (
									// biome-ignore lint/suspicious/noArrayIndexKey: a static tree, never reordered
									<th key={index} className={align(cell)}>
										{inline(cell.tokens, `${key}-h${index}`)}
									</th>
								))}
							</tr>
						</thead>
						<tbody>
							{table.rows.map((row, rowIndex) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: a static tree, never reordered
								<tr key={rowIndex}>
									{row.map((cell, cellIndex) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: a static tree, never reordered
										<td key={cellIndex} className={align(cell)}>
											{inline(cell.tokens, `${key}-${rowIndex}-${cellIndex}`)}
										</td>
									))}
								</tr>
							))}
						</tbody>
					</table>
				</div>
			);
		}
		default:
			// "html" blocks and anything else: the source text, line by line.
			return (
				<p key={key}>
					{String(token.raw)
						.trimEnd()
						.split("\n")
						.map((line, index) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: lines of one block never move
							<Fragment key={index}>
								{index > 0 ? <br /> : null}
								{line}
							</Fragment>
						))}
				</p>
			);
	}
}

/**
 * One top-level block with the link definitions it may reference, parsed and rendered only when that source changes:
 * while a message streams, only its last block does.
 */
const MarkdownBlock = memo(function MarkdownBlock({ source }: { source: string }) {
	return Lexer.lex(source, options).map((token, index) => block(token, `b${index}`));
});

/**
 * The sources of a message's top-level blocks. Only block boundaries are found here (marked's inline pass, the costly
 * part, runs per block); link definitions are appended to blocks that may reference them.
 */
export function splitMarkdown(text: string): string[] {
	const tokens = new Lexer(options).blockTokens(text.replace(/\r\n?/g, "\n"), []);
	const references = (token: Token) => token.type === "def" && !String(token.tag).startsWith("^");
	const definitions = tokens
		.filter(references)
		.map((token) => token.raw.trimEnd())
		.join("\n");
	return tokens
		.filter((token) => token.type !== "space" && !references(token))
		.map((token) =>
			definitions && token.raw.includes("[") ? `${token.raw}\n\n${definitions}` : token.raw,
		);
}

/**
 * A render error in one message (e.g. marked/React running out of stack on pathologically nested model output) must not
 * unmount the whole app: that message falls back to its plain text.
 */
class PlainOnError extends Component<{ text: string; children: ReactNode }, { failed: boolean }> {
	override state = { failed: false };
	static getDerivedStateFromError(): { failed: boolean } {
		return { failed: true };
	}
	override componentDidUpdate(previous: { text: string }): void {
		if (this.state.failed && previous.text !== this.props.text) this.setState({ failed: false });
	}
	override render(): ReactNode {
		return this.state.failed ? (
			<div className="md md-plain">{this.props.text}</div>
		) : (
			this.props.children
		);
	}
}

/** Markdown text as React elements inside `<div class="md">`. Safe for any input, partial (streaming) text included. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
	return (
		<PlainOnError text={text}>
			<MarkdownBlocks text={text} />
		</PlainOnError>
	);
});

function MarkdownBlocks({ text }: { text: string }) {
	const blocks = useMemo(() => splitMarkdown(text), [text]);
	return (
		<div className="md">
			{blocks.map((source, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: blocks only grow at the end while a message streams
				<MarkdownBlock key={index} source={source} />
			))}
		</div>
	);
}
