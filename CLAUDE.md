# CLAUDE.md

Context for working on the headroom-website repository.

## Project Overview

Static website for **Headroom Studio** (headroomstudio.dev), Krzysiek's indie macOS software label. It serves marketing pages, guides, FAQs, API docs, release notes, a blog, and Sparkle appcast feeds for three shipping apps — **Lyra**, **Audita**, **Specula** — plus redirect stubs for **Auris** (renamed to Audita 2026-05-08; `auris/` pages redirect and its appcast points users at the rename).

**Stack:** Plain HTML + one shared stylesheet + a handful of vanilla JS helpers. No build step, no dependencies, nothing to install. Hosted on GitHub Pages with custom domain `headroomstudio.dev` via Cloudflare DNS. The four apex `A` records are **Proxied** since 2026-11-02 so the `releases-worker` can count Sparkle update checks on `/<app>/appcast.xml` (see `headroom/releases-worker/SETUP.md`); `www` stays DNS only. Push to `main` deploys in ~1-2 min.

**Contact:** hello@headroomstudio.dev (iCloud Mail with custom domain).

App facts (features, versions, pricing) live in each app's repo `CLAUDE.md` — don't restate them here. Studio-wide invariants (appcast URLs, Lemon Squeezy, R2) live in `headroom/CLAUDE.md`.

## Repo Structure

```
headroom-website/
├── index.html              # Homepage - app rows + About + activity feed + newsletter
├── 404.html                # Standalone (embeds its own CSS; tokens mirror headroom.css §1)
├── headroom.css            # THE shared stylesheet (see Styling)
├── lightbox.js             # Shared click-to-zoom w/ prev-next; self-contained (injects own CSS)
├── faq-search.js           # Live search + category chips on the FAQ pages
├── newsletter.js           # Subscribe form → first-party Cloudflare Worker proxy
├── activity-feed.js        # "Recent" feed built from appcast.xml files + blog index
├── sitemap.xml             # Maintained BY HAND - add new pages (see Sitemap and robots)
├── tools/check-sitemap.sh  # Verifies sitemap.xml matches the pages on disk
├── tools/stamp-assets.sh   # Stamps every local .css/.js link with a content hash (see Asset stamps)
├── robots.txt              # Disallows appcasts (wildcard) + /assets/screens/
├── CNAME                   # headroomstudio.dev
├── favicon.ico / favicon-{16,32,48}x*.png / apple-touch-icon.png / headroom-mark*.svg
├── og-headroom.png         # OG image for homepage (1200×630)
│
├── lyra/                   # Per-app folder: index, faq, guide, api, privacy,
├── audita/                 #   releases, appcast.xml, icon.png, og.png, screenshots
├── specula/                #   (+ 9 use-case pages specula/{mastering,compare,...}.html
│                           #    + meter-demo.js, the live-meter demo for specula/index.html)
├── auris/                  # Frozen post-rename stubs - redirect to audita/
│
├── blog/                   # index.html, blog.css, feed.xml (RSS), one HTML per post
├── assets/screens/         # Unlisted screenshots for forum posts (see its README)
├── gen_app_banners/        # Node script: OG + landing thumbnails (see its README)
└── _newsletter-proxy/      # Cloudflare Worker on api.headroomstudio.dev (see its README)
```

**Videre is not on `main`.** Its pages live on the `feat/videre-page` branch and stay off the live site until launch: the whole `videre/` folder, its sitemap rows, the `.patcat` pattern-catalogue styles in `headroom.css`, its `gen_app_banners` entry. Work on them on that branch; merge it into `main` on release day, and run the positioning sweep in the Rules section when you do.

## Styling

Three tiers — know which one you're editing:

1. **`headroom.css`** — shared by all marketing pages, FAQs, privacy pages, releases, and the blog. Numbered sections (§1 Tokens … §17 Responsive). §12 has the app-detail components, the "Marketing texture" block before §13 has `.statband`/`.stat`, `.term`, `.specs`/`.spec`, `.faq-acc`, and the signal-flow diagram kit (`.diagram` + `.dg-*` classes for inline SVG) — reuse these, don't re-invent. Each diagram figure holds two SVG renderings of the same flow, `.diagram__wide` and `.diagram__tall`; §17 swaps them at 640px, so edit both when changing a diagram. Placements: the three app index pages, the pairing blog post, and the compare / podcast / audiobook workflow pages; audita/index carries two (pairing flow + NIOSH dose ladder). The live-meter demo kit (`.mdemo` + in-SVG `.mdemo-*` classes) styles the BS.1770 demo on `specula/index.html`: the figure ships a **baked final state** (full SVG curves + readout values, so it reads complete without JS) and `specula/meter-demo.js` replays it live — after any DSP change, run the meter to the end in a browser and copy the finished `.mdemo__svg` polylines and readout values over the baked ones. Design-system brief: `headroom/DESIGN-SYSTEM.md`.
2. **`blog/blog.css`** — blog-only additions, loaded *after* headroom.css on blog pages.
3. **Embedded styles** — the guide and API pages are self-contained: they embed their own docs taxonomy (`.toc`, `.note`, `.screenshot-*`, `guide-section`, `prose`, `hr-rework`). `404.html` also embeds everything; its `:root` values mirror headroom.css §1 and must be kept in sync by hand.

