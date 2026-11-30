#!/usr/bin/env node
/**
 * Read the event journal (data/_journal/YYYY-MM-DD.jsonl) written by JournalService.
 *
 *   node tools/journal.mjs                         today, everything
 *   node tools/journal.mjs --date 2026-12-05       a given day (UTC date of the file)
 *   node tools/journal.mjs --from 19:00 --to 23:30 time window (UTC, HH:MM)
 *   node tools/journal.mjs --user Lukas            one user
 *   node tools/journal.mjs --ev tokenOps,mapPatch  event types (comma list)
 *   node tools/journal.mjs --grep Zoitan           text anywhere in the entry
 *   node tools/journal.mjs --suspect               only writes flagged as bulk overwrites
 *   node tools/journal.mjs --blind                 only writes from a socket NOT in its room
 *   node tools/journal.mjs --stats                 per-user/event counts + disconnect reasons
 *   node tools/journal.mjs --json                  raw lines instead of the compact view
 *   node tools/journal.mjs --dir <path>            journal folder (default ../../../data/_journal)
 *
 * On the server: ssh knetzwerk "cd desktop/22Fail/22Fail/backend && node tools/journal.mjs --stats"
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const flag = (name) => args.includes(`--${name}`);

const dir = opt('dir') ?? path.resolve(here, '../../../data/_journal');
const date = opt('date') ?? new Date().toISOString().slice(0, 10);
const file = path.join(dir, `${date}.jsonl`);
if (!fs.existsSync(file)) {
  console.error(`No journal for ${date}: ${file}`);
  const days = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')) : [];
  if (days.length) console.error('Available:', days.map((f) => f.slice(0, 10)).join(' '));
  process.exit(1);
}

const from = opt('from');
const to = opt('to');
const user = opt('user')?.toLowerCase();
const evs = opt('ev')?.split(',');
const grep = opt('grep')?.toLowerCase();
const stats = flag('stats');

const counts = new Map();
const reasons = new Map();
const bump = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);

const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf-8'), crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    continue;
  }
  const hhmm = e.t?.slice(11, 16) ?? '';
  if (from && hhmm < from) continue;
  if (to && hhmm > to) continue;
  if (user && !String(e.user ?? '').toLowerCase().includes(user)) continue;
  if (evs && !evs.includes(e.ev)) continue;
  if (flag('suspect') && !e.suspect) continue;
  if (flag('blind') && e.inRoom !== false) continue;
  if (grep && !line.toLowerCase().includes(grep)) continue;

  if (stats) {
    bump(counts, `${e.user ?? '?'}\t${e.ev}`);
    if (e.ev === 'disconnect') bump(reasons, `${e.user ?? '?'}\t${e.client ?? '?'}\t${e.reason}`);
    continue;
  }
  if (flag('json')) {
    console.log(line);
    continue;
  }
  const who = `${e.user ?? '?'}${e.client ? `/${e.client}` : ''}`;
  const flags = [e.suspect && 'SUSPECT', e.inRoom === false && 'NOT-IN-ROOM', e.warn && 'WARN']
    .filter(Boolean).join(' ');
  const head = `${e.t?.slice(11, 23)} ${e.ev.padEnd(15)} ${who.padEnd(22)} ${flags}`;
  const rest = { ...e };
  for (const k of ['t', 'ev', 'user', 'client', 'changes', 'suspect', 'warn', 'inRoom']) delete rest[k];
  console.log(`${head} ${JSON.stringify(rest)}`);
  for (const c of e.changes ?? []) console.log(`      ${c}`);
}

if (stats) {
  console.log('user\tevent\tcount');
  for (const [k, n] of [...counts].sort()) console.log(`${k}\t${n}`);
  console.log('\nDisconnects: user\tclient\treason\tcount');
  for (const [k, n] of [...reasons].sort((a, b) => b[1] - a[1])) console.log(`${k}\t${n}`);
}
