// Layout checks and the drop guard. Pages are built in the live pages' shape
// (checked 2026-12-09) with made-up people, so these never touch ./data or the
// network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseReport } from '../scrapers/skagit.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROSTER_COLUMNS = ['Offense Date', 'Offense Description', 'Related Incident', 'Court',
  'Court Reference', 'Bail Amount', 'Bail Type', 'Disposition'];
const RELEASE_COLUMNS = ROSTER_COLUMNS.slice(0, -1);

const td = cells => cells.map(c => `<td>${c}</td>`).join('');
const line = (label, value) => `<tr><td></td><td><b>${label} : </b></td><td colspan="7">${value}</td></tr>`;

// One person: name row (last, first, middle, suffix, number) + detail row.
function entry(p, kind, opts = {}) {
  const columns = opts.columns ?? (kind === 'roster' ? ROSTER_COLUMNS : RELEASE_COLUMNS);
  const nameCells = opts.nameCells ?? [`LAST${p.n}`, 'FIRST', '', '', p.num];
  const releaseLine = kind === 'roster' ? ['Scheduled Release:', ''] : ['Release date:', p.releasedAt ?? '09:30:00 12/09/26'];
  const summary = [['Incarceration Date:', p.booked ?? '20:15:00 12/03/26'], releaseLine, ['Jail Housing Location:', 'J109']]
    .filter(([label]) => !(opts.dropLabel && label === opts.dropLabel))
    .map(([l, v]) => `<tr><td><b>${l}</b></td><td>${v}</td></tr>`).join('');
  const charge = columns.map(c => ({ 'Offense Date': '20:00:00 12/03/26', 'Offense Description': 'THEFT 3',
    'Court': 'DC', 'Bail Amount': '$2,500.00', 'Bail Type': 'CASH' }[c] ?? ''));
  const arrest = opts.noArrest ? '' :
    line('Arrest Date', '20:00:00 12/03/26') + line('Arrest Type', 'ON VIEW') + line('Arrest Agency', 'MVPD') +
    `<tr>${td(['', ...columns])}</tr><tr>${td(['', ...charge])}</tr>`;
  return `<tr id="${p.num}Name">${td(nameCells)}</tr>` +
    `<tr id="${p.num}" class="DetailOff"><td colspan="10"><table><tbody>${summary}</tbody></table>` +
    `<table id="main"><tbody>${arrest}</tbody></table></td></tr>`;
}

function page(people, kind = 'roster', opts = {}) {
  return `<html><body><table>${people.map(p => entry(p, kind, opts)).join('')}</table>` +
    `<p>Report Run on 12/09/26 at 10:15:00</p></body></html>`;
}

const person = n => ({ n, num: String(100000 + n) });
const people = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => person(from + i));

// ── Parser layout checks ─────────────────────────────────────────────────────

test('roster and release report in the expected layout: no problems, fields read', () => {
  const r = parseReport(page([person(1)]), 'roster');
  assert.deepEqual(r.problems, []);
  assert.equal(r.people[0].name, 'LAST1, FIRST');
  assert.equal(r.people[0].bookedAt, '2026-12-03T20:15:00');
  assert.equal(r.people[0].charges[0].bailAmount, 2500);
  const rel = parseReport(page([person(1)], 'release'), 'release');
  assert.deepEqual(rel.problems, []);
  assert.equal(rel.people[0].releasedAt, '2026-12-09T09:30:00');
});

