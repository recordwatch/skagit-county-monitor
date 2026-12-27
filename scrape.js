import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { fetchRoster, fetchReleaseReport, bookingId, isLocalIso } from './scrapers/skagit.js';
import { nowLocalIso } from './utils.js';
import { buildStats } from './stats.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// DATA_DIR lets the tests run the real scraper against a throwaway folder.
const STORAGE_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(STORAGE_DIR, { recursive: true });

const LOG_FILE    = path.join(STORAGE_DIR, 'change_log.json');
const STATS_FILE  = path.join(STORAGE_DIR, 'stats.json');
const STATUS_FILE = path.join(STORAGE_DIR, 'status.json');

// If more than this share (and more than MAX_DROP_PEOPLE) of the people in
// custody last run are missing from the roster by name number, assume the
// page is broken or partial, not a mass release, and stop without writing.
// 15%, not Lewis's 10%: Skagit's busiest real hour (backtest of 1,652 runs,
// 2026-10-01..12-09) released 18 of 197 people (9.1%) after a normal 1-hour
// gap. ALLOW_LARGE_DROP=1 (the workflow's allow_large_drop input) accepts a
// real large drop.
const MAX_DROP_RATIO = 0.15;
const MAX_DROP_PEOPLE = 5;

// The release report covers 48 hours and is regenerated once a day at 6 a.m.,
// so an official release time can show up ~30 hours after we notice someone
// is gone. Keep retrying the match for 3 days.
const RELEASE_MATCH_DAYS = 3;

function readJSON(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (e) {
    console.error(`Could not parse ${file}: ${e.message}`);
    process.exit(1); // never overwrite history with an empty array
  }
  return fallback;
}

function writeJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

// Booking times are stored as "YYYY-MM-DDTHH:MM:SS" (Pacific local).
const VALID_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;

// One-time repair of bookings split before the name-number match existed:
// the county corrected the incarceration time, so the old record was released
// (falsely, always 'observed') and a duplicate was booked in the same run.
// 743719 was corrected twice, so it is a chain of three. Each group is merged
// into its first record: id, firstSeen and baseline from the first; booking
// time, status, release, charges, arrests and housing from the last. The
// later rows are removed. Runs every time but only acts while every row
// exists and still looks split, so it's safe to repeat.
// Groups found on main 7fc6359 (2026-12-07).
const SPLIT_BOOKINGS = [
  ['61985-20261202130000',  '61985-20261202180000'],
  ['63670-20261124160000',  '63670-20261124171400'],
  ['455992-20041014231000', '455992-20261014231000'],
  ['537161-20261202214000', '537161-20261202164000'],
  ['685982-20261015122103', '685982-20261015115500'],
  ['703022-20261105104946', '703022-20261105092500'],
  ['743719-20261117122409', '743719-20261117120500', '743719-20261117124500'],
];

// One-time repair of a stay logged twice: the roster record, and a
// report-only record added after the county corrected the incarceration time
// on a later release report. [roster id, report-only id]. The roster record
// keeps its id, firstSeen, charges (they have dispositions) and release, and
// takes the report's corrected booking time (user's choice, 2026-12-07).
const REPORT_DUPLICATES = [
  ['691841-20261015013200', '691841-20261015023600'],
];

// Same stay: a report row for this person whose booking started before we
// first saw ours on the roster and ended after ours started. One person's
// bookings can't overlap, so it must be the booking we already have.
function sameStay(entry, person) {
  return entry.nameNumber === person.nameNumber && !entry.fromReleaseReport &&
    person.bookedAt < entry.firstSeen && (person.releasedAt || '') > (entry.bookedAt || '');
}

function repairCorrectedBookings(log) {
  for (const ids of SPLIT_BOOKINGS) {
    const rows = ids.map(id => log.find(e => e.id === id));
    if (rows.some(r => !r)) continue;
    const looksSplit = rows.every((cur, i) => {
      if (i === 0) return true;
      const prev = rows[i - 1];
      return prev.nameNumber === cur.nameNumber && prev.status === 'released' &&
        prev.releaseSource === 'observed' && prev.releasedAt === cur.firstSeen &&
        cur.bookedAt < prev.firstSeen;
    });
    if (!looksSplit) {
      console.error(`  REPAIR SKIPPED: ${ids.join(' / ')} no longer look like one booking split up`);
      continue;
    }
    const [orig, ...dups] = rows;
    const last = dups[dups.length - 1];
    Object.assign(orig, {
      name: last.name,
      bookedAt: last.bookedAt,
      scheduledRelease: last.scheduledRelease,
      location: last.location,
      arrests: last.arrests.length ? last.arrests : orig.arrests,
      charges: last.charges.length ? last.charges : orig.charges,
      bondTotal: last.charges.length ? last.bondTotal : orig.bondTotal,
      arrestingAgency: last.charges.length ? last.arrestingAgency : orig.arrestingAgency,
      arrestType: last.charges.length ? last.arrestType : orig.arrestType,
      status: last.status,
      releasedAt: last.releasedAt,
      releaseSource: last.releaseSource ?? null,
    });
    for (const dup of dups) log.splice(log.indexOf(dup), 1);
    console.log(`  REPAIRED: merged ${dups.map(d => d.id).join(', ')} into ${orig.id} (corrected booking time, false release removed)`);
  }

  for (const [rosterId, reportId] of REPORT_DUPLICATES) {
    const entry = log.find(e => e.id === rosterId);
    const dup = log.find(e => e.id === reportId);
    if (!entry || !dup) continue;
    if (!dup.fromReleaseReport || entry.status !== 'released' ||
        entry.releasedAt !== dup.releasedAt || !sameStay(entry, dup)) {
      console.error(`  REPAIR SKIPPED: ${rosterId} / ${reportId} no longer look like one stay logged twice`);
      continue;
    }
    entry.bookedAt = dup.bookedAt;
    log.splice(log.indexOf(dup), 1);
    console.log(`  REPAIRED: merged report-only ${reportId} into ${rosterId} (same stay, corrected booking time)`);
  }
}

