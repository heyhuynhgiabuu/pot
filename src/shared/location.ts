// Pure owner location helpers (approximate city + ISO 3166-1 alpha-2 country): zero Node built-ins or third-party deps.

/** Optional approximate location saved by the owner in Settings -> General. */
export type OwnerLocation = { city?: string; country?: string };

/** Maximum character length (code points) allowed for the city field. */
export const MAX_LOCATION_CITY_CHARS = 80;

/** Closed list of all 249 official ISO 3166-1 alpha-2 country codes (excludes macroregions/placeholders). */
export const ISO_COUNTRY_CODES: readonly string[] = [
	"AD",
	"AE",
	"AF",
	"AG",
	"AI",
	"AL",
	"AM",
	"AO",
	"AQ",
	"AR",
	"AS",
	"AT",
	"AU",
	"AW",
	"AX",
	"AZ",
	"BA",
	"BB",
	"BD",
	"BE",
	"BF",
	"BG",
	"BH",
	"BI",
	"BJ",
	"BL",
	"BM",
	"BN",
	"BO",
	"BQ",
	"BR",
	"BS",
	"BT",
	"BV",
	"BW",
	"BY",
	"BZ",
	"CA",
	"CC",
	"CD",
	"CF",
	"CG",
	"CH",
	"CI",
	"CK",
	"CL",
	"CM",
	"CN",
	"CO",
	"CR",
	"CU",
	"CV",
	"CW",
	"CX",
	"CY",
	"CZ",
	"DE",
	"DJ",
	"DK",
	"DM",
	"DO",
	"DZ",
	"EC",
	"EE",
	"EG",
	"EH",
	"ER",
	"ES",
	"ET",
	"FI",
	"FJ",
	"FK",
	"FM",
	"FO",
	"FR",
	"GA",
	"GB",
	"GD",
	"GE",
	"GF",
	"GG",
	"GH",
	"GI",
	"GL",
	"GM",
	"GN",
	"GP",
	"GQ",
	"GR",
	"GS",
	"GT",
	"GU",
	"GW",
	"GY",
	"HK",
	"HM",
	"HN",
	"HR",
	"HT",
	"HU",
	"ID",
	"IE",
	"IL",
	"IM",
	"IN",
	"IO",
	"IQ",
	"IR",
	"IS",
	"IT",
	"JE",
	"JM",
	"JO",
	"JP",
	"KE",
	"KG",
	"KH",
	"KI",
	"KM",
	"KN",
	"KP",
	"KR",
	"KW",
	"KY",
	"KZ",
	"LA",
	"LB",
	"LC",
	"LI",
	"LK",
	"LR",
	"LS",
	"LT",
	"LU",
	"LV",
	"LY",
	"MA",
	"MC",
	"MD",
	"ME",
	"MF",
	"MG",
	"MH",
	"MK",
	"ML",
	"MM",
	"MN",
	"MO",
	"MP",
	"MQ",
	"MR",
	"MS",
	"MT",
	"MU",
	"MV",
	"MW",
	"MX",
	"MY",
	"MZ",
	"NA",
	"NC",
	"NE",
	"NF",
	"NG",
	"NI",
	"NL",
	"NO",
	"NP",
	"NR",
	"NU",
	"NZ",
	"OM",
	"PA",
	"PE",
	"PF",
	"PG",
	"PH",
	"PK",
	"PL",
	"PM",
	"PN",
	"PR",
	"PS",
	"PT",
	"PW",
	"PY",
	"QA",
	"RE",
	"RO",
	"RS",
	"RU",
	"RW",
	"SA",
	"SB",
	"SC",
	"SD",
	"SE",
	"SG",
	"SH",
	"SI",
	"SJ",
	"SK",
	"SL",
	"SM",
	"SN",
	"SO",
	"SR",
	"SS",
	"ST",
	"SV",
	"SX",
	"SY",
	"SZ",
	"TC",
	"TD",
	"TF",
	"TG",
	"TH",
	"TJ",
	"TK",
	"TL",
	"TM",
	"TN",
	"TO",
	"TR",
	"TT",
	"TV",
	"TW",
	"TZ",
	"UA",
	"UG",
	"UM",
	"US",
	"UY",
	"UZ",
	"VA",
	"VC",
	"VE",
	"VG",
	"VI",
	"VN",
	"VU",
	"WF",
	"WS",
	"YE",
	"YT",
	"ZA",
	"ZM",
	"ZW",
];

const ISO_COUNTRY_SET = new Set(ISO_COUNTRY_CODES);
const UNSAFE_CITY_RE = /[\p{Cc}\r\n\u2028\u2029[\]<>]/u;
const STRIP_CITY_RE = /[\p{Cc}\r\n\u2028\u2029[\]<>]/gu;
const SPACE_RUN_RE = /\s+/gu;

/** True when `code` is one of the 249 official uppercase ISO 3166-1 alpha-2 country codes. */
export function isIsoCountryCode(code: string): boolean {
	return typeof code === "string" && ISO_COUNTRY_SET.has(code);
}

/** Validate an owner-supplied city name against structural framing characters and length bounds. */
export function validateCity(
	raw: string,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
	if (typeof raw !== "string") return { ok: false, error: "City must be a string." };
	if (UNSAFE_CITY_RE.test(raw)) {
		return {
			ok: false,
			error: "City cannot include line breaks, brackets, or control characters.",
		};
	}
	const clean = raw.replace(SPACE_RUN_RE, " ").trim();
	if (!clean) return { ok: true, value: undefined };
	if (Array.from(clean).length > MAX_LOCATION_CITY_CHARS) {
		return {
			ok: false,
			error: `City must be at most ${MAX_LOCATION_CITY_CHARS} characters.`,
		};
	}
	return { ok: true, value: clean };
}

/** Defensively normalize a stored city string so control or bracket characters can never reach a prompt. */
export function cleanLocationCity(raw: string | undefined): string | undefined {
	if (typeof raw !== "string") return undefined;
	const stripped = raw.replace(STRIP_CITY_RE, " ").replace(SPACE_RUN_RE, " ").trim();
	if (!stripped) return undefined;
	return Array.from(stripped).slice(0, MAX_LOCATION_CITY_CHARS).join("").trim() || undefined;
}

/** Localized human name of an ISO 3166-1 alpha-2 country code (`Intl.DisplayNames` with code fallback). */
export function countryLabel(code: string, locale = "en"): string {
	const upper = code.trim().toUpperCase();
	if (!isIsoCountryCode(upper)) return code;
	try {
		const tag = locale === "vi" ? "vi-VN" : "en";
		const name = new Intl.DisplayNames([tag], { type: "region" }).of(upper);
		return name && name !== upper ? name : upper;
	} catch {
		return upper;
	}
}

/** Human display text for an `OwnerLocation`, or `undefined` when neither city nor country is set. */
export function formatOwnerLocation(
	location: OwnerLocation | undefined,
	locale = "en",
): string | undefined {
	if (!location) return undefined;
	const city = cleanLocationCity(location.city);
	const country =
		typeof location.country === "string" && isIsoCountryCode(location.country.toUpperCase())
			? countryLabel(location.country.toUpperCase(), locale)
			: undefined;
	const parts = [city, country].filter((part): part is string => Boolean(part));
	return parts.length > 0 ? parts.join(", ") : undefined;
}
