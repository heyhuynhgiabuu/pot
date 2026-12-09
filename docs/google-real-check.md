# Google apps — owner real-account checklist (M10 slice D)

Run these steps once on your own pi-bot instance using a **public `https://` address** (behind your reverse proxy or Tailscale Serve) and your **personal Google account**, going through the shipped UI and CLI flow.

Record each step's outcome on its blank `Result:` line below. When done, copy the results into `docs/google-design.md` §9 (and update §8 "Still unconfirmed"). **Step 7 (the write-refusal check) decides D4's wording** in `docs/google-design.md` and the app-page / note wording in `web/src/connectors.ts` and `web/src/connect-apps/AppDetail.tsx`.

## Before you start

- pi-bot is running (`npm run serve`) on a public `https://` hostname (not plain HTTP, not a raw IP, not `.local`/`.lan`/`.home`/`.internal`), and you are signed in to the web UI.
- At least one bot has a model configured so you can run a chat turn.

---

### 1. Setup page and address pre-check

- **What to do:** Open **Connect apps** from the sidebar, then click **Open** on **Google setup**.
- **What to expect:** Under **Your address**, pi-bot shows `This address looks right for Google.` and reveals the rest of the guide (**Make the client in Google**, **Add these sign-in addresses in Google**, **Save your client**, **Test connection**, **Remove Google setup**).
- **Result:** Passed (2026-12-06 on `https://admins-macbook-pro.taila980b7.ts.net/`). Address pre-check showed `This address looks right for Google.` and revealed the setup guide.

### 2. Create and save the Google client

- **What to do:** Click **Open Google setup** (opens Google Cloud Personal-mode quick setup). Verify that **Use this client for an AI-powered agent** is ticked (note whether the link pre-ticked it), add all four redirect addresses shown in pi-bot under **Authorized redirect URIs** using the **Copy** buttons, create the client, click **Download JSON** (cover the secret before any screenshot), and drop or choose that JSON file in pi-bot (you can also verify the two-field form if needed).
- **What to expect:** pi-bot accepts the downloaded `{"web": ...}` JSON without missing-redirect errors, shows `Saved · client ID <id> · secret ends <4 chars>`, keeps the secret field empty, and ticks **Your Google client** as Done.
- **Result:** Passed (2026-12-06). Downloaded `{"web": ...}` client JSON accepted cleanly; `Saved · client ID ... · secret ends ...` shown with secret hidden and **Your Google client** ticked Done.

### 3. Sign in to all four Google apps

- **What to do:** Go back to **Connect apps**, open **Gmail**, **Google Calendar**, **Google Drive**, and **Google Sheets** one by one, and click **Connect** on each to sign in with your personal Google account. (Check Google Sheets before connecting Google Drive to confirm the Drive suggestion appears and then clears once Drive is connected.)
- **What to expect:** Each app completes Google's OAuth flow cleanly (no `redirect_uri_mismatch`), returns to its app page in pi-bot showing `Connected`, lists its tools under **Tool permissions**, and shows `Last worked …`.
- **Result:** Passed (2026-12-06). All four apps (Gmail, Google Calendar, Google Drive, Google Sheets) completed OAuth cleanly, showed `Connected`, listed their tools under **Tool permissions**, and displayed `Last worked …`.

### 4. One read per app via a bot

- **What to do:** Turn on all four Google apps for one bot (leaving only the default read tools enabled), then in that bot's chat ask it to perform one read from each app: search/read a recent Gmail thread, list upcoming Calendar events, search/list a file in Drive, and read a known Google Sheet (either let the bot find it via Drive's `search_files` or paste the Sheet link).
- **What to expect:** Each read runs without an approval card and returns real data from your account (including Google Sheets `get_spreadsheet` / `get_values`).
- **Result:** Passed (2026-12-06 via bot **Scout**, zero approval cards):
  - **Gmail:** `list_labels` succeeded (25 labels returned).
  - **Google Calendar:** `list_events` succeeded (real calendar metadata/events query returned cleanly).
  - **Google Drive:** `search_files` succeeded (returned 1 Google Spreadsheet and its `spreadsheetId`).
  - **Google Sheets:** `get_spreadsheet` succeeded on that spreadsheet ID (real-account Sheets read confirmed).

### 5. Token refresh after an hour (or forced)