async function run() {
  const now = nowLocalIso();
  console.log(`[${now}] Running scrape...`);

  // change_log.json is every booking we've ever seen, newest booking first.
  // Entries are updated in place (charges, housing, release).
  const log = readJSON(LOG_FILE, []);
  const isFirstRun = log.length === 0;

  let roster;
  try {
    roster = await fetchRoster();
  } catch (err) {
    console.error('Roster fetch failed:', err.message);
    process.exit(1);
  }
  const inmates = roster.people;

  repairCorrectedBookings(log);

  // When the previous run finished. A booking time at or before it was already
  // on the page last run, so a changed time on a known person is a correction.
  const prevRunAt = readJSON(STATUS_FILE, {}).lastUpdated || null;

  const byId = new Map(log.map(e => [e.id, e]));
  const wasInCustody = log.filter(e => e.status === 'in_custody');
  // The name number is per person and a person has one open booking, so
  // people already in custody are also matched by number. Otherwise a booking
  // time the county corrects changes the id and logs a false release plus a
  // duplicate booking (8 times between 2026-10-15 and 2026-12-02).
  const inCustodyByNumber = new Map(wasInCustody.map(e => [e.nameNumber, e]));

  // Counting missing name numbers, not the head count, also catches junk new
  // rows that would hide the losses.
  const listedNumbers = new Set(inmates.map(i => i.nameNumber));
  const missing = wasInCustody.filter(e => !listedNumbers.has(e.nameNumber)).length;
  const bigDrop = missing > MAX_DROP_PEOPLE && missing > wasInCustody.length * MAX_DROP_RATIO;
  if (inmates.length === 0 || (bigDrop && process.env.ALLOW_LARGE_DROP !== '1')) {
    console.error(`Got ${inmates.length} inmates; ${missing} of the ${wasInCustody.length} in custody last run are missing — skipping diff to avoid false releases. If this is a real drop, run the workflow by hand with allow_large_drop.`);
    process.exit(1);
  }
  if (bigDrop) console.log(`  ALLOW_LARGE_DROP: accepting ${missing} of ${wasInCustody.length} missing (${inmates.length} listed).`);

  const currentIds = new Set();
  let newCount = 0;

  for (const inmate of inmates) {
    let existing = byId.get(inmate.id);
    if (!existing) {
      const open = inCustodyByNumber.get(inmate.nameNumber);
      if (open && !VALID_TIME.test(inmate.bookedAt || '')) {
        // A blank or unparseable time is not evidence of a new booking: keep
        // the booking we have and its last good time.
        console.log(`  BOOKING TIME UNREADABLE: ${inmate.nameNumber} shows ${JSON.stringify(inmate.bookedAt)}; keeping ${open.bookedAt}`);
        existing = open;
      } else if (open && prevRunAt && inmate.bookedAt <= prevRunAt) {
        // Same person, a time that was already past at our last run: the
        // county corrected the booking we already have (earlier or later).
        // A time after our last run means they were released and booked
        // again in between: a new booking, and the old one is released below.
        // Log only a real change: a repaired booking keeps its original id, so
        // it comes through here every run with the time it already has.
        if (open.bookedAt !== inmate.bookedAt) {
          console.log(`  BOOKING TIME CORRECTED: ${inmate.nameNumber} ${open.bookedAt} -> ${inmate.bookedAt}`);
        }
        open.bookedAt = inmate.bookedAt;
        existing = open;
      }
    }
    const key = existing ? existing.id : inmate.id;
    if (currentIds.has(key)) continue;
    currentIds.add(key);
    const { releasedAt, ...fields } = inmate;

    if (!existing) {
      console.log(`  NEW: ${inmate.name} (${inmate.nameNumber})`);
      const entry = {
        ...fields,
        status: 'in_custody',
        firstSeen: now,
        releasedAt: null,
        releaseSource: null,
        // true = already in jail when monitoring started, so we didn't watch
        // this booking happen. Stats use it to avoid skewed "new booking" counts.
        baseline: isFirstRun
      };
      log.push(entry);
      byId.set(entry.id, entry);
      newCount++;
      continue;
    }

    // Listed again after we marked it released: undo the release, but keep
    // it in releaseReversals (oldest first) so the history shows it.
    // Before 2026-12-10 the release was silently erased.
    if (existing.status === 'released') {
      console.log(`  REAPPEARED: ${inmate.name} (${inmate.nameNumber}), released ${existing.releasedAt} (${existing.releaseSource})`);
      existing.releaseReversals = [
        ...(existing.releaseReversals || []),
        { releasedAt: existing.releasedAt, releaseSource: existing.releaseSource, reversedAt: now },
      ];
    }

    // Still in custody: refresh fields that change during a stay. Keep old
    // charges if the page shows none, so a flaky render never wipes good data.
    existing.status = 'in_custody';
    existing.releasedAt = null;
    existing.releaseSource = null;
    existing.name = inmate.name;
    existing.location = inmate.location;
    existing.scheduledRelease = inmate.scheduledRelease;
    existing.arrests = inmate.arrests.length ? inmate.arrests : existing.arrests;
    if (inmate.charges.length) {
      existing.charges = inmate.charges;
      existing.bondTotal = inmate.bondTotal;
      existing.arrestingAgency = inmate.arrestingAgency;
      existing.arrestType = inmate.arrestType;
    }
  }

  // Release times come from the release report, matched by name number +
  // incarceration time (the same id). Fall back to the scrape where they
  // went missing, and retry the match on later runs.
  const report = await fetchReleaseReport();
  // Only a time that parses counts: a row showing "Pending" or a bare date is
  // left out (logged), so it can't be stored as official, and a report-only
  // booking is added once its time parses.
  for (const p of report.people) {
    if (p.releasedAt && !isLocalIso(p.releasedAt)) {
      console.log(`  RELEASE TIME UNREADABLE: ${p.id} shows ${JSON.stringify(p.releasedAt)}; not used until it parses`);
    }
  }
  const reportById = new Map(report.people.filter(p => isLocalIso(p.releasedAt)).map(p => [p.id, p]));
  // A corrected booking keeps its original id, but the report uses the
  // county's current time, so also look it up by the id that time gives.
  const reportFor = entry =>
    reportById.get(entry.id) || reportById.get(bookingId(entry.nameNumber, entry.bookedAt)) || null;

  let releasedCount = 0;
  for (const entry of wasInCustody) {
    if (currentIds.has(entry.id)) continue;
    const official = reportFor(entry);
    console.log(`  RELEASED: ${entry.name} (${entry.nameNumber})${official ? ` at ${official.releasedAt}` : ''}`);
    entry.status = 'released';
    entry.releasedAt = official?.releasedAt || now;
    entry.releaseSource = official ? 'official' : 'observed';
    releasedCount++;
  }

  const cutoff = new Date(Date.now() - RELEASE_MATCH_DAYS * 86_400_000).toISOString().slice(0, 10);
  for (const entry of log) {
    if (entry.status !== 'released' || entry.releaseSource !== 'observed') continue;
    if ((entry.releasedAt || '') < cutoff) continue;
    const official = reportFor(entry);
    if (!official) continue;
    entry.releasedAt = official.releasedAt;
    entry.releaseSource = 'official';
    console.log(`  Matched release time for ${entry.name}: ${official.releasedAt}`);
  }

  // Bookings that started and ended between two of our runs never appear on
  // the roster. The release report still lists them, so add them here.
  // A row is not new if it is a booking we hold under its original id, under
  // its corrected time, or the same stay as one of ours (corrected after
  // release, so we never saw the new time; 691841 on 2026-10-17).
  const currentTimeIds = new Set(log.map(e => bookingId(e.nameNumber, e.bookedAt)));
  let reportOnlyCount = 0;
  for (const person of reportById.values()) {
    if (byId.has(person.id) || currentIds.has(person.id) || currentTimeIds.has(person.id)) continue;
    const same = log.find(e => sameStay(e, person));
    if (same) {
      console.log(`  REPORT ROW SKIPPED: ${person.id} is the same stay as ${same.id} (booking time ${same.bookedAt} vs report ${person.bookedAt})`);
      continue;
    }
    console.log(`  RELEASED (report only): ${person.name} (${person.nameNumber})`);
    const entry = {
      ...person,
      status: 'released',
      firstSeen: now,
      releaseSource: 'official',
      // We never saw this person on the roster; everything came from the
      // release report (which has no charge dispositions).
      fromReleaseReport: true,
      baseline: false
    };
    log.push(entry);
    byId.set(entry.id, entry);
    reportOnlyCount++;
  }

  log.sort((a, b) => (b.bookedAt || '').localeCompare(a.bookedAt || ''));

  writeJSON(LOG_FILE, log);
  writeJSON(STATUS_FILE, { inCustody: currentIds.size, lastUpdated: now, rosterReportRunAt: roster.reportRunAt });
  writeJSON(STATS_FILE, buildStats(log, now));
  console.log(`[${nowLocalIso()}] Done. ${newCount} new, ${releasedCount} released, ${reportOnlyCount} report-only, ${currentIds.size} in custody.`);
}

run().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
