# M3b spike — the egress approval loop (measured 2026-11-19)

What was tested: the file-based channel from `docs/m3-design.md` "M3b — approvals". The network policy runs in the
sandbox launcher process (inside a Gondolin VM), so pi-bot cannot call it:

- the launcher appends one line per refused send attempt `{at, method, host, path}` to
  `<dataDir>/state/egress/<bot>/blocked.jsonl` (0700 dir, 0600 file), and answers the request with `403` and a plain
  sentence;
- pi-bot reads the new lines after the tool call and raises one approval per attempt;
- a grant goes back as `<dataDir>/state/egress/<bot>/grants.json`, which the launcher re-reads on every request and
  consumes for exactly one matching request.

Implemented in `src/sandbox/egress.ts` (channel), `src/sandbox/lib.ts` (`onRequest` in `vmOptions`), threaded through
`src/sandbox/env.ts` → `launcher.ts` → `launcher-vm.ts` (`--egress-dir`).

## How it ran

Real VMs, on this machine (`darwin/arm64`, krun runner present, guest image present, boot ≈ 90–220 ms), through
`createSandboxEnv(...)` so the policy ran in the real launcher process, with `allowHosts =
["httpbingo.org", "example.com", "pypi.org", "files.pythonhosted.org"]` and a scratch `dataDir` in `/tmp`. Ad-hoc
scripts in `/tmp/m3b` (not in the repo). `httpbingo.org` is the target: `POST /post` normally answers `200`.

## (a) Exactly one log line per attempt

| Attempt | Lines | Verdict |
|---|---|---|
| `curl -X POST -d a=b https://httpbingo.org/post` | 1 | **pass** |
| `python3 -m venv` + `pip install requests`, then `requests.post(...)` | 1 | **pass** (see the TLS note below) |
| `curl -L -X POST` to `httpbingo.org/redirect-to?…status_code=307` | 1 | **pass** — the 307 keeps the POST, so the first hop is refused before any redirect happens |
| `curl -L -X POST` to a `status_code=302` redirect | 1 | **pass** — same, blocked on hop 1 |
| `node -e "fetch(url, {method:'POST'})"` | 1 | **pass** (same seam) |
| `GET https://httpbingo.org/get` | 0 | **pass** — a read passes and logs nothing |
| `POST https://example.org/post` (host not on the allowlist) | 0 | **pass** — refused by the allowlist with no card (a card would promise a send that is still forbidden) |
| 3 client retries in one bash call | 3 | **pass, and the reason for the "one card" rule**: the raw count is right; pi-bot collapses lines with the same `{host, method, path}` into one approval |

## (b) The failure the model reads is readable

| Attempt | What the command printed | Verdict |
|---|---|---|
| `curl -X POST` | `Pi Bot blocked this request: sending data to httpbingo.org needs the user's approval (POST /post). Nothing was sent. Ask the user to approve it; do not retry until then.` then `403` | **pass** |
| `requests.post(...)`, body printed | `403` + the same sentence (via `r.text`) | **pass** |
| `requests.post(...)`, only the status code printed | `403` | **pass with a caveat**: the model sees the number, not the reason; it must print the body to read why. The card is raised either way, so the user still sees it. |
| redirecting POST (307) | the same sentence, naming `/redirect-to?url=…` | **pass** |
| `curl -o /dev/null …` | `403` only (the body goes to /dev/null) | caveat as above |

## (c) A retry succeeds after the grant is written

| Step | Result | Verdict |
|---|---|---|
| write a grant `{host, method: POST, expiresAt: now + 30 min}`, retry the `curl -X POST` | `200`; `grants.json` empty afterwards | **pass** |
| the same POST again | refused, one new line, a fresh card | **pass** — the grant is one-shot |
| grant written, then a 307 redirecting POST | hop 1 goes out (grant consumed), hop 2 is refused and asks again | **pass** — each redirect hop is a request of its own, which is the honest model |
| grant with `expiresAt` in the past | refused, one line, nothing consumed | **pass** — the TTL is enforced by the launcher, not only by pi-bot |
| POST to an allowlisted host with no grant | refused | **pass** |

Honest count: the first scripted run measured 16 checks and printed 14 pass / 2 fail; both failures were the script
printing only `403` (no body), and the environment matrix below re-ran those two cases with the body printed: both
pass. So **all 16 checks pass**, two of them with the "the model must print the body" caveat.

## Found while measuring (and what it means)

