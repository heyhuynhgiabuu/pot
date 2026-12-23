# Remote Access via Personal VPS (`Caddy` + `frp` TLS/mTLS)

Use this setup to reach Pot running on your home Apple Silicon Mac (`127.0.0.1:8787`, hardware `krun` micro-VMs) from company browsers or phones over plain HTTPS port `443` — with no Tailscale, no VPN client on company devices, no third-party TLS termination, and up to `100 MiB` media uploads (bounded by your home link).

Your VPS stays 100% stateless: all conversations, SQLite state, Vault secrets, workspaces, and VMs stay on your home Mac.

```text
Company Mac browser / iPhone Safari PWA
        │  HTTPS 443 (custom domain, DNS Only / grey cloud)
        ▼
Oracle Cloud VPS (Caddy TLS + frps)
        │  frp raw TCP tunnel over TLS + mTLS (outbound from home Mac)
        ▼
Home Mac (frpc -> Pot bound strictly to 127.0.0.1:8787)
```

> **Firewall note:** Test `curl -I https://pot.<domain>` from your company network first. If corporate proxy/Zscaler blocks your VPS IP or newly registered domain, switch the DNS record to a Cloudflare Tunnel instead; Pot's application settings (`PI_BOT_EXTERNAL_URL`, `PI_BOT_TRUST_PROXY=1`, auth rate limiting, and device handoff) stay identical.

---

## 1. Critical Rule for `frp`: Use `type = "tcp"`, Never `type = "http"`

With `type = "http"` (`vhostHTTPPort`), `frps` acts as an HTTP reverse proxy and appends Caddy's peer IP (`127.0.0.1`) to `X-Forwarded-For`, turning `<client>, 127.0.0.1`. Pot takes the rightmost hop when `PI_BOT_TRUST_PROXY=1` is set, so `type = "http"` collapses **all** Internet visitors into a single `127.0.0.1` rate-limit bucket (any scanner could lock you out).

Use **`type = "tcp"`**. Raw TCP preserves `Host`, `X-Forwarded-For`, `X-Forwarded-Proto`, SSE streams, and WebSocket upgrades untouched.

Generate a private CA, server cert (for your VPS hostname or IP), and client cert (for your home Mac), and lock every config, key, and log file to mode `0600`.

### VPS: `/etc/frp/frps.toml` (`chmod 600`)

```toml
bindAddr = "0.0.0.0"
bindPort = 7000
proxyBindAddr = "127.0.0.1"
allowPorts = [{ single = 8787 }]

auth.method = "token"
auth.token = "<generate-32-random-bytes-hex>"

# Disable mux so a slow upload cannot stall the single session and trigger 502 on all requests (must match frpc).
transport.tcpMux = false
transport.tls.force = true
transport.tls.certFile = "/etc/frp/certs/server.crt"
transport.tls.keyFile = "/etc/frp/certs/server.key"
transport.tls.trustedCaFile = "/etc/frp/certs/ca.crt"
```

### Home Mac: `~/.config/frp/frpc.toml` (`chmod 600`)

```toml
serverAddr = "vps.example.com"
serverPort = 7000

auth.method = "token"
auth.token = "<same-32-random-bytes-hex>"

# Must match frps (otherwise frpc cannot log in); keep 5 pre-opened connections so uploads do not block other requests.
transport.tcpMux = false
transport.poolCount = 5
transport.tls.enable = true
transport.tls.disableCustomTLSFirstByte = true
transport.tls.certFile = "/Users/<you>/.config/frp/certs/client.crt"
transport.tls.keyFile = "/Users/<you>/.config/frp/certs/client.key"
transport.tls.trustedCaFile = "/Users/<you>/.config/frp/certs/ca.crt"

[[proxies]]
name = "pot-web"
type = "tcp"
localIP = "127.0.0.1"
localPort = 8787
remotePort = 8787
```

`transport.tcpMux = false` must match on both `frps` and `frpc`, otherwise `frpc` cannot log in. With `tcpMux = true`, a multi-megabyte upload over a slow home downlink fills the single multiplexed connection and closes the whole session with `502` on every request; `transport.poolCount = 5` matches `frps`'s default `transport.maxPoolCount = 5`. These TOML keys were checked against `frp` `v0.72.1`; still verify them against your installed `frp` version (`frps -v` / `frpc -v`).

---

## 2. Hardened `Caddyfile` (Oracle Cloud VPS)

```caddyfile
pot.example.com {
	# Match Pot's 100 MiB playable media upload ceiling.
	request_body {
		max_size 100MiB
	}

	header {
		Strict-Transport-Security "max-age=31536000"
		# Do NOT override Referrer-Policy: Pot sets same-origin on 401 sign-in pages so POST /signin sends Origin, and no-referrer on 200/429.
	}

	# Never log one-time ?token=... values from /signin links.
	@signin path /signin
	log_skip @signin

	log {
		output file /var/log/caddy/pot.log {
			roll_size 10mb
			roll_keep 5
		}
		format filter {
			wrap json
			fields {
				request>uri query {
					delete token
				}
				request>headers>Referer delete
				request>headers>Cookie delete
				request>headers>Authorization delete
			}
		}
	}

	reverse_proxy 127.0.0.1:8787 {
		# Disable response buffering for SSE live chat streams.
		flush_interval -1
	}
}
```

Ensure `/var/log/caddy` is restricted to the Caddy user (`0750`) and log files are mode `0600`.

### Verify Log Redaction & Rate Limiting Before Sharing the URL