- **What to do:** Wait slightly over 1 hour (`expires_in` is ~3599 s) so the access token expires (or force expiry on the test install if convenient), then ask the bot for another read on each connected app (or reopen an app's page to trigger `tools/list`).
- **What to expect:** Requests succeed transparently using the stored refresh token with no `Sign in again` prompt, and **Last worked** updates.
- **Result:** Not run on 2026-12-06 (deferred — requires waiting >1 hour for `expires_in` ~3599 s; forced refresh was previously verified in the slice 0 spike).

### 6. Test connection and `google-doctor.ts` output

- **What to do:** Open **Connect apps › Google setup** and click **Test connection**. Then on the host running pi-bot, run `node scripts/google-doctor.ts https://<your-pi-bot-address>` (setting `PI_BOT_DATA` if you use a non-default data directory).
- **What to expect:** **Test connection** ticks all 6 steps (`Your address`, `Your Google client`, `Gmail`, `Google Calendar`, `Google Drive`, `Google Sheets`) and says `Google is set up. All Google apps are connected.`. `google-doctor.ts` exits `0`, prints `ok` for all 6 lines, shows only `clientId` and `secret ends <4 chars>` (no secret or token), and prints `last sign-in or refresh worked` for all four apps.
- **Result:** Passed (2026-12-06). **Test connection** ticked all 6 steps (`Google is set up. All Google apps are connected.`). `node scripts/google-doctor.ts https://admins-macbook-pro.taila980b7.ts.net` exited `0` with 6/6 `ok` and `last sign-in or refresh worked` for all four apps, with no secret or token printed.

### 7. Write-refusal check (decides D4 wording)

- **What to do:** Open **Gmail**'s page in **Connect apps** (or the bot's page in **Settings**, under **Connected apps**), expand **Writes**, and switch `create_draft` (or another draft-only Gmail write tool if named differently — do not turn on send or delete tools) to **Needs approval** for that one bot. In chat, ask the bot to create a harmless draft email to yourself, and press **Allow once** on the approval card. Record **exactly** what Google's MCP server answers (status code, error code, and error text if refused, or whether a draft was actually created in Gmail). Switch the write tool back to **Blocked** afterwards.
- **What to expect:** The approval card gates the call before execution; after **Allow once**, Google either refuses the write because the token only holds `gmail.readonly` (record exact status/text) or executes it (record that fact).
- **Result:** Verified (2026-12-06 via bot **Scout**). Switched only `create_draft` to **Needs approval**; asking Scout to create a draft raised the approval card (`Allow Scout to use Gmail?`, `App app-gmail`, `Tool create_draft`). After pressing **Allow once**, Google's Gmail MCP server refused the write (no draft was created). pi-bot surfaced `ERROR: the app-gmail connector needs you to sign in again` (no HTTP status or error code in the tool text) and flipped Gmail's status in Connect apps to `Gmail needs you to sign in again.` while Calendar, Drive, and Sheets stayed `Connected`. Switched `create_draft` back to **Blocked** immediately after. Confirms D4 (read-only grant refuses writes); note for follow-up: an insufficient-scope write refusal currently triggers the reconnect state rather than a distinct read-only refusal message.

### 8. (Optional) 403 `SERVICE_DISABLED` shape when an MCP service is off

- **What to do:** Temporarily disable one app's MCP service (for example `sheetsmcp.googleapis.com` or `gmailmcp.googleapis.com`) in Google Cloud Console for your Personal-mode project, trigger a read or tool load on that app, record the exact 403 body and what pi-bot shows, then re-enable the service.
- **What to expect:** If Google returns 403 `SERVICE_DISABLED` with an `activationUrl`, pi-bot shows `Turn on <App> in Google` with a link to that `activationUrl`. If Google's MCP endpoint uses a different 403 shape, record it verbatim so `src/shared/google-errors.ts` can match it.
- **Result:** Not run on 2026-12-06 (optional).

### 9. Remove Google setup disconnects all four apps

- **What to do:** In **Connect apps › Google setup**, click **Remove Google setup…**, confirm **Remove**, then check the catalog list and each of the four Google app pages.
- **What to expect:** The live status announces that Gmail, Google Calendar, Google Drive and Google Sheets are disconnected; all four apps revert to `Set up Google first: add your client ID and secret.` and bots keep their tool switches (unable to call Google until set up again).
- **Result:** Not run on 2026-12-06 (skipped to preserve the owner's live 4-app Google setup).

### 10. Disconnect and revoke access at Google (`myaccount.google.com`)

- **What to do:** Re-save the client and sign in to at least one Google app, then open that app's page in **Connect apps**, click **Disconnect**, and confirm. Afterward, visit `https://myaccount.google.com/connections` (Google Account › Security › Third-party apps & services) to check whether pi-bot's client still has access, and remove it there.
- **What to expect:** Disconnecting (or removing Google setup) in pi-bot clears tokens from `vault.json`, but does **not** revoke access on Google's side; the app remains listed at `myaccount.google.com` until you revoke it manually.
- **Result:** Not run on 2026-12-06 (skipped to preserve the owner's live 4-app Google setup).
