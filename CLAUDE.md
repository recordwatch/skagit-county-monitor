# Skagit Jail Roster — Project Context

## Pending verification
Built and merged but not yet seen in production. Remove an item once it's
confirmed, noting the date and evidence.
1. **Reappearance** (added 2026-12-10): the first real `REAPPEARED` line in a
   run log. Check that booking keeps its earlier release in
   `releaseReversals` and has no duplicate record.

## What it is
A public jail roster monitor for Skagit County, WA, built from the same
template as `recordwatch/clark-county-monitor`, `lewis-county-monitor` and
`cowlitz-county-monitor` (modeled on the Kitsap monitor). Scrapes the jail
roster, tracks bookings and releases, and serves a static site.

## Sources
- https://classic.skagitcountywa.gov/Reporting/JailRoster/ — one ~2.5 MB
  ASP.NET page; the county regenerates it every 15 minutes ("Report Run on").
  Each person is a name row (`tr#<num>Name`: last, first, middle, suffix,
  Name Number) followed by a hidden detail row (`tr#<num>`): incarceration
  date+time, scheduled release, housing, then one table per arrest (date,
  type, agency, location) with its charges (offense date, description,
  incident, court, court reference, bail amount/type, disposition).
- https://classic.skagitcountywa.gov/Reporting/JailRelease/ — same layout,
  people released in the past 48 hours, with "Release date" instead of
  "Scheduled Release" and **no Disposition column**. Regenerated **once a
  day at 6 a.m.**
- Only `classic.skagitcountywa.gov` needs to be reachable; the cloud dev
  environment allows that host explicitly.

## Architecture
- **Scraper:** `scrape.js` (orchestrator) + `scrapers/skagit.js` (Cheerio parsing), Node 20 built-in fetch
- **Schedule:** `.github/workflows/scrape.yml`, cron every 30 min (backup only — see Scheduling)
- **Storage:** JSON committed to `data/` — no server, no database
- **Frontend:** React + Vite in `frontend/`, built and pushed to the `gh-pages` branch

## Key facts / gotchas
- "Name Number" is a **per-person** number (also the VINE offender ID). A
  booking's `id` is `<nameNumber>-<incarceration datetime digits>`; the
  roster and release report share it, so releases match exactly.
- The county sometimes corrects an incarceration time after posting it
  (earlier or later; once a year typed as 2004). People already in custody
  are also matched by name number: a new time at or before the previous run
  (`status.json` `lastUpdated`) updates `bookedAt` in place (the `id` keeps
  the original time); a time after it is a new booking and the old one is
  released. A blank or unparseable time keeps the booking and its last good
  time. Release report rows are matched by the stored `id` or by the id of
  the current `bookedAt`. A report row is not added as report-only when it's
  the same stay as one we hold (same person, booked before we first saw ours
  and released after ours began), which happens when the county corrects the
  time after release. Before this (fixed 2026-12-07) corrections logged false
  releases plus duplicates; the existing ones (7 groups, one a chain of 3,
  and one report-only duplicate) are merged by `repairCorrectedBookings()`.
- Dates are `HH:MM:SS MM/DD/YY` (2-digit year) Pacific; stored as
  `YYYY-MM-DDTHH:MM:SS`, so they sort as strings.
- Charge columns are read **by header name**, because the release report
  omits Disposition.
- Arrests are not listed in date order on the page; they're sorted, and the
  earliest one sets `arrestingAgency` / `arrestType`.
- **Arrest Location is intentionally not stored** — it's often a street
  address and `data/` is public.
- Release: `releaseSource: 'official'` when the release report lists the
  same id, else `'observed'` (scrape time); retried for 3 days because the
  report only updates at 6 a.m. Only a release time that is a real time
  (`isLocalIso()` in `scrapers/skagit.js`: right shape and every part in
  range) counts, because `toLocalIso()` returns the county's raw text when
  it can't parse it (fixed 2026-12-27; before, "Pending" would have been
  stored as an official time; 0 bad values in the data then). A report row
  with an unreadable time is logged as `RELEASE TIME UNREADABLE` and ignored
  until it parses, so a report-only booking is added later.
- Bookings that start and end between two runs never reach the roster; the
  release report still lists them, so they're added with
  `fromReleaseReport: true` (no dispositions on those charges).
