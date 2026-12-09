// Vault V2 private card and contact fields, with write-boundary validation.
//
// Lives in `src/shared/` (code shared by the server and the browser bundle): this module must import nothing outside
// `src/shared/` and nothing from `node:*` — `npm run check` enforces both.
import { cleanText, MAX_HINTS_CHARS, VaultInputError } from "./vault-login-input.ts";

/** Card fields accepted on creation. */
export const CARD_FIELDS = [
	"number",
	"expiry",
	"securityCode",
	"name",
	"nickname",
	"billingAddress",
	"hints",
] as const;

/** Contact fields accepted on creation. */
export const CONTACT_FIELDS = [
	"fullName",
	"address1",
	"address2",
	"city",
	"state",
	"zip",
	"country",
	"phones",
	"emails",
	"label",
	"hints",
] as const;

/** Private, persisted card fields. */
export type CardFields = Record<(typeof CARD_FIELDS)[number], string>;

/** Private, persisted contact fields. */
export type ContactFields = Record<
	Exclude<(typeof CONTACT_FIELDS)[number], "phones" | "emails">,
	string
> & {
	phones: string[];
	emails: string[];
};

/** Validate and normalize a manually entered card. */
export function cleanCard(input: Partial<Record<keyof CardFields, unknown>>): CardFields {
	const number = cleanText(input.number, "the card number").replace(/[\s-]/g, "");
	if (!/^\d{12,19}$/.test(number))
		throw new VaultInputError("the card number must contain 12 to 19 digits");
	const expiry = /^(0?[1-9]|1[0-2])\s*\/\s*(\d{2}|\d{4})$/.exec(
		cleanText(input.expiry, "the expiry"),
	);
	const month = expiry?.[1];
	const year = expiry?.[2];
	if (month === undefined || year === undefined)
		throw new VaultInputError("enter the expiry as MM/YY or MM/YYYY");
	const securityCode = cleanText(input.securityCode, "the security code");
	if (securityCode && !/^\d{3,4}$/.test(securityCode))
		throw new VaultInputError("the security code must be 3 or 4 digits");
	const nickname = cleanText(input.nickname, "the nickname");
	const digits = nickname.replace(/\D/g, "");
	if (digits.includes(number) || (securityCode && digits.includes(securityCode)))
		throw new VaultInputError("choose a nickname without the card number or security code");
	if (/\d{8}/.test(nickname))
		throw new VaultInputError("choose a nickname without 8 or more digits in a row");
	return {
		number,
		expiry: `${month.padStart(2, "0")}/${year}`,
		securityCode,
		name: cleanText(input.name, "the name on the card"),
		nickname,
		billingAddress: cleanText(input.billingAddress, "the billing address", MAX_HINTS_CHARS),
		hints: cleanText(input.hints, "the hints", MAX_HINTS_CHARS),
	};
}

/** Validate a contact with optional address lines and multiple phones or emails. */
export function cleanContact(input: Partial<Record<keyof ContactFields, unknown>>): ContactFields {
	const fullName = cleanText(input.fullName, "the full name");
	if (!fullName) throw new VaultInputError("the full name cannot be empty");
	return {
		fullName,
		address1: cleanText(input.address1, "the first address line"),
		address2: cleanText(input.address2, "the second address line"),
		city: cleanText(input.city, "the city"),
		state: cleanText(input.state, "the state or region"),
		zip: cleanText(input.zip, "the postal code"),
		country: cleanText(input.country, "the country"),
		phones: cleanList(input.phones, "phone numbers"),
		emails: cleanList(input.emails, "email addresses"),
		label: cleanText(input.label, "the label"),
		hints: cleanText(input.hints, "the hints", MAX_HINTS_CHARS),
	};
}

function cleanList(value: unknown, what: string): string[] {
	if (value === undefined) return [];
	if (
		!Array.isArray(value) ||
		value.length > 10 ||
		value.some((entry) => typeof entry !== "string")
	)
		throw new VaultInputError(`enter at most 10 ${what} as text`);
	return value.map((entry) => cleanText(entry, what)).filter(Boolean);
}