Tokens (palette, radii, fonts) live in `headroom.css` §1 — read them there, don't trust docs to be current. Typography is the **system stack** (SF Pro via `-apple-system`, SF Mono via `ui-monospace`) — no webfont CDN, don't reintroduce one. **Glass chrome rule: glass is for floating chrome (sticky nav pill, chips, secondary buttons, control bars), content surfaces stay solid** — every glass element needs the `prefers-reduced-transparency` fallback (shared block at the bottom of headroom.css; embedded-style pages carry their own). The nav markup pattern is `<div class="container nav-shell"><nav class="nav">…</nav></div>` as a **direct child of `<body>`** — sticky binds to the parent box, so a nav inside a content container stops sticking the moment that container scrolls past; the body-level shell is what makes it pin for the whole page.

**Copy rules:** no em-dashes anywhere in user-facing output (spaced hyphens instead; the md→html guide mirror step converts them). Scrub all new copy against `headroom/claude-skills/ai-tell-scrub/SKILL.md`.

## Shared JS helpers

Each file's header comment documents its container contract — read it before wiring a page. All are plain script tags at the end of `<body>`, no modules, no build. Every local `<link>`/`<script>` carries a `?v=<hash>` stamp; see Asset stamps below.

| File | What it does | Used on |
|---|---|---|
| `lightbox.js` | click-to-zoom with prev/next; targets `.shot img`, `img.screenshot-full`, `.screenshot-row img`, `.figure img`; injects its own overlay + styles | every page with zoomable images — do NOT add per-page lightboxes |
| `faq-search.js` | search box + category chips over `.faq-group` markup | lyra + audita FAQ |
| `newsletter.js` | posts the subscribe form to `api.headroomstudio.dev/s/<list>` (Worker → Resend, double opt-in) with a Turnstile token | homepage, blog, app pages |
| `activity-feed.js` | merges appcast releases + blog posts into the `[data-feed]` container, newest first | homepage, app pages |
| `instruments.js` | the apps' own readouts drawn live: Lyra's volume HUD (`[data-hud]`, keys work), Audita's pinned window (`[data-pin]`, every number computed from one synthetic session by the app's rules, with the app's own alerts where its detectors fire) and Specula's capture walkthrough (`[data-walk]`, a frame of real captures, two per workflow where before and after both exist). The homepage is one `.tile-app` section per app (head, actions, the face drawn large, four facts); `wireTiles` moves each app's icon into the nav once its section has scrolled past. The scroll-driven stories live on the app pages. A `.trig` above an instrument shows an incoming trigger (Spotlight, Shortcut, URL, Focus), a `.notif` the app's notification. A `.scrolly[data-instrument]` section pins one beside steps; the step level with it (phone: just under the pinned strip) sets its `data-state`. Reduced motion: no load moment, no transitions | homepage, lyra/index, audita/index, specula/index |
| `guide-toc.js` | sidebar-TOC upgrades for long guides: injects a fuzzy search field (titles fuzzy, body text substring, subhead deep-links) and scroll-spies the current section and subhead; wants `nav.toc[data-guide-toc]`; layout (sticky rail >=1100px, static card below) lives in the page's own CSS. Indexes **direct-child `li` only**, so a nested `.toc-sub` is not mistaken for a section. A page that ships its own static `.toc-sub` owns those nodes: search filters them and never rebuilds them; a page without one gets sub-entries derived from its h3s while a search runs (what every current guide does). Shell furniture - not part of the md mirror | all three guides + both API pages (a value on `data-guide-toc` overrides the search placeholder) |
| `specula/meter-demo.js` | live BS.1770-4 meter demo: synthesizes a deterministic 30 s program and meters it in JS (K-weighting, gated integrated, 4× true peak); auto-inits every `.mdemo`; under reduced motion stays static and hides Run | `specula/index.html` only |

## Guides mirror app repos

