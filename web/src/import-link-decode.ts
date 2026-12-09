// Base64url decoding and validation for a `#t=` template import link (split from import-link.ts so bot-template.ts stays lazy).
import {
	readTemplate,
	TEMPLATE_MAX_BYTES,
	TEMPLATE_PROBLEM_TEXT,
	type TemplateProblem,
	type TemplateRead,
} from "./bot-template.ts";

/**
 * Cap on the payload as it arrives (base64url characters, = bytes × 4/3): ~90 KB, comfortably over the 64 KiB decoded
 * cap, so an honest 64 KiB template is never refused here for its encoding (plan check #2).
 */
export const IMPORT_ENCODED_MAX_CHARS = 90 * 1024;

function refuse(problem: TemplateProblem): TemplateRead {
	return { ok: false, problem, message: TEMPLATE_PROBLEM_TEXT[problem] };
}

/** base64url → bytes; throws on anything that is not base64 (the `atob` refusal is the caller's). */
function base64UrlBytes(encoded: string): Uint8Array {
	const base64 = encoded.replace(/-/gu, "+").replace(/_/gu, "/");
	const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

/**
 * A link's payload as something the dialog can show, or the plain reason it is not a template: the same sentences as a
 * chosen file. Too long to be one at all → "too big"; not base64, or not JSON → "isn't a Pi Bot template"; a version this
 * build does not know → "made by a newer version"; anything else the reader refuses → "damaged".
 */
export function readImportLink(encoded: string): TemplateRead {
	if (encoded.length > IMPORT_ENCODED_MAX_CHARS) return refuse("too-big");
	let bytes: Uint8Array;
	try {
		bytes = base64UrlBytes(encoded);
	} catch {
		return refuse("not-template");
	}
	if (bytes.length > TEMPLATE_MAX_BYTES) return refuse("too-big");
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return refuse("invalid");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return refuse("not-template");
	}
	return readTemplate(parsed);
}
