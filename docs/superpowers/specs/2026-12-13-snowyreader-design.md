# Snowy Reader — design (approved 2026-12-13)

## Intent
A phone-first PWA at snowyreader.vercel.app for speed reading: the user types, pastes, or
photographs text and it flashes one word at a time (RSVP / "Spritz" style), each word aligned
on an optimal recognition point (ORP) letter shown in a contrasting color. No login, dark
black + dark-red theme, adjustable words per minute.

## Goals
- Input: typed, pasted (clipboard button), or OCR from a photo (camera or gallery).
- Reader: ORP-aligned word display with fixed guide ticks, play/pause (tap), back/forward a
  sentence, scrub bar, time remaining, WPM 100–1000, punctuation pauses, long-word slowdown,
  short ramp-up when starting.
- Library of saved texts in IndexedDB, each remembering its reading position.
- The in-progress draft and all settings persist in IndexedDB.
- Installable, works offline (service worker).

## Non-goals
Accounts, sync between devices, server-side anything, paid APIs.

## Approaches considered
- **Static vanilla JS (chosen)** — no build step, tiny, Vercel serves files directly.
- Vite + vanilla — adds tooling with no real benefit at this size.
- React/Next — heavyweight for three screens.

OCR: **Tesseract.js loaded lazily from jsDelivr** (free, on-device, ~few MB first use).
Cloud OCR APIs rejected (cost / keys).

## Decisions
- Default 300 WPM; pauses: sentence ×2.2, paragraph ×2.6, clause ×1.5; words > 8 chars +0.3.
- Words > 13 chars are split (at hyphens first, then into chunks with a trailing "-").
- ORP index by core word length: 1→0, 2–5→1, 6–9→2, 10–13→3, else 4.
- Pivot sits ~40% from the left (grid 2fr/auto/3fr) so longer word tails fit on phones.
- Screen wake lock while playing; auto-pause when the app is hidden.
- Deployed from GitHub `SnowyNBHD/snowyreader` main via a Vercel project named `snowyreader`.