- `lyra/guide.html` mirrors `Lyra/USER-GUIDE.md`; `specula/guide.html` mirrors `Specula/USER-GUIDE.md`. **Edit the markdown in the app repo, then re-mirror.** The md sources use em-dashes; the mirror step converts them to spaced hyphens — preserve that. The masthead (h1/lede) is website furniture, not in the md — edit it HTML-side.
- `audita/guide.html` has **no markdown source** — edit the HTML directly.

## Releases and appcasts

Each app folder has `appcast.xml` (Sparkle feed, served at `headroomstudio.dev/<app>/appcast.xml` — update instructions in comments inside) and `releases.html` (human-readable notes). DMGs are hosted on Cloudflare R2 at `releases.headroomstudio.dev`, never in this repo. Release-day website work runs through the **release-cut** skill and the **website-updater** agent.

## OG / banner images

`gen_app_banners/` is a standalone Node script producing OG images (1200×630) and landing thumbnails in the house style, rendered at 2× for Retina. See its README for install/run. (The old `generate_og_images.py` is gone.)

## External services

- **GitHub Pages** — hosting; deploys on push to `main`
- **Cloudflare** — DNS (apex proxied, SSL/TLS mode **Full**, Always Use HTTPS on; never Flexible, which loops with GitHub's HTTPS redirect, and never Full strict, which breaks the day GitHub can't renew its certificate behind the proxy), the `releases-worker` route on the appcasts, R2 for DMGs, Workers for the newsletter proxy, Turnstile for form abuse protection, Web Analytics
- **Stripe (Managed Payments, "Sold through Link")** — checkout and merchant of record for all apps; Buy buttons go through `licenses.headroomstudio.dev/buy/<app>` (the license server's BUY_URLS picks the checkout). Lemon Squeezy sold everything before the switch and is still named for those purchases in the privacy pages and terms. Licenses live on Headroom's license server (`headroom/license-worker`); lost keys: `licenses.headroomstudio.dev/find`
- **Resend** — newsletter backend since 2026-12 (replaced MailerLite), reached only server-side via the Worker, which runs its own double opt-in: one list, the "Release news" segment, for every form (`_newsletter-proxy/README.md`). Also sends the license key emails from the license server
- **Sparkle** — macOS auto-update framework consuming the appcasts

## Adding a new app

1. Create `your-app/` mirroring an existing app folder (index, faq, privacy, releases, appcast.xml, icon, og)
2. Add the app row to the homepage grid and, if it should appear in the feed, to the `data-feed-apps` list
3. Generate the OG image + thumbnail with `gen_app_banners/`
4. Add every new page to `sitemap.xml` (hand-maintained) and run `./tools/check-sitemap.sh` (see Sitemap and robots)
5. Link `../headroom.css` and reuse its components; guides/API pages may embed their own styles per the existing pattern; run `./tools/stamp-assets.sh` once the page links its CSS and JS
6. Include the full favicon set (`favicon.ico` 48x48, svg, 32, 16, apple-touch) in `<head>`
7. **Add the Cloudflare Web Analytics snippet to the `<head>` of every new HTML page** (see Analytics). Currently on all 41 pages — keep it at 100%.
8. **If the app breaks a studio-wide positioning line, sweep them all.** The site currently says "audio" / "sound" in: homepage `<title>` + meta/og descriptions, the homepage hero ("Mac apps for audio work."), the About paragraph ("macOS tools for audio work"), `og-headroom.png` and the social headers ("Precision audio tools for macOS" - regenerate via `gen_app_banners/`, one command each). **Videre (video) is the known future case** - when it ships, these all need a wording pass; candidate direction: "Precision tools for macOS" or "sound and picture".

## Sitemap and robots

`sitemap.xml` is hand-maintained. **Any PR that adds, renames, or removes a page updates it in the same PR.** This is the step that historically gets forgotten (`specula/repair.html` shipped 2026-08-01 and sat unlisted until 2026-08-05).

Run the checker before opening the PR:

```bash
./tools/check-sitemap.sh
```

It diffs the sitemap against the `.html` files on disk in both directions and validates the XML. Exits non-zero on a mismatch, so it also works as a pre-push hook or CI step.

- **`lastmod` tracks the last content change, not site-wide restyles.** A design or nav sweep that touches every page is not a reason to bump every date; Google discounts `lastmod` it finds unreliable.
- **`priority` convention:** home 1.0, app landing 0.9, guide/API 0.7, workflow + FAQ + releases 0.6, blog posts 0.6, blog index 0.8, privacy 0.4.
- **Deliberate exclusions** (keep the `EXCLUDE` list in the script and the header comment in `sitemap.xml` in sync): `404.html`, `auris/*`, `blog/pairing-auris-and-lyra.html`, `gen_app_banners/*`.

**robots.txt** blocks appcasts with one wildcard, `Disallow: /*/appcast.xml`, so a new app is covered the day it ships. The rule it replaced enumerated Lyra and Audita only and had already drifted past Specula and Auris. Wildcards are standard (RFC 9309), and Sparkle ignores robots.txt entirely, so blocking the feeds never affects in-app updates.

**Keeping a page out of the index means `noindex`, not `Disallow`.** The two do different jobs: `Disallow` stops the crawl, and a page that is never crawled is a page whose `noindex` is never read, so an already-indexed URL can linger. All four `auris/` pages carry `<meta name="robots" content="noindex,follow">` and are deliberately left crawlable for exactly that reason. Never add `Disallow: /auris/`. `Disallow` is the right tool only for non-HTML files that cannot carry a meta tag (the appcasts, `assets/screens/`), since GitHub Pages cannot set an `X-Robots-Tag` header.

## Asset stamps

GitHub Pages serves `.css` and `.js` with `max-age=14400` (four hours) and HTML with ten minutes, and Cloudflare caches on top of that. A stylesheet change shipped bare meets the old copy in every browser that visited that day. So every local stylesheet and script link carries a content hash, `headroom.css?v=e67a5e09`, written by:

```bash
./tools/stamp-assets.sh
```

Run it before opening any PR that touches a `.css` or `.js` file (idempotent, rewrites only links whose target changed; `gen_app_banners/` is skipped). `./tools/stamp-assets.sh --check` exits non-zero when a link is stale, the same shape as the sitemap checker. CDN URLs (Turnstile, the analytics beacon) are left alone. A changed file gets a new URL, so no purge is needed on either cache.

## Analytics

Every public-facing HTML page must include the Cloudflare Web Analytics snippet in its `<head>`. Paste this verbatim, just before `</head>`:

```html
    <!-- Cloudflare Web Analytics --><script defer src='https://static.cloudflareinsights.com/beacon.min.js' data-cf-beacon='{"token": "b17689e9a2d3478cb704287beb955f48"}'></script><!-- End Cloudflare Web Analytics -->
```

**Why JS Snippet mode** (not dashboard auto-injection): the snippet predates the proxy and works regardless of it. Now that the apex is proxied, leave dashboard auto-injection **off**; with the snippet already on every page it would count each view twice. Captures pageviews, uniques, referrers, top pages/devices/countries. No cookies, no PII, no GDPR banner. Dashboard: `dash.cloudflare.com` → Analytics & Logs → Web Analytics.

**Verifying:** after deploying a new page, visit it once and check the dashboard within ~5 min — a missing pageview means a missing or malformed snippet.

**Don't add Google Analytics or other heavy trackers** — cookie banner, page weight, wrong fit for the brand. If conversion goals are ever needed, use Plausible or Fathom instead.

## Key decisions

- **No build tools** — intentional; plain HTML/CSS is easy to maintain and fast to ship. The one pre-commit step is `tools/stamp-assets.sh`, a hash on each asset link, so a stylesheet change never meets a cached copy (2026-11-05: the rework went live with the new HTML against a four-hour-cached old `headroom.css`)
- **One shared stylesheet** — pages moved off per-page embedded CSS to `headroom.css`; only guides/API/404 still embed styles, deliberately
- **One shared lightbox** — `lightbox.js` everywhere; inline copies were removed in the 2026-07 rework
- **System fonts + liquid-glass chrome** — 2026-07 design refresh: SF system stack (no webfonts), sticky glass nav on every page, glass on chips/badges/secondary buttons; periwinkle accent kept (it matches the app icons; the AI-default look was the Inter+violet+glow ensemble, not the hue)
- **Lists, not cards; sentence case, not tracked capitals (2026-11)** - the frontend-design pass: no radial glows, no waveform band, no badge walls, no status pills, no arrows on link text, no middle-dot meta strings, no card boxes for lists (app rows, doc links, stats, callouts are rows and asides with hairlines). `.eyebrow` and `.label` are sentence-case text at reading size; monospace is for code and the in-page app mockups only. Picture frames and code blocks keep their borders. The checklist lives in the `frontend-design` plugin skill; run it before adding a new page pattern
- **Cloudflare proxy ON for the apex (2026-11-02)** — the `releases-worker` counts appcast checks for active-install numbers; SSL mode Full keeps GitHub Pages TLS working behind it. Rollback: set the apex `A` records back to DNS only, which only stops the counting
- **Per-app folder structure** — keeps root clean as apps accumulate
- **Auris pages stay up** — old links and the old appcast must keep resolving post-rename
- **`assets/screens/` is unlisted, not private** — hotlinkable for forum posts, excluded from sitemap + robots