1. **Canary test:** run `curl -sS "https://pot.example.com/signin?token=CANARY_DO_NOT_LOG" >/dev/null`, `curl -sS -H "Referer: https://pot.example.com/signin?token=CANARY_DO_NOT_LOG" "https://pot.example.com/icon-192.png" >/dev/null`, and `curl -sS -H "Authorization: Bearer CANARY_BEARER_DO_NOT_LOG" "https://pot.example.com/api/server" >/dev/null`, then confirm `grep -E "CANARY_DO_NOT_LOG|CANARY_BEARER_DO_NOT_LOG" /var/log/caddy/pot.log` returns zero matches (and that Pot logs do not contain them either). Verify once from a real browser hitting `/signin?token=CANARY_DO_NOT_LOG` so favicon fetches are covered too, and confirm session cookies (`pibot_session`) never appear in `/var/log/caddy/pot.log`.
2. **Per-IP rate-limit test:** from two separate networks (e.g. Wi-Fi and mobile data), exhaust `/signin` on IP A until you receive `429 Too Many Requests` with `Retry-After`, then confirm IP B still receives `401` (not `429`).
3. **Upload & stream check:** verify SSE live updates arrive immediately, Live Voice WebSocket connects (`/api/voice/live/ws`), and a > 20 MiB MP4 upload succeeds with `201`.

> If you ever place a CDN in front of Caddy later, configure Caddy's `trusted_proxies` for the CDN IP ranges; otherwise every visitor collapses to the CDN edge IP.

---

## 3. Firewall Rules (Oracle Cloud Has Two Layers)

On Oracle Cloud Linux instances, traffic must be allowed in **both** places:

1. **OCI VCN Security List (or NSG):** allow ingress TCP `443` (Caddy), TCP `80` (ACME HTTP-01 unless using DNS-01), and TCP `7000` (`frps`, optionally restricted to your home IP range if static). Keep TCP `8787` closed externally. Allowing `80`/`443` in `ufw` alone is not enough — in practice, the VCN Security List is the first blocker on new Oracle Cloud instances.
2. **VM OS firewall (`iptables` / `nftables` / `ufw`):** mirror the exact same rules (`443`, `80`, `7000`), keeping SSH (`22`) open so you do not lock yourself out. Confirm `127.0.0.1:8787` is never exposed publicly (`ss -lntp`).

---

## 4. Home Mac Setup & Pot Service Env

1. **Keep the home Mac awake on power:**
   ```sh
   sudo pmset -c sleep 0 disksleep 0 autorestart 1
   ```
   > `-c` applies **only on AC power**. A MacBook on battery idle-sleeps (for example after 1 minute) and takes the `frpc` tunnel down, so laptops must stay on AC power with the lid open. `autorestart` is supported on Mac desktops (e.g. Mac mini), but did not appear in `pmset -g custom` on a tested Apple Silicon MacBook (`MacBookPro18,1`) — treat it as unsupported where `pmset -g custom` omits it. If FileVault is enabled, a hard power outage stops at the pre-boot unlock screen. For planned reboots, use `sudo fdesetup authrestart`.

2. **Run `frpc` as a LaunchAgent (`~/Library/LaunchAgents/com.pot.frpc.plist`)** with `RunAtLoad = true` and `KeepAlive = true` pointing to `~/.config/frp/frpc.toml`.

3. **Keep Pot bound to `127.0.0.1:8787` (no `PI_BOT_ALLOW_REMOTE=1`)** and reinstall the Pot LaunchAgent with your real origin, proxy trust flag, and push subject:
   ```sh
   PI_BOT_EXTERNAL_URL="https://pot.example.com" \
   PI_BOT_TRUST_PROXY=1 \
   PI_BOT_PUSH_SUBJECT="mailto:you@example.com" \
   pot service install
   ```

4. **Sign in other devices without Tailscale:** open Pot on any signed-in device, go to **Settings › General › Account › Sign in another device**, and click **Show QR code** (or **Copy token** for an installed iPhone Home Screen PWA, whose cookie store is separate from Safari). Re-add the iPhone Home Screen PWA on `https://pot.example.com` so Web Push binds to the new origin.

5. **Add a passkey on `https://pot.example.com`:** once signed in on your new HTTPS domain, go to **Settings › General › Account › Passkeys** and click **Add passkey**. Passkeys omit any platform-only restriction, so you can register your iPhone / Touch ID and later sign in from a company Chrome browser via cross-device QR (no personal iCloud account required on the company Mac). Passkeys are bound per domain (a passkey created on `localhost` will not sign in on `https://pot.example.com`). If the Bitwarden browser extension is installed, Chrome's **Add passkey** is intercepted by Bitwarden instead of Touch ID; to create an iCloud Keychain / Face ID passkey, add it from iPhone Safari or turn off Bitwarden's **Ask to save and use passkeys**.

---

## 5. Known Limits & Maintenance

- **Measure your home link first (upload ceiling):** upload size is bounded by VPS→home downlink throughput and Node.js's default `300s` `http.Server.requestTimeout`, not by Caddy's `max_size 100MiB`. At `~1.2 Mbit/s` home downlink, `300s` allows roughly `~40 MB` per upload, so `100 MiB` is not reachable on slow home links. Measure VPS→home throughput before expecting large uploads (for example, `scp` a `20 MiB` file from the VPS to your home Mac).
- **OCI Always Free idle reclaim:** Free-tier instances not upgraded to Pay-As-You-Go may be reclaimed when idle; keep regular backups of your home Mac (`pibot.sqlite` stays on your Mac, not on the VPS).
- **Rotate secrets periodically:** rotate the `frp` token and mTLS client cert if your home Mac or VPS is replaced.