test('name row with an extra or a missing cell, or number not last: problem', () => {
  for (const cells of [['X', 'LAST1', 'FIRST', '', '', '100001'], ['LAST1', 'FIRST', '', '100001'], ['100001', 'LAST1', 'FIRST', '', '']]) {
    const r = parseReport(page([person(1)], 'roster', { nameCells: cells }), 'roster');
    assert.match(r.problems.join(), /name rows don't have 5 cells/, JSON.stringify(cells));
  }
});

test('summary label renamed or missing: problem', () => {
  for (const label of ['Incarceration Date:', 'Scheduled Release:', 'Jail Housing Location:']) {
    const r = parseReport(page([person(1)], 'roster', { dropLabel: label }), 'roster');
    assert.match(r.problems.join(), /lack Incarceration Date/, label);
  }
});

test('no Arrest Date block: problem', () => {
  const r = parseReport(page([person(1)], 'roster', { noArrest: true }), 'roster');
  assert.match(r.problems.join(), /no Arrest Date block/);
});

test('charges header missing a needed column: problem (Disposition only needed on the roster)', () => {
  const r = parseReport(page([person(1)], 'roster', { columns: RELEASE_COLUMNS }), 'roster');
  assert.match(r.problems.join(), /charges header without/);
  const renamed = ROSTER_COLUMNS.map(c => (c === 'Bail Amount' ? 'Bail' : c));
  assert.match(parseReport(page([person(1)], 'roster', { columns: renamed }), 'roster').problems.join(), /charges header without/);
  const reordered = [ROSTER_COLUMNS[1], ROSTER_COLUMNS[0], ...ROSTER_COLUMNS.slice(2), 'Extra'];
  assert.deepEqual(parseReport(page([person(1)], 'roster', { columns: reordered }), 'roster').problems, [],
    'charge columns are read by name, so a reorder or an extra column is fine');
});

test('placeholder page: problem', () => {
  assert.deepEqual(parseReport('<html><body>Site maintenance</body></html>', 'roster').problems,
    ['no name rows (tr#<number>Name) found']);
});

// ── End to end: the real scrape.js against built pages in a temp DATA_DIR ────

function scrapeWith(n, rosterHtml, { env = {}, releasesHtml = page([], 'release'), edit = l => l } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skagit-test-'));
  const log = Array.from({ length: n }, (_, i) => ({
    id: `${100001 + i}-20261203201500`, nameNumber: String(100001 + i), name: `LAST${i + 1}, FIRST`,
    bookedAt: '2026-12-03T20:15:00', charges: [], status: 'in_custody',
    firstSeen: '2026-12-03T20:47:00', releasedAt: null, baseline: false,
  }));
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'data/change_log.json'), JSON.stringify(edit(log)));
  fs.writeFileSync(path.join(dir, 'data/status.json'), JSON.stringify({ inCustody: n, lastUpdated: '2026-12-09T10:00:00' }));
  fs.writeFileSync(path.join(dir, 'roster.html'), rosterHtml);
  fs.writeFileSync(path.join(dir, 'releases.html'), releasesHtml);
  // stdout and stderr both kept: a run that succeeds can still log an error.
  const run = spawnSync('node', ['scrape.js'], { cwd: ROOT, encoding: 'utf8',
    env: { ...process.env, DATA_DIR: path.join(dir, 'data'), ROSTER_HTML_FILE: path.join(dir, 'roster.html'),
      RELEASES_HTML_FILE: path.join(dir, 'releases.html'), ALLOW_LARGE_DROP: '', ...env } });
  const code = run.status, out = `${run.stdout}${run.stderr}`;
  const after = JSON.parse(fs.readFileSync(path.join(dir, 'data/change_log.json'), 'utf8'));
  fs.rmSync(dir, { recursive: true, force: true });
  const released = after.filter(e => e.status === 'released');
  return { code, out, after, rows: after.length, released: released.length, official: released.filter(e => e.releaseSource === 'official').length };
}

test('guard: 9 of 100 leave (a busy court hour) -> run goes through', () => {
  const r = scrapeWith(100, page(people(1, 91)));
  assert.equal(r.code, 0, r.out);
  assert.equal(r.released, 9);
});

test('guard: 15 of 100 leave (exactly 15%) -> goes through; 16 -> stops', () => {
  assert.equal(scrapeWith(100, page(people(1, 85))).code, 0);
  const r = scrapeWith(100, page(people(1, 84)));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /16 of the 100 in custody last run are missing/);
  assert.equal(r.released, 0);
});

test('guard: 20 of 100 missing stops; allow_large_drop accepts it', () => {
  const html = page(people(1, 80));
  assert.equal(scrapeWith(100, html).code, 1);
  const ok = scrapeWith(100, html, { env: { ALLOW_LARGE_DROP: '1' } });
  assert.equal(ok.code, 0, ok.out);
  assert.equal(ok.released, 20);
  assert.match(ok.out, /ALLOW_LARGE_DROP: accepting 20 of 100 missing/);
});

test('guard: 20 missing hidden by 20 junk new rows (head count flat) -> stops', () => {
  const r = scrapeWith(100, page([...people(1, 80), ...people(501, 520)]));
  assert.equal(r.code, 1, r.out);
  assert.equal(r.rows, 100);
});

test('roster layout changed (extra name cell everywhere) -> stops, nothing written', () => {
  const html = page(people(1, 100)).replace(/<tr id="(\d+)Name"><td>/g, '<tr id="$1Name"><td>img</td><td>');
  const r = scrapeWith(100, html);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Roster layout changed/);
  assert.equal(r.released, 0);
});

test('guard: small roster, 5 of 8 leave -> goes through; 6 of 8 -> stops', () => {
  assert.equal(scrapeWith(8, page(people(1, 3))).released, 5);
  assert.equal(scrapeWith(8, page(people(1, 2))).code, 1);
});

test('empty roster or a maintenance page -> stops', () => {
  assert.equal(scrapeWith(8, page([])).code, 1);
  assert.equal(scrapeWith(8, '<html><body>Site maintenance</body></html>').code, 1);
});

test('release report: good layout gives official; changed layout falls back to observed', () => {
  const rel = [{ ...person(3), releasedAt: '10:05:00 12/09/26' }];
  const good = scrapeWith(3, page(people(1, 2)), { releasesHtml: page(rel, 'release') });
  assert.equal(good.code, 0, good.out);
  assert.equal(good.official, 1);
  const bad = scrapeWith(3, page(people(1, 2)), { releasesHtml: page(rel, 'release', { dropLabel: 'Release date:' }) });
  assert.equal(bad.code, 0, bad.out);
  assert.match(bad.out, /Release report layout changed/);
  assert.equal(bad.released, 1);
  assert.equal(bad.official, 0);
});

// ── Reappearance: a booking marked released is listed again ──────────────────

