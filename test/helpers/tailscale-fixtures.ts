// `tailscale status --json` and `tailscale serve status --json` fixtures for test/tailscale.test.ts, one pair per state
// of docs/secure-access-design.md §1. Shapes follow ipn/ipnstate/api.go and ipn/serve.go; the fields the module does not
// read (sign-in names, peers, a sign-in URL) are there so the tests prove they are dropped.
import type { TailscaleStatus } from "../../src/core/tailscale.ts";

export const NAME = "pi-box.tail1234.ts.net";
export const HOST = `${NAME}:443`;
export const OURS = "http://127.0.0.1:8787";

const status = (fields: Partial<TailscaleStatus> = {}): TailscaleStatus => ({
	Version: "1.80.0",
	BackendState: "Running",
	CertDomains: ["tail1234.ts.net"],
	Self: { DNSName: `${NAME}.` },
	CurrentTailnet: { MagicDNSEnabled: true },
	...fields,
});

/** The sensitive rest of a real `status --json`; it must never reach a caller. */
export const PRIVATE = {
	MagicDNSSuffix: "tail1234.ts.net",
	AuthURL: "https://login.tailscale.com/a/secret-login-code",
	User: { "123456": { LoginName: "owner@example.com", DisplayName: "Owner" } },
	Peer: {
		"987654": {
			HostName: "laptop",
			DNSName: "laptop.tail1234.ts.net.",
			TailscaleIPs: ["100.64.0.2"],
		},
	},
};

export const RUNNING = status();
export const SIGNED_OUT = status({
	BackendState: "NeedsLogin",
	CertDomains: [],
	CurrentTailnet: { MagicDNSEnabled: false },
});
export const NO_STATE = status({ BackendState: "NoState" });
export const NEEDS_APPROVAL = status({ BackendState: "NeedsMachineAuth" });
export const PAUSED = status({ BackendState: "Stopped" });
export const STARTING = status({ BackendState: "Starting" });
export const TOO_OLD = status({ Version: "1.51.1" });
export const VERSION_1_9_3 = status({ Version: "1.9.3" });
export const VERSION_1_100 = status({ Version: "1.100.0" });
export const VERSION_1_52 = status({ Version: "1.52.0" });
export const DEV_VERSION = status({ Version: "1.81.0-t1a2b3c4d5" });
export const HTTPS_OFF = status({ CertDomains: [] });
export const MAGIC_DNS_OFF = status({ CurrentTailnet: { MagicDNSEnabled: false } });
export const UNKNOWN_STATE = status({ BackendState: "Bogus" });

type Handler = { Proxy?: string; Text?: string };
type Web = Record<string, { Handlers: Record<string, Handler> }>;
const serve = (web: Web = {}, allowFunnel: Record<string, boolean> = {}) => ({
	TCP: { "443": { HTTPS: true } },
	Web: web,
	AllowFunnel: allowFunnel,
});
const proxy = (target: string) => ({ Handlers: { "/": { Proxy: target } } });

export const OFF = {};
export const ON = serve({ [HOST]: proxy(OURS) }, { [HOST]: false });
export const EXPOSED = serve({ [HOST]: proxy(OURS) }, { [HOST]: true });
export const OTHER_APP = serve({ [HOST]: proxy("http://127.0.0.1:3000") });
/** pi-bot's own handler from a run on another port: not ours for this port, so reported as taken. */
export const OTHER_PORT = serve({ [HOST]: proxy("http://127.0.0.1:9000") });
export const OTHER_HOST = serve({ "laptop.tail1234.ts.net:443": proxy("http://127.0.0.1:3000") });
export const UPPER_CASE_KEY = serve({ [HOST.toUpperCase()]: proxy(OURS) });
export const HANDLER_WITHOUT_TCP = { Web: { [HOST]: proxy(OURS) }, AllowFunnel: {} };
export const TWO_OUR_HANDLERS = serve({
	[HOST]: { Handlers: { "/": { Proxy: OURS }, "/api": { Proxy: OURS } } },
});
/** Only `/api` points at pi-bot: what Turn off leaves behind after it removed `/`. The address leads nowhere, so not on. */
export const API_ONLY = serve({ [HOST]: { Handlers: { "/api": { Proxy: OURS } } } });
/** Funnel on for pi-bot's address, with only `/api` pointing at pi-bot (what an owner may publish by hand): the WHOLE
 * address is public, so the state is `exposed` and Turn on must not run (it would switch Funnel off for the address). */
export const API_EXPOSED = serve(
	{ [HOST]: { Handlers: { "/api": { Proxy: OURS } } } },
	{ [HOST]: true },
);
/** Funnel on with another app's mount, or with nothing mounted: still `exposed`, before `address-in-use` or `ready-off`. */
export const FOREIGN_EXPOSED = serve({ [HOST]: proxy("http://127.0.0.1:3000") }, { [HOST]: true });
export const NOTHING_EXPOSED = serve({}, { [HOST]: true });
export const A_TEXT_HANDLER = serve({
	[HOST]: { Handlers: { "/": { Proxy: OURS }, "/docs": { Text: "hi" } } },
});

/** A device name with shell metacharacters: it must stay literal text in the address and never become argv. */
export const METACHAR_NAME = "evil;rm -rf ~.$(id).tail1234.ts.net";
export const METACHAR_STATUS = status({ Self: { DNSName: `${METACHAR_NAME}.` } });
export const METACHAR_ON = serve({ [`${METACHAR_NAME}:443`]: proxy(OURS) });

/** Foreground sessions (`tailscale serve` without `--bg`) are filed under `Foreground`, each a whole configuration of its
 * own (ipn/serve.go). One holding port 443 owns it, whether it serves another app or forwards the port. */
const OWNER = "owner@example.com";
export const FOREGROUND_ON_443 = {
	Foreground: { [OWNER]: serve({ [HOST]: proxy("http://127.0.0.1:3000") }) },
};
export const FOREGROUND_FORWARD_ON_443 = {
	Foreground: { [OWNER]: { TCP: { "443": { TCP: "http://127.0.0.1:3000" } } } },
};
export const FOREGROUND_ON_8443 = {
	Foreground: {
		[OWNER]: {
			TCP: { "8443": { HTTPS: true } },
			Web: { [`${NAME}:8443`]: proxy("http://127.0.0.1:3000") },
			AllowFunnel: {},
		},
	},
};

/** Device names that are not plain names, each served as if it were ours: the module must answer `error`, never show one. */
export const SCRIPT_NAME = "a<script>/x?y#z.ts.net";
export const SCRIPT_NAME_STATUS = status({ Self: { DNSName: `${SCRIPT_NAME}.` } });
export const SCRIPT_NAME_ON = serve({ [`${SCRIPT_NAME}:443`]: proxy(OURS) });
export const EMPTY_NAME_STATUS = status({ Self: { DNSName: "" } });
export const SPACED_NAME = "my box.tail1234.ts.net";
export const SPACED_NAME_STATUS = status({ Self: { DNSName: `${SPACED_NAME}.` } });
export const SPACED_NAME_ON = serve({ [`${SPACED_NAME}:443`]: proxy(OURS) });