- Housing includes non-cell placements (ELECTRONIC HOME MONITORING, work
  release, community service work) — those people are counted as in custody
  because the county lists them.
- `bondTotal` sums every charge's bail amount; "Included" amounts are not
  counted.
- Court codes: SC Superior, DC District, BMC/MVMC/AMC/SWMC = Burlington /
  Mount Vernon / Anacortes / Sedro-Woolley Municipal; TC and UTC unknown.
- Safety: if the roster comes back empty, or more than 15% **and** more than
  5 of the people in custody last run are missing from it by name number,
  the run exits non-zero without marking anyone released (was a 50% head
  count drop until 2026-12-09). 15%, not the 10% Lewis and Clark use: a
  backtest of 1,652 runs (2026-10-01..12-09) found a real hour with 18 of
  197 people (9.1%) released after a normal 1-hour gap. A trip writes
  nothing, so it repeats every run until handled: for a real large drop, run
  the workflow by hand with `allow_large_drop` checked (`ALLOW_LARGE_DROP=1`).
  An empty roster is never accepted.
- Layout checks (`layoutProblems()` in `scrapers/skagit.js`, added
  2026-12-09), because name cells are read by position: every name row must
  have 5 cells ending in the name number, every person needs the
  Incarceration Date / Scheduled Release (report: Release date) / Jail
  Housing Location labels and an Arrest Date block, and every charges header
  must have the columns the parser reads. A changed roster fails the run
  with nothing written; a changed release report logs it and release times
  fall back to `observed` (retried for 3 days).
- Reappearance: if a booking marked released is listed again, it goes back
  to `in_custody`, the run logs `REAPPEARED`, and the undone release is kept
  in `releaseReversals` (`{ releasedAt, releaseSource, reversedAt }`, oldest
  first; added 2026-12-10, same as Clark, Lewis and Cowlitz). Before that the
  release was silently erased. 0 reversals in the data then.
- Tests: `npm test` (layout checks, the guard and reappearance: end-to-end
  runs of `scrape.js` against built pages in a throwaway `DATA_DIR`).

## Scheduling (important)
- GitHub's own `schedule:` cron is unreliable for small repos — Kitsap's
  measured gaps were 3–9 hours (median ~5.5 h), not 30 minutes.
- The real trigger is an external **cron-job.org** job that POSTs about
  every hour (measured 2026-12-21: median gap 1 hour over the last 100 runs) to
  `https://api.github.com/repos/recordwatch/skagit-county-monitor/actions/workflows/scrape.yml/dispatches`
  with body `{"ref":"main"}`.
- Each cron-job.org job has its own fine-grained GitHub token (Actions:
  read & write); it is not one shared token (corrected 2026-12-27). This
  repo's is **"skagit co"**, which **expires Aug 1, 2027** (matched by name in GitHub's token list on 2026-12-27; not yet confirmed from a run). After
  that, runs silently fall back to GitHub's slow schedule: renew it and
  update the job's `Authorization` header before then. To see which token a job sends, open its latest attempt's DETAILS in
  cron-job.org: GitHub's reply header `github-authentication-token-expiration`
  is that token's expiry date.

## Data files
- `data/change_log.json` — every booking ever seen, newest `bookedAt` first
- `data/stats.json` — precomputed stats (`stats.js`)
- `data/status.json` — `{ inCustody, lastUpdated, rosterReportRunAt }`

## Look
- Gray look since 2026-12-30, shared with wajaildata.org: palette in `frontend/src/theme.css` (from `mason-jail-roster` `GRAY_COLORS`), Barlow Condensed headings, Lato body, Cardo italic names in a lighter card, charcoal top bar, double line kept under the header
- Light only: dark mode and its toggle were removed (user's call); page is cream `#F2EFE6`, name cards `#FBF9F4`
- Red, yellow and green are only for data, never decoration; no blue
- Dates read like the dateline at the top (`prettyDateTime` and `longDateTime` in `frontend/src/format.js`)

## Local dev
- `ROSTER_HTML_FILE=r.html RELEASES_HTML_FILE=rel.html node scrape.js` parses saved pages
- Frontend: copy `data/*.json` into `frontend/public/data/`, then `cd frontend && npm run dev`