const releasedFirst = (reversals) => log => log.map((e, i) => i === 0
  ? { ...e, status: 'released', releasedAt: '2026-12-08T09:30:00', releaseSource: 'observed', ...(reversals ? { releaseReversals: reversals } : {}) }
  : e);

test('reappearance: release undone, kept in releaseReversals, REAPPEARED logged, no duplicate', () => {
  const r = scrapeWith(3, page(people(1, 3)), { edit: releasedFirst() });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /REAPPEARED: LAST1, FIRST \(100001\), released 2026-12-08T09:30:00 \(observed\)/);
  assert.equal(r.rows, 3);
  const e = r.after.find(x => x.nameNumber === '100001');
  assert.equal(e.status, 'in_custody');
  assert.equal(e.releasedAt, null);
  assert.equal(e.releaseSource, null);
  assert.equal(e.releaseReversals.length, 1);
  assert.equal(e.releaseReversals[0].releasedAt, '2026-12-08T09:30:00');
  assert.equal(e.releaseReversals[0].releaseSource, 'observed');
  assert.match(e.releaseReversals[0].reversedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test('reappearance a second time: earlier reversal kept, new one added after it', () => {
  const earlier = { releasedAt: '2026-12-05T08:00:00', releaseSource: 'official', reversedAt: '2026-12-05T09:00:00' };
  const r = scrapeWith(3, page(people(1, 3)), { edit: releasedFirst([earlier]) });
  assert.equal(r.code, 0, r.out);
  const e = r.after.find(x => x.nameNumber === '100001');
  assert.equal(e.releaseReversals.length, 2);
  assert.deepEqual(e.releaseReversals[0], earlier);
  assert.equal(e.releaseReversals[1].releasedAt, '2026-12-08T09:30:00');
});

test('someone simply still in custody: no REAPPEARED line, no releaseReversals', () => {
  const r = scrapeWith(3, page(people(1, 3)));
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /REAPPEARED/);
  assert.equal(r.after.some(e => 'releaseReversals' in e), false);
});

// ── Release times: only a time that parses is official ───────────────────────

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;
const BAD_TIMES = { blank: '', pending: 'Pending', 'date only': '12/09/26', 'out of range': '25:99:00 12/09/26', garbage: 'N/A' };

test('release report with an unparseable release time: release is observed at our scrape time, never official', () => {
  for (const [label, value] of Object.entries(BAD_TIMES)) {
    const r = scrapeWith(3, page(people(1, 2)), { releasesHtml: page([{ ...person(3), releasedAt: value }], 'release') });
    assert.equal(r.code, 0, `${label}: ${r.out}`);
    const e = r.after.find(x => x.nameNumber === person(3).num);
    assert.equal(e.status, 'released', label);
    assert.equal(e.releaseSource, 'observed', `${label}: labeled ${e.releaseSource} with releasedAt ${JSON.stringify(e.releasedAt)}`);
    assert.match(e.releasedAt, ISO, label);
  }
});

test('earlier observed release, report now shows an unparseable time: stays observed', () => {
  const r = scrapeWith(3, page(people(1, 2)), {
    releasesHtml: page([{ ...person(3), releasedAt: 'Pending' }], 'release'),
    edit: log => log.map((e, i) => i === 2 ? { ...e, status: 'released', releasedAt: '2026-12-26T09:00:00', releaseSource: 'observed' } : e),
  });
  assert.equal(r.code, 0, r.out);
  const e = r.after.find(x => x.nameNumber === person(3).num);
  assert.equal(e.releaseSource, 'observed', `releasedAt ${JSON.stringify(e.releasedAt)}`);
  assert.equal(e.releasedAt, '2026-12-26T09:00:00');
});

test('report-only booking with an unparseable time: not stored as official', () => {
  const r = scrapeWith(2, page(people(1, 2)), { releasesHtml: page([{ ...person(9), releasedAt: 'Pending' }], 'release') });
  assert.equal(r.code, 0, r.out);
  const bad = r.after.filter(e => e.releaseSource === 'official' && !ISO.test(e.releasedAt || ''));
  assert.deepEqual(bad.map(e => [e.id, e.releasedAt]), []);
});

test('a good release time is still official (control)', () => {
  const r = scrapeWith(3, page(people(1, 2)), { releasesHtml: page([person(3)], 'release') });
  const e = r.after.find(x => x.nameNumber === person(3).num);
  assert.equal(e.releaseSource, 'official');
  assert.equal(e.releasedAt, '2026-12-09T09:30:00');
});

test('isLocalIso: only a real time in range passes', async () => {
  const { isLocalIso } = await import('../scrapers/skagit.js');
  for (const ok of ['2026-12-09T09:30:00', '2026-12-31T23:59:59', '2028-02-29T00:00:00']) assert.equal(isLocalIso(ok), true, ok);
  for (const bad of [null, undefined, '', 'Pending', '12/09/26', '2026-12-09T25:99:00', '2026-12-09T24:00:00',
    '2026-02-30T09:00:00', '2026-13-01T09:00:00', '2026-12-09', ' 2026-12-09T09:30:00']) assert.equal(isLocalIso(bad), false, String(bad));
});
