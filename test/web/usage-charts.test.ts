// Usage chart event handlers update the accessible summary and bounded SVG tooltip.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";

type Node = { type?: string; props?: Record<string, unknown> & { children?: unknown } };
function nodes(value: unknown): Node[] {
	if (Array.isArray(value)) return value.flatMap(nodes);
	if (!value || typeof value !== "object") return [];
	const node = value as Node;
	return [node, ...nodes(node.props?.children)];
}

test("chart keys and touch select days, announce every series and total, and clear on dismissal", async () => {
	const result = await build({
		stdin: {
			contents: `export { UsageCharts } from "./web/src/UsageCharts.tsx"; export { reset } from "hooks";`,
			resolveDir: process.cwd(),
			loader: "ts",
		},
		bundle: true,
		platform: "node",
		format: "cjs",
		jsx: "automatic",
		write: false,
		plugins: [
			{
				name: "chart-state",
				setup(build) {
					build.onResolve({ filter: /^react$/ }, (args) =>
						args.importer.endsWith("UsageCharts.tsx")
							? { path: "hooks", namespace: "hooks" }
							: undefined,
					);
					build.onResolve({ filter: /^hooks$/ }, () => ({ path: "hooks", namespace: "hooks" }));
					build.onLoad({ filter: /.*/, namespace: "hooks" }, () => ({
						contents: `let active; export const reset = () => { active = undefined }; export const useId = () => "chart-clip"; export const useState = () => [active, value => { active = value }];`,
					}));
				},
			},
		],
	});
	const module = { exports: {} };
	new Function("require", "module", "exports", result.outputFiles[0]?.text ?? "")(
		createRequire(import.meta.url),
		module,
		module.exports,
	);
	const chart = module.exports as { reset(): void; UsageCharts(props: unknown): unknown };
	chart.reset();
	const part = { cost: 0, tokens: 10 };
	const bySource = { chat: part, routine: part, room: part, helper: part, job: part };
	const report = {
		total: { cost: 0, tokens: 350 },
		today: "2026-11-22",
		days: Array.from({ length: 7 }, (_, i) => ({
			day: `2026-11-${16 + i}`,
			cost: 0,
			tokens: 50,
			bySource,
		})),
		bySource,
		byBot: [],
	};
	const render = () =>
		nodes(chart.UsageCharts({ report, split: "source", nameOf: (slug: string) => slug }));
	const live = () => render().find((node) => node.props?.["aria-live"] === "polite");
	assert.equal(live()?.type, "span");
	assert.equal(live()?.props?.children, "");
	const wrap = render().find((node) => node.props?.className === "usage-chart-wrap");
	assert.ok(wrap?.props);
	const key = (key: string) => {
		const current = render().find((node) => node.props?.className === "usage-chart-wrap");
		assert.ok(current?.props);
		(current.props.onKeyDown as (event: unknown) => void)({
			key,
			preventDefault() {},
			stopPropagation() {},
		});
	};
	key("ArrowRight");
	assert.equal(
		live()?.props?.children,
		"Nov 16. You: 10 tokens. Routines: 10 tokens. Group chats: 10 tokens. Bots asking bots: 10 tokens. Jobs: 10 tokens. Total: 50 tokens",
	);
	const hits = render().filter((node) => node.props?.className === "usage-hit");
	assert.deepEqual(
		hits.map((node) => [node.props?.x, node.props?.width]),
		[
			[0, 50],
			[50, 60],
			[110, 60],
			[170, 60],
			[230, 60],
			[290, 60],
			[350, 50],
		],
	);
	const last = hits[6];
	assert.ok(last?.props);
	(last.props.onClick as () => void)();
	assert.match(String(live()?.props?.children), /^Nov 22/);
	assert.ok(
		render().some((node) => node.type === "g" && node.props?.clipPath === "url(#chart-clip)"),
	);
	assert.ok(render().some((node) => node.type === "clipPath" && node.props?.id === "chart-clip"));
	key("Escape");
	assert.equal(live()?.props?.children, "");
	key("End");
	(wrap.props.onBlur as () => void)();
	assert.equal(live()?.props?.children, "");
	const empty = nodes(
		chart.UsageCharts({ report: { ...report, days: [] }, split: "source", nameOf: () => "" }),
	);
	assert.equal(empty.find((node) => node.props?.["aria-live"])?.props?.children, "");
});