1. **Python `requests` installed into a venv fails *before* the policy.** Its own `certifi` bundle does not contain the
   sandbox's MITM CA, so the request dies with `CERTIFICATE_VERIFY_FAILED: self-signed certificate in certificate
   chain` — no log line, no card, and an error the model cannot link to an approval. Measured matrix (same command, two
   environments):

   | Client | `guestEnv()` as shipped | + `SSL_CERT_FILE`/`CURL_CA_BUNDLE`/`REQUESTS_CA_BUNDLE` = `/etc/ssl/certs/ca-certificates.crt`, `NODE_EXTRA_CA_CERTS` = `/etc/gondolin/mitm/ca.crt` |
   |---|---|---|
   | `curl` POST | blocked, 1 line | blocked, 1 line |
   | `node fetch` POST | blocked, 1 line | blocked, 1 line |
   | system `python3` urllib POST | blocked, 1 line | blocked, 1 line |
   | venv `requests` POST | **TLS error, 0 lines** | blocked, 1 line, readable body |

   **Fixed afterwards (user decision):** `guestEnv()` in `src/sandbox/lib.ts` now sets `SSL_CERT_FILE`, `CURL_CA_BUNDLE`,
   `REQUESTS_CA_BUNDLE` = `/run/gondolin/ca-certificates.crt` and `NODE_EXTRA_CA_CERTS` = `/etc/gondolin/mitm/ca.crt`,
   the values gondolin's guest init exports for a login shell (`alpine/init-scripts.js`). Checked in a real VM from a
   plain exec shell: `/run/gondolin/ca-certificates.crt` exists (181 087 bytes, 120 certificates) and contains the MITM CA;
   `/etc/gondolin/mitm/ca.crt` holds 1 certificate. Re-run with a real VM (`test/sandbox/egress-approval.test.ts`, second test):
   venv `pip install requests`, then `requests.post` to an allowed host prints the approval sentence, no TLS error, and
   exactly one card is raised (the channel is drained into it). Unit assertion: `guestEnv` in `test/sandbox/unit.test.ts`.
2. **A client that hides the body** (`curl -o /dev/null`, a program printing only `r.status_code`) makes the reason
   invisible to the model. The gate and the card still work; only the explanation is lost.
3. **A `302` turns a POST into a GET.** A POST redirected with 302 or 303 loses its body before the hop is checked, so
   nothing is sent and nothing is refused. That is correct for "sending data out" (there is no data), and it is a
   documented limit, not a hole.

## Not run

- Windows/Linux hosts (the krun runner is darwin-arm64 only).
- A real network failure inside a granted request (DNS, timeout): not exercised, no behaviour depends on it.
- The `PI_BOT_VM_TESTS=1` suite (`node --test test/sandbox/*.test.ts`) as a whole: the spike used its own scripts.
- Any UI surface: cards, "Needs you", decisions in the web app (non-goals of this task).

## End to end, with a real VM and the real approval core (added after the core existed)

This loop is now a kept test: `test/sandbox/egress-approval.test.ts` (skipped unless `PI_BOT_VM_TESTS=1`, like the
other VM tests) asserts the refusal text, the one card, the grant file and the retry reaching `example.com` (405).

One script (`/tmp/m3b/e2e.ts`, not in the repo) drove the whole loop through `openFauxBot` + `createBot` + the real
sandbox: the model's `bash` call ran `curl -X POST https://httpbingo.org/post` in the VM; the launcher refused it and
logged one line; `approvals` raised ONE card (`{host: httpbingo.org, method: POST, status: pending, origin: chat}`);
`approvals.decide("alpha", conversation, "a1", "allow")` returned `allowed`; the retry the Allow submitted printed
`200` (the site answered, so the request really went out); the channel was empty at the end. Together with the block
matrix above that is the loop the acceptance criteria describe, with a real VM on both ends.

## Verdict

**The spike passes.** The cross-process loop works: one line per attempt, a readable reason, a one-shot grant that a
retry consumes, and a fresh refusal once it is gone. The core can be built on it.

## Re-run after the refactor (same day)

The gate was then extracted into `createEgressGate` (`src/sandbox/egress.ts`), which `vmOptions` installs as `onRequest`,
so the launcher and the tests run the same function. A second run of the same VM script against that code: 9 checks
(curl POST, `requests` POST with the CA bundle, 307 redirect, GET control, off-allowlist control, grant then retry,
second identical POST) all pass; the `requests` body is now read back as `403` + the approval sentence.
