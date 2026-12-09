// Jobs Slice 1: owner-set responsibility, validation and a deterministic baseline prompt section.
// Tagged sections: pi-durable dist/harness/define.d.ts:9.
import { defineExtension, section } from "@earendil-works/pi-durable";
import { BOT_ROLE_MAX, botForConversation } from "./bots.ts";
import { oneLine } from "./text.ts";

/** The owner's standing goal and boundaries, never an approval grant. */
export type BotResponsibility = {
	goal: string;
	successCheck?: string;
	mayDo?: string;
	mustAsk?: string;
};

/** Reject malformed responsibility settings and return trimmed fields. */
export function parseResponsibility(value: unknown): BotResponsibility {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Responsibility must be an object.");
	const fields = ["goal", "successCheck", "mayDo", "mustAsk"] as const;
	for (const key of Object.keys(value))
		if (!fields.some((field) => field === key))
			throw new Error(`Unknown responsibility field: ${key}`);
	const result: BotResponsibility = { goal: "" };
	let total = 0;
	for (const field of fields) {
		const text = (value as Record<string, unknown>)[field];
		if (text === undefined && field !== "goal") continue;
		if (typeof text !== "string") throw new Error(`Responsibility ${field} must be text.`);
		// Format characters (zero-width spaces, tags, soft hyphens) never reach the prompt: the stored text is the
		// visible text (the render pass would clean them anyway; cleaning here keeps the record itself honest).
		const trimmed = text.replace(/\p{Cf}/gu, "").trim();
		if (trimmed.length > 1000)
			throw new Error("Each responsibility field is at most 1000 characters.");
		if (field !== "goal" && trimmed === "") continue;
		result[field] = trimmed;
		total += trimmed.length;
	}
	if (!result.goal) throw new Error("Responsibility needs a goal.");
	if (total > BOT_ROLE_MAX)
		throw new Error(`Responsibility is at most ${BOT_ROLE_MAX} characters in total.`);
	return result;
}

/** Render only committed owner settings, with no clock or run state. */
export const Responsibility = defineExtension({
	name: "responsibility",
	sections: [
		section(
			"responsibility",
			async (input) => {
				const value = (await botForConversation(input.read, input.conversationId))?.responsibility;
				if (!value) return undefined;
				const clean = (text: string): string =>
					text
						.split(/\r?\n|[\u2028\u2029]/u)
						.map((line) => oneLine(line, 1000))
						.join("\n");
				return [
					`Goal: ${clean(value.goal)}`,
					...(value.successCheck ? [`How to check it is done: ${clean(value.successCheck)}`] : []),
					...(value.mayDo ? [`Allowed on its own: ${clean(value.mayDo)}`] : []),
					...(value.mustAsk ? [`Always ask first: ${clean(value.mustAsk)}`] : []),
					"App-enforced approval gates always apply regardless of what is allowed here.",
				].join("\n");
			},
			{ tag: true },
		),
	],
});
