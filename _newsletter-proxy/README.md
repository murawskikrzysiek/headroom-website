# Newsletter proxy (Cloudflare Worker)

The first-party signup endpoint behind every newsletter form on the site, on
`api.headroomstudio.dev` (no content blocker touches it). Since 2026-12 the list lives in
**Resend** (it replaced MailerLite), and the double opt-in is done by this Worker.

> This folder is named with a leading `_` so Jekyll (GitHub Pages) leaves it out of the
> published site. It is deploy-only; it is never served from headroomstudio.dev.

## Flow

| Request | What happens |
|---|---|
| `POST /s/<list>` | The site form. Honeypot, email check, per-IP throttle, Turnstile `siteverify`, then **one confirmation email** through Resend's `/emails` API from `Headroom Studio <news@headroomstudio.dev>`, reply-to `hello@headroomstudio.dev`. No contact is created. |
| `GET /confirm?t=<token>` | The link in that email. Renders a page with the address and one **Confirm** button. A GET never subscribes, so mail scanners and link prefetchers that open every link add nobody. |
| `POST /confirm` | The button. Verifies the token again, then creates the contact (`POST /contacts`, `unsubscribed: false`, in the segment) or, if it exists, sets `unsubscribed: false` (the press is fresh consent) and adds it to the segment. |

`<list>` is `main`, `lyra` or `audita`. All three feed the **one** Resend segment, "Release
news"; the paths stay only so the forms keep working. Any other path key is rejected.

**The token** is stateless: `<expiry>.<base64url(address)>.<HMAC-SHA256>`, keyed by the
`CONFIRM_SECRET` Worker secret. It is valid for 7 days. Its expiry is rounded to the hour, so
repeat signups for one address within an hour produce the same email, and the Resend
`Idempotency-Key` (`newsletter-confirm/<sha256(address)>/<expiry>`) sends it once. Rotating
`CONFIRM_SECRET` voids every open link and nothing else.

The newsletter itself goes out as a Resend **Broadcast** to the "Release news" segment;
Resend adds the unsubscribe link and handles opt-outs.

## Abuse hardening

The endpoint is public, so the only thing it can be made to do is send one confirmation email
to an address, and only after the gates:

- **Turnstile**: every signup carries a token the Worker validates server-side with
  `siteverify`, bound to the `subscribe` action. No valid token, no email.
- **Honeypot**: a hidden `hp_url` field; filled means a bot, which gets a fake success.
- **Per-IP throttle** in the Worker (Cache API, `RL_LIMIT` per `RL_WINDOW` seconds, default
  5 / 60, separate buckets for signup and confirm) plus the edge rule below.
- **One email per address per hour** through the idempotency key.
- **Origin check**: a present `Origin` on a signup must be one of ours; on `POST /confirm` it
  must be the Worker's own.

## Setup (one-time)

1. **Resend.** The sending domain `headroomstudio.dev` is verified (EU). Create the segment
   **Release news** in the dashboard, then put its id into `SEGMENT_ID` at the top of
   `worker.js`. To look it up with the key from the Keychain:
   ```sh
   curl -s https://api.resend.com/segments \
     -H "Authorization: Bearer $(security find-generic-password -s resend-contacts -a headroom -w)"
   ```
2. **Resend API key** with full access (contacts need more than sending). It lives in the login
   Keychain as service `resend-contacts`, account `headroom`. Hand it to the Worker straight
   from there, never through the clipboard or a file:
   ```sh
   cd _newsletter-proxy
   security find-generic-password -s resend-contacts -a headroom -w | wrangler secret put RESEND_API_KEY
   ```
3. **Token secret.** 32 random bytes, generated and stored in one go, never shown:
   ```sh
   openssl rand -base64 32 | wrangler secret put CONFIRM_SECRET
   ```
4. **Turnstile.** Cloudflare dashboard -> **Turnstile** widget for `headroomstudio.dev` and
   `www.headroomstudio.dev`, mode **Managed**. The site key is in each form's
   `data-sitekey`; the secret key is the third Worker secret:
   ```sh
   wrangler secret put TURNSTILE_SECRET
   ```
   The Worker answers `not_configured` while any of the three secrets is missing.

## Deploy

```sh
cd _newsletter-proxy
wrangler deploy
```

`wrangler deploy` reads `wrangler.toml`, publishes `worker.js` and keeps the
`api.headroomstudio.dev` custom domain. Secrets persist across deploys.

## Tests

```sh
node --test _newsletter-proxy/
```

`worker.test.mjs` runs the Worker with `fetch` mocked: the gates, the email payload, the
confirm page (a GET that calls nothing), new and existing contacts, tampered and expired
tokens, and a no-dash check on every page and the email.

## Verify (live)

```sh
# {"success":false,"error":"challenge_failed"}  (no Turnstile token)
curl -X POST "https://api.headroomstudio.dev/s/main" --data "email=you+test@example.com"

# 204 with the CORS headers
curl -i -X OPTIONS "https://api.headroomstudio.dev/s/main" \
  -H "Origin: https://headroomstudio.dev" -H "Access-Control-Request-Method: POST"

# 400 page "This link is not valid"
curl -i "https://api.headroomstudio.dev/confirm?t=nope"
```

End to end: sign up on the site with a real address, open the email, press Confirm, and check
the contact in Resend -> Audience under the "Release news" segment.

## Rate limiting

1. **In-Worker, per IP** via the Cache API (see Abuse hardening). Approximate (per-colo,
   non-atomic), needs no binding, works on the Free plan. Over the limit a signup gets HTTP 429
   `{"error":"rate_limited"}`, a confirm gets a "Too many tries" page.
2. **Edge rate-limit rule** (`newsletter-proxy-throttle`): **Security -> Security rules ->
   Rate limiting rule**, expression
   `(http.host eq "api.headroomstudio.dev" and starts_with(http.request.uri.path, "/s") and http.request.method eq "POST")`,
   5 requests / 1 minute per IP, action **Block**, duration 1 hour. Do not use a challenge
   action on this path: the form submits via a background `fetch`, which cannot solve an
   interstitial challenge.

Resend's API limit (10 requests per second per team) is shared with the license server and
the import script.

## Moving subscribers in

`tools/import_contacts.py` imports a CSV of addresses into the segment (used once for the
MailerLite export, 2026-12). Dry run first; it prints counts and masked addresses only:

```sh
uv run _newsletter-proxy/tools/import_contacts.py ~/Downloads/subscribers.csv
uv run _newsletter-proxy/tools/import_contacts.py ~/Downloads/subscribers.csv --apply
```

New addresses are created subscribed in the segment, existing ones are added to it, and a
contact that unsubscribed in Resend is left alone. Delete the CSV afterwards and never commit
one.

## Notes

- Secrets live only as Worker secrets (`RESEND_API_KEY`, `CONFIRM_SECRET`, `TURNSTILE_SECRET`)
  and the Keychain, never in this repo.
- If JS or the Turnstile script is blocked, the form falls back to a graceful
  "email hello@headroomstudio.dev" message instead of failing silently. A no-JS native post
  gets a 303 to `/?subscribed=1` (or `=0`).
- The license server's release-news opt-in for buyers (`license-worker`) writes to the same
  segment with the same Keychain key.
