# Console review · synthetic fixtures

The same five local routes are shown on each side: one online, one offline, one with an old probe, one awaiting a first probe and one not monitored. The older console counts the stale success as online. The revised view separates it from current results. An unavailable probe service now shows an unknown result and a retry, not a false “monitoring off” verdict.

Before: `13cfec9da2a845f0241a7ddb6a7a434aee19787f`. After: `2e71bac69602f65998314f4533ea886ce86b8737` (tested application revision, before adding these files).

## Matched views

Screenshots use a fresh Chinese-language browser profile, 1× pixels and reduced motion. Traffic, host labels, access state, timings and probe history are local examples, not production measurements. Links open full-resolution viewport captures.

| Viewport · theme | Overview | Second state |
| --- | --- | --- |
| 320×568 · dark | [before](before/320-dark-overview.webp) / [after](after/320-dark-overview.webp) | Probe service unavailable · [before](before/320-dark-partial.webp) / [after](after/320-dark-partial.webp) |
| 320×568 · light | [before](before/320-light-overview.webp) / [after](after/320-light-overview.webp) | No routes · [before](before/320-light-empty.webp) / [after](after/320-light-empty.webp) |
| 390×844 · dark | [before](before/390-dark-overview.webp) / [after](after/390-dark-overview.webp) | Route load failed · [before](before/390-dark-failed.webp) / [after](after/390-dark-failed.webp) |
| 390×844 · light | [before](before/390-light-overview.webp) / [after](after/390-light-overview.webp) | Node details · [before](before/390-light-details.webp) / [after](after/390-light-details.webp) |
| 1440×900 · dark | [before](before/1440-dark-overview.webp) / [after](after/1440-dark-overview.webp) | Probe service unavailable · [before](before/1440-dark-partial.webp) / [after](after/1440-dark-partial.webp) |
| 1440×900 · light | [before](before/1440-light-overview.webp) / [after](after/1440-light-overview.webp) | Command palette · [before](before/1440-light-palette.webp) / [after](after/1440-light-palette.webp) |

New states: [Pending filter](after/390-dark-pending.webp) · [Probe retry recovered](after/320-dark-refreshed.webp) · [Route retry recovered](after/390-dark-retried.webp).

## What changed in the checks

| Gate | Before | After |
| --- | ---: | ---: |
| Repository tests | 435 passed · 2 skipped · 0 failed | 463 passed · 2 skipped · 0 failed |
| axe scans with a violation | 36 / 118 | 0 / 130 |
| Document-width overflows | 0 | 0 |
| Skip links that kept the current page and focused main | 0 / 12 | 12 / 12 |
| Mobile states with a measured control smaller than 44×44 | 68 / 80 | 0 / 88 |

Two repeated causes explain the 36 failing baseline scans: the desktop shortcut’s accessible name omitted its visible label (30), and the command list was not keyboard-scrollable (6). The extra 12 candidate scans cover the pending filter and recovery after probe retry in each viewport/theme combination.

- Chromium 158.0.8127.0 and axe-core 4.14.1 (WCAG A/AA tags through 2.2). Each run included ten console pages, login and required-field state, no data, failed and recovered reads, node details, search with no match, command palette and the phone menu where present. Keyboard checks included Enter, Escape, focus return, the legacy stats link and skip links on Stats and Nodes. Touch measurements use enabled, rendered controls, a wrapping label for checkboxes/radios, and the active dialog when modal. The compact desktop layout is not held to the phone size threshold.
- In every candidate session, filters showed 1 online, 1 offline, 2 pending and 1 unmonitored. A synthetic probe read failure left monitoring off for the disabled route and showed unknown health only for the four monitored routes. Synthetic probe and route failures were retried separately; each restored all five rows.
- Node 26.15.0, offline lockfile install, `npm run verify` (build, lint, snapshots, token checks, tests) and `npm run laws` passed on both sides. Isolated Bend 2.0.36 checked 15 proofs and regenerated both JavaScript outputs byte-for-byte. The separate optional `--verdict` recheck is not claimed: Lean 4.34.0 was unavailable.
- Source entry, bundled Worker and obfuscated artifact ran against in-memory SQLite and synthetic responses: login, dashboard, both static references, conditional 304, timing 204, route and probe reads, a public-info response and a five-byte 206 stream. An upstream private image had a public cache directive on the old build and retained private/no-store on the new one. A simulated write returning 503 came back as 502 before; the new build retained 503 and Retry-After. Both made exactly one upstream write attempt.
- Wrangler 4.98.0 local dry runs used only the public `wrangler.toml`; each emitted Worker matched the local obfuscated file. Both entries export only `fetch`, cron lists are empty, and no Telegram integration was found in the active source. No service credentials, live services, external CDN scripts, account operations, deployment or real customer records were used.

## Limits

The two existing Node skips cover `persistHarvestedToken` with a native D1 binding and the runtime WebSocket upgrade. An in-memory adapter and mocked requests are not Cloudflare runtime, cache or upstream tests. No real account, physical phone, screen reader, remote browser or external service integration was tested. Automated scans are not an accessibility certification.

Image integrity: [SHA-256 checksums](SHA256SUMS).
