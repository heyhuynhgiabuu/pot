// Small static pages the server writes itself (strict CSP: external `/signin.js` + `/signin.css` only, no inline code/style).
// The React UI itself is `web/` → `dist/ui/` (served by static.ts).

/**
 * CSP of every HTML page. No `unsafe-inline`, no `unsafe-eval`: scripts and styles only from our own origin, no
 * framing, no `<base>`, forms only to ourselves; images from our origin or `data:`; audio/video from our origin;
 * the manifest only from us (M7a; the service worker script is covered by script-src).
 */
export const HTML_CSP =
	"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; media-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/**
 * CSP of the authenticated app shell (`GET /` only): identical to `HTML_CSP` except `frame-src 'self'` so the
 * sandboxed HTML widget viewer can frame `/api/bots/:slug/library/widget` without weakening `/signin` or error pages.
 */
export const APP_CSP =
	"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; media-src 'self'; manifest-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/** `GET /` without a valid session cookie (status 401). */
export const SIGN_IN_REQUIRED_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" type="image/png" href="/icon-192.png"><link rel="stylesheet" href="/signin.css"><script src="/signin.js" defer></script><title>Pot — sign in</title></head>
<body>
<main class="signin-card">
<h1>Pot</h1>
<p>You are not signed in. Open the one-time sign-in link printed by the server, or run
<code>pot login</code> on this computer for a fresh link without restarting (each link works once and for 10 minutes).</p>
<div id="passkey-box" class="passkey-box" hidden>
<button type="button" id="passkey-btn" class="passkey-btn">Sign in with passkey</button>
<p id="passkey-status" class="passkey-status" role="alert"></p>
</div>
<p>No link at hand, or this is an installed app with its own cookie store? Paste the token below:</p>
<form method="post" action="/signin">
<input name="token" required autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Sign-in token">
<button type="submit">Sign in</button>
</form>
</main>
</body>
</html>
`;

/** `GET`/`POST /signin` with an invalid, expired, or already-used token (status 401). */
export const SIGN_IN_FAILED_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" type="image/png" href="/icon-192.png"><link rel="stylesheet" href="/signin.css"><script src="/signin.js" defer></script><title>Pot — sign in</title></head>
<body>
<main class="signin-card">
<h1>Pot</h1>
<p>That sign-in link has expired, was already used, or is not valid. Run <code>pot login</code> on this computer
for a fresh one-time sign-in link without restarting (each link works once and for 10 minutes).</p>
<div id="passkey-box" class="passkey-box" hidden>
<button type="button" id="passkey-btn" class="passkey-btn">Sign in with passkey</button>
<p id="passkey-status" class="passkey-status" role="alert"></p>
</div>
<p>Have a fresh token? Paste it below:</p>
<form method="post" action="/signin">
<input name="token" required autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Sign-in token">
<button type="submit">Sign in</button>
</form>
</main>
</body>
</html>
`;

/** Shown after a successful sign-in; the cookie is already set. The meta refresh is a same-site navigation. */
export const SIGNED_IN_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><link rel="icon" type="image/png" href="/icon-192.png"><title>Pot</title><meta http-equiv="refresh" content="0; url=/"></head>
<body><p>Signed in. <a href="/">Continue</a></p></body>
</html>
`;

/** `GET`/`POST /signin` after hitting the per-IP or global auth rate limit (status 429). */
export const SIGN_IN_RATE_LIMITED_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" type="image/png" href="/icon-192.png"><title>Pot — sign in</title></head>
<body>
<h1>Pot</h1>
<p>Too many sign-in attempts. Wait a minute and try again.</p>
<p><a href="/">Back to sign in</a></p>
</body>
</html>
`;
