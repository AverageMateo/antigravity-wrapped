#!/usr/bin/env node
// Antigravity Wrapped: reads local Antigravity Desktop, agy CLI, and IDE
// history and builds a self-contained Wrapped-style story page.
//
//   node wrapped.mjs [--year 2026] [--name Alex] [--source all|app|cli|ide] [--out <dir>] [--no-open] [--json]
//
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { execSync, spawn } from 'node:child_process';
import { SURFACES, dayKey } from './common.mjs';
import { loadSurfaceSummaries } from './db-meta.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL = path.resolve(HERE, '..');
const HOME = os.homedir();

// ---------- args ----------
const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i === -1 ? def : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true);
};
const YEAR = Number(arg('year', new Date().getFullYear()));
const OPEN = !argv.includes('--no-open');
const JSON_ONLY = argv.includes('--json');
const SOURCE_ARG = String(arg('source', 'all')).toLowerCase();
const OUT_DIR = path.resolve(String(arg('out', path.join(HOME, 'antigravity-wrapped'))));
const GEMINI_DIR = process.env.ANTIGRAVITY_HOME || path.join(HOME, '.gemini');
const log = (...a) => process.stderr.write(a.join(' ') + '\n');

const selectedSurfaces = SOURCE_ARG === 'all'
  ? Object.values(SURFACES)
  : SOURCE_ARG.split(',').map(s => SURFACES[s.trim()]).filter(Boolean);

if (!selectedSurfaces.length) {
  log(`Unknown --source "${SOURCE_ARG}". Use all, app, cli, or ide.`);
  process.exit(2);
}

// ---------- discover transcripts & DB metadata ----------
const cliWorkspaces = new Map();
const cliHistoryPath = path.join(GEMINI_DIR, 'antigravity-cli', 'history.jsonl');
const cliHistoryLines = [];
try {
  for (const line of fs.readFileSync(cliHistoryPath, 'utf8').split('\n')) {
    if (!line) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    cliHistoryLines.push(o);
    if (o.conversationId && o.workspace && !cliWorkspaces.has(o.conversationId)) {
      cliWorkspaces.set(o.conversationId, o.workspace);
    }
  }
} catch {}

const allItems = [];
const seenConvIds = new Set();
const surfaceCountsFound = {};

for (const s of selectedSurfaces) {
  const sDir = path.join(GEMINI_DIR, s.dir);
  const brainDir = path.join(sDir, 'brain');
  if (!fs.existsSync(brainDir)) continue;

  const summaries = loadSurfaceSummaries(sDir);
  let ents;
  try { ents = fs.readdirSync(brainDir, { withFileTypes: true }); } catch { continue; }

  for (const e of ents) {
    if (!e.isDirectory()) continue;
    const cid = e.name;
    if (seenConvIds.has(cid)) continue;

    const logsDir = path.join(brainDir, cid, '.system_generated', 'logs');
    const fullTx = path.join(logsDir, 'transcript_full.jsonl');
    const compactTx = path.join(logsDir, 'transcript.jsonl');
    const txFile = fs.existsSync(fullTx) ? fullTx : fs.existsSync(compactTx) ? compactTx : null;
    if (!txFile) continue;

    let st;
    try { st = fs.statSync(txFile); } catch { continue; }
    if (new Date(st.mtimeMs).getFullYear() < YEAR) continue;

    seenConvIds.add(cid);
    const meta = summaries.get(cid);
    const convDb = path.join(sDir, 'conversations', `${cid}.db`);
    const ws = meta?.workspacePath || (s.key === 'cli' ? cliWorkspaces.get(cid) : null) || null;
    const isSubagent = Boolean(meta?.parentId || (meta?.nestingDepth || 0) > 0);

    surfaceCountsFound[s.key] = (surfaceCountsFound[s.key] || 0) + 1;
    allItems.push({
      file: txFile,
      size: st.size,
      convDbPath: fs.existsSync(convDb) ? convDb : null,
      surface: s.key,
      conversationId: cid,
      workspacePath: ws,
      isSubagent,
    });
  }
}

const totalFiles = allItems.length;
const totalBytes = allItems.reduce((a, x) => a + x.size, 0);

const noHistory = () => {
  log(`\nNo Antigravity or agy sessions from ${YEAR} were found under ${GEMINI_DIR}.`);
  log(`Use Antigravity or agy for a bit and run this again. Older years: add --year ${YEAR - 1}.`);
  process.exit(2);
};

if (!totalFiles && !cliHistoryLines.length) noHistory();
if (totalFiles) {
  const breakdown = Object.entries(surfaceCountsFound).map(([k, n]) => `${SURFACES[k].short}: ${n}`).join(', ');
  log(`Antigravity Wrapped ${YEAR}: scanning ${totalFiles} transcripts (${(totalBytes / 1e6).toFixed(1)} MB) [${breakdown}]`);
}

// ---------- scan in parallel ----------
const nWorkers = Math.max(1, Math.min(8, (os.cpus()?.length || 2) - 1, totalFiles || 1));
const buckets = Array.from({ length: nWorkers }, () => ({ items: [], size: 0 }));
allItems.sort((a, b) => b.size - a.size);
for (const it of allItems) {
  const b = buckets.reduce((m, x) => (x.size < m.size ? x : m));
  b.items.push(it);
  b.size += it.size;
}

const t0 = Date.now();
let doneFiles = 0, lastPct = 0;
const wall = new Uint8Array(367 * 1440);
const parts = totalFiles ? await Promise.all(
  buckets.filter(b => b.items.length).map(b => new Promise((resolve, reject) => {
    const w = new Worker(path.join(HERE, 'scan-worker.mjs'), {
      workerData: { items: b.items, year: YEAR, homeDir: HOME },
    });
    w.on('message', m => {
      if (m.progress) {
        doneFiles++;
        const pct = Math.floor((doneFiles / totalFiles) * 10) * 10;
        if (pct > lastPct) { lastPct = pct; log(`  ${pct}%`); }
      } else if (m.done) {
        for (let i = 0; i < wall.length; i++) wall[i] |= m.minuteMap[i];
        resolve(m.done);
      }
    });
    w.on('error', reject);
  }))
) : [];
if (totalFiles) log(`  scanned in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

// ---------- merge ----------
function mergeAgg(acc, p) {
  for (const [k, v] of Object.entries(p)) {
    if (typeof v === 'number') acc[k] = (acc[k] || 0) + v;
    else if (Array.isArray(v) && k === 'sessions') acc[k] = (acc[k] || []).concat(v);
    else if (Array.isArray(v)) acc[k] = (acc[k] || new Array(v.length).fill(0)).map((x, i) => x + v[i]);
    else if (k === 'firstPrompt') { if (v && (!acc[k] || v.ts < acc[k].ts)) acc[k] = v; }
    else if (k === 'longestPrompt') { if (v && (!acc[k] || v.words > acc[k].words)) acc[k] = v; }
    else if (v && typeof v === 'object') {
      acc[k] ||= {};
      for (const [kk, vv] of Object.entries(v)) {
        if (typeof vv === 'number') acc[k][kk] = (acc[k][kk] || 0) + vv;
        else {
          const t = (acc[k][kk] ||= {});
          for (const [a, b] of Object.entries(vv)) t[a] = (t[a] || 0) + b;
        }
      }
    }
  }
  return acc;
}
const A = parts.reduce(mergeAgg, {});
A.hours ||= new Array(24).fill(0);
A.weekdays ||= new Array(7).fill(0);
A.prompts ||= 0; A.sessions ||= []; A.days ||= {}; A.models ||= {}; A.surfaces ||= {};

// ---------- older activity in agy history.jsonl outside transcripts ----------
const transcriptDays = new Set(Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs));
let extraDays = 0;
if (selectedSurfaces.some(s => s.key === 'cli')) {
  for (const o of cliHistoryLines) {
    if (o.type === 'slash_command') continue;
    const ts = Number(o.timestamp);
    if (!ts) continue;
    const d = new Date(ts);
    if (d.getFullYear() !== YEAR) continue;
    const k = dayKey(d);
    if (transcriptDays.has(k)) continue;
    const t = String(o.display || '').trim();
    if (!t) continue;
    const dd = (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0, history: true });
    dd.prompts++; A.prompts++;
    A.hours[d.getHours()]++; A.weekdays[d.getDay()]++;
    if (!A.firstPrompt || ts < A.firstPrompt.ts) {
      const ws = o.workspace && o.workspace !== HOME ? path.basename(o.workspace) : 'agy CLI';
      A.firstPrompt = { ts, text: t.replace(/\s+/g, ' ').slice(0, 160), project: ws };
    }
  }
}
for (const k of Object.keys(A.days)) if (!transcriptDays.has(k)) extraDays++;
if (!A.prompts) noHistory();

// ---------- models & estimated API value ----------
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const GEMINI_CODENAMES = {
  hydrogen: { tier: 'pro', label: 'Hydrogen' },
  argon:    { tier: 'mid', label: 'Argon' },
  carbon:   { tier: 'mid', label: 'Carbon' },
  neon:     { tier: 'flash', label: 'Neon' },
  helium:   { tier: 'flash', label: 'Helium' },
};

function prettyModel(id) {
  const raw = String(id || '').trim();
  const s = raw.replace(/-\d{8}$/, '').replace(/\[.*\]$/, '');

  // Claude models inside Antigravity
  if (s.startsWith('claude-')) {
    const cs = s.replace(/^claude-/, '').replace(/-(xhigh|high|medium|low|tiered)$/, '');
    let m = cs.match(/^(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?:-|$)/);
    if (m) return { provider: 'claude', family: m[1], ver: Number(m[2] + '.' + (m[3] || 0)), name: `Claude ${cap(m[1])} ${m[2]}${m[3] ? '.' + m[3] : ''}` };
    m = cs.match(/^(\d+)(?:-(\d))?-(opus|sonnet|haiku)/);
    if (m) return { provider: 'claude', family: m[3], ver: Number(m[1] + '.' + (m[2] || 0)), name: `Claude ${cap(m[3])} ${m[1]}${m[2] ? '.' + m[2] : ''}` };
  }

  // Gemini models (codenames + versioned flash/pro)
  if (s.startsWith('gemini-')) {
    const cleaned = s.replace(/^gemini-/, '').replace(/-(xhigh|high|medium|low|tiered|trial|default|agent|n)$/g, '').replace(/-(xhigh|high|medium|low|tiered|trial)$/g, '');
    let m = cleaned.match(/^(\d+(?:\.\d+)?)-(hydrogen|argon|carbon|neon|helium)$/);
    if (m) {
      const cn = GEMINI_CODENAMES[m[2]];
      return { provider: 'gemini', family: cn.tier, ver: Number(m[1]), name: `Gemini ${m[1]} ${cn.label}` };
    }
    m = cleaned.match(/^(\d+(?:\.\d+)?)-(flash-lite|flash|pro|ultra)$/);
    if (m) {
      const tier = m[2] === 'flash-lite' ? 'lite' : m[2];
      const label = m[2].split('-').map(cap).join(' ');
      return { provider: 'gemini', family: tier, ver: Number(m[1]), name: `Gemini ${m[1]} ${label}` };
    }
    if (cleaned === 'pro') return { provider: 'gemini', family: 'pro', ver: 0, name: 'Gemini Pro' };
    if (cleaned === 'flash') return { provider: 'gemini', family: 'flash', ver: 0, name: 'Gemini Flash' };
  }

  return { provider: 'other', family: 'other', ver: 0, name: raw };
}

// Reference API rates in USD per 1M tokens: [input, output, cacheRead]
function price(pm) {
  if (pm.provider === 'claude') {
    switch (pm.family) {
      case 'fable': case 'mythos': return pm.ver >= 5.2 ? [8, 40, 0.2] : [10, 50, 0.25];
      case 'opus':   return pm.ver >= 5.5 ? [4, 20, 0.2] : pm.ver >= 4.5 ? [5, 25, 0.5] : [15, 75, 1.5];
      case 'sonnet': return pm.ver >= 5 ? [2, 10, 0.15] : [3, 15, 0.3];
      case 'haiku':  return pm.ver >= 5.5 ? [0.1, 0.5, 0.01] : pm.ver >= 4.5 ? [1, 5, 0.1] : [0.8, 4, 0.08];
      default: return [3, 15, 0.3];
    }
  }
  switch (pm.family) {
    case 'lite':  return [0.075, 0.3, 0.019];
    case 'flash': return [0.3, 2.5, 0.075];
    case 'mid':   return [1.25, 10, 0.31];
    case 'pro':   return [2.0, 12, 0.2];
    default:      return [1.25, 10, 0.25];
  }
}

const modelRows = {};
let usd = 0, tokIn = 0, tokOut = 0, tokCR = 0;
for (const [id, m] of Object.entries(A.models)) {
  const pm = prettyModel(id);
  const [pi, po, pr] = price(pm);
  const cost = (m.input * pi + m.output * po + m.cacheRead * pr) / 1e6;
  usd += cost; tokIn += m.input; tokOut += m.output; tokCR += m.cacheRead;
  const r = (modelRows[pm.name] ||= { name: pm.name, family: pm.family, msgs: 0, tokens: 0, output: 0, usd: 0 });
  r.msgs += m.msgs;
  r.tokens += m.input + m.output + m.cacheRead;
  r.output += m.output;
  r.usd += cost;
}
const totalMsgs = Object.values(modelRows).reduce((a, r) => a + r.msgs, 0) || 1;
const models = Object.values(modelRows)
  .sort((a, b) => b.msgs - a.msgs)
  .map(r => ({ ...r, share: r.msgs / totalMsgs, usd: Math.round(r.usd) }));

// ---------- days, streaks, time ----------
const activeDayKeys = Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs).sort();
let longest = 0, run = 0, prev = null, longestEnd = null;
for (const k of activeDayKeys) {
  const d = new Date(k + 'T12:00:00');
  run = prev && Math.round((d - prev) / 864e5) === 1 ? run + 1 : 1;
  if (run > longest) { longest = run; longestEnd = k; }
  prev = d;
}
const activeMinutes = A.sessions.reduce((a, s) => a + s.activeMin, 0);
let wallMinutes = 0;
const wallByDay = {};
const Y0 = new Date(YEAR, 0, 1).getTime();
for (let i = 0; i < wall.length; i++) {
  if (wall[i]) {
    wallMinutes++;
    const k = dayKey(new Date(Y0 + i * 60000));
    wallByDay[k] = (wallByDay[k] || 0) + 1;
  }
}
const tokenDays = activeDayKeys.filter(k => A.days[k].tokens > 0).length || 1;
const biggest = activeDayKeys.reduce((b, k) => (!b || A.days[k].prompts > A.days[b].prompts ? k : b), null);
const sessionsMain = A.sessions.filter(s => s.prompts > 0);
const longestSession = sessionsMain.reduce((b, s) => (!b || s.activeMin > b.activeMin ? s : b), null);
const sortedLens = sessionsMain.map(s => s.activeMin).sort((a, b) => a - b);
const medianSession = sortedLens.length ? sortedLens[Math.floor(sortedLens.length / 2)] : 0;

// ---------- surfaces breakdown ----------
const surfTotalPrompts = Object.values(A.surfaces).reduce((a, s) => a + (s.prompts || 0), 0) || 1;
const surfaces = Object.entries(A.surfaces)
  .filter(([, s]) => s.prompts > 0 || s.sessions > 0)
  .map(([key, s]) => ({
    key,
    name: SURFACES[key]?.name || key,
    short: SURFACES[key]?.short || key,
    sessions: s.sessions || 0,
    prompts: s.prompts || 0,
    msgs: s.msgs || 0,
    hours: Math.round((s.activeMs / 60000) / 6) / 10,
    minutes: Math.round(s.activeMs / 60000),
    tokens: s.tokens || 0,
    share: (s.prompts || 0) / surfTotalPrompts,
  }))
  .sort((a, b) => b.prompts - a.prompts || b.minutes - a.minutes);

// ---------- projects, use cases, tools ----------
const projMap = {};
for (const s of sessionsMain) {
  const pName = s.project || 'Antigravity';
  const p = (projMap[pName] ||= { name: pName, minutes: 0, sessions: 0, prompts: 0 });
  p.minutes += s.activeMin; p.sessions++; p.prompts += s.prompts;
}
const projects = Object.values(projMap).sort((a, b) => b.minutes - a.minutes || b.prompts - a.prompts);

const caseMap = {};
for (const s of sessionsMain) {
  const c = (caseMap[s.cat] ||= { name: s.cat, sessions: 0, prompts: 0 });
  c.sessions++; c.prompts += s.prompts;
}
const caseTotal = sessionsMain.reduce((a, s) => a + s.prompts, 0) || 1;
const useCases = Object.values(caseMap)
  .sort((a, b) => b.prompts - a.prompts)
  .map(c => ({ ...c, share: c.prompts / caseTotal }));

const top = (o, n = 10) => Object.entries(o || {})
  .sort((a, b) => b[1] - a[1])
  .slice(0, n)
  .map(([name, count]) => ({ name, count }));

const toolTotal = Object.values(A.tools || {}).reduce((a, b) => a + b, 0);
const langTotal = Object.values(A.langs || {}).reduce((a, b) => a + b, 0) || 1;
const langs = top(A.langs, 8).map(l => ({ ...l, share: l.count / langTotal }));

// ---------- personality ----------
const T = A.tools || {};
const builds = (T.write_file || 0) + (T.write_to_file || 0) + (T.edit_file || 0) + (T.replace_file_content || 0) + (T.multi_replace_file_content || 0);
const reads = (T.read_file || 0) + (T.view_file || 0) + (T.grep_search || 0) + (T.find_by_name || 0) + (T.list_dir || 0) + (T.search_web || 0) + (T.read_url_content || 0);
const skillTotal = Object.values(A.skills || {}).reduce((a, b) => a + b, 0);
const hoursTotal = A.hours.reduce((a, b) => a + b, 0) || 1;
const share = (from, to) => { let n = 0; for (let h = from; h !== to; h = (h + 1) % 24) n += A.hours[h]; return n / hoursTotal; };
const sessionsN = Math.max(1, sessionsMain.length);
const activeDaysN = Math.max(1, activeDayKeys.length);
const clamp = x => Math.max(0, Math.min(1, x));
const caseShare = name => (caseMap[name]?.prompts || 0) / caseTotal;

const traits = {
  build: builds / Math.max(1, builds + reads),
  night: share(21, 4),
  early: share(5, 10),
  delegate: clamp((A.subagentsSpawned || 0) / sessionsN / 2),
  marathon: clamp(medianSession / 90),
  polite: clamp(((A.please || 0) + (A.thanks || 0)) / Math.max(1, A.prompts) / 0.25),
  toolsmith: clamp(((skillTotal + (T.MCP || 0) + (T.schedule || 0)) / Math.max(1, toolTotal)) / 0.06 + (A.slashPrompts || 0) / Math.max(1, A.prompts) * 2),
  shipper: clamp((A.gitCommits || 0) / activeDaysN / 2),
  research: reads / Math.max(1, builds + reads),
  variety: clamp(projects.length / 20),
  speed: clamp(sessionsN / activeDaysN / 6),
};

const ARCHETYPES = [
  { key: 'architect', name: 'The Architect', score: traits.build * 0.6 + traits.marathon * 0.4, colors: ['#FF6B35', '#FFD23F'],
    tagline: 'You came to build, and you built a lot.', desc: 'Most of your Antigravity time went into making things: new files, big edits, whole systems. You think in blueprints and let the agent lay the bricks.' },
  { key: 'owl', name: 'The Night Owl', score: traits.night * 1.6, colors: ['#5B2EFF', '#00E5FF'],
    tagline: 'Your best ideas show up after dark.', desc: 'A big share of your prompts landed after 9 PM. While everyone else slept, you and Antigravity were shipping.' },
  { key: 'lark', name: 'The Early Bird', score: traits.early * 1.4, colors: ['#FFB703', '#FF5D8F'],
    tagline: 'Coffee, then agy.', desc: 'You get your best work done before most people open their laptops. Your mornings are where the magic happens.' },
  { key: 'delegator', name: 'The Delegator', score: traits.delegate * 1.1, colors: ['#00C2A8', '#B4FF39'],
    tagline: 'Why do it alone when you can run a team?', desc: 'You spun up subagents like a manager with an unlimited hiring budget. You run Antigravity like a team, not a chat.' },
  { key: 'shipper', name: 'The Shipper', score: traits.shipper, colors: ['#FF3D71', '#FFC93C'],
    tagline: 'If it is not committed, it did not happen.', desc: 'Your sessions end in commits. You treat Antigravity as a teammate who has to get things out the door.' },
  { key: 'toolsmith', name: 'The Toolsmith', score: traits.toolsmith * 0.9, colors: ['#7B2FF7', '#F72585'],
    tagline: 'You built the tools that build the things.', desc: 'Skills, slash commands, schedules, and connectors run your workflow. You turned Antigravity into your own custom machine.' },
  { key: 'marathoner', name: 'The Marathoner', score: traits.marathon * 0.85, colors: ['#0EAD69', '#3BCEAC'],
    tagline: 'You do not start a session. You move in.', desc: 'Your sessions run long and deep. Once you pick up a problem, you stay with it until it is done.' },
  { key: 'speedrunner', name: 'The Speedrunner', score: (1 - traits.marathon) * 0.45 + traits.speed * 0.45, colors: ['#FF006E', '#3A86FF'],
    tagline: 'In, done, next.', desc: 'Lots of short, sharp sessions. You know exactly what you want, you ask for it, and you move on.' },
  { key: 'wordsmith', name: 'The Wordsmith', score: caseShare('Writing & content') * 1.8, colors: ['#E63946', '#F1FAEE'],
    tagline: 'Your keyboard has a voice.', desc: 'Scripts, docs, posts, and outlines. Antigravity was your writing partner as much as your coding partner.' },
  { key: 'detective', name: 'The Detective', score: caseShare('Fixing bugs') * 1.8 + traits.research * 0.15, colors: ['#2EC4B6', '#CBF3F0'],
    tagline: 'No bug survives you.', desc: 'You spent the year hunting down what was broken and why. Error messages do not scare you. They tell you where to look.' },
  { key: 'explorer', name: 'The Explorer', score: traits.variety * 0.6 + traits.research * 0.3, colors: ['#FB8500', '#8ECAE6'],
    tagline: 'A new project every time you blink.', desc: 'You bounced across more projects and configs than most people touch in a career. Curiosity is your operating system.' },
  { key: 'diplomat', name: 'The Diplomat', score: traits.polite * 0.8, colors: ['#FF8FAB', '#FFE5EC'],
    tagline: 'Manners, even with machines.', desc: 'You said please and thank you more than almost anyone. When the AI takes over, you are on the safe list.' },
];

const persona = ARCHETYPES.reduce((b, a) => (a.score > b.score ? a : b));
const runnerUp = ARCHETYPES.filter(a => a !== persona).reduce((b, a) => (a.score > b.score ? a : b));
const meanHour = A.hours.reduce((a, n, h) => a + n * h, 0) / hoursTotal;
const code = [
  traits.build >= 0.3 ? 'B' : 'R',
  (A.subagentsSpawned || 0) / sessionsN >= 0.5 ? 'D' : 'S',
  traits.night > traits.early || meanHour >= 15 ? 'O' : 'L',
  medianSession >= 20 ? 'M' : 'Q',
].join('');
const codeLegend = {
  B: ['Builder', 'You write more than you read.'], R: ['Reader', 'You explore before you touch anything.'],
  D: ['Delegator', 'You hand work to subagents.'], S: ['Solo', 'You and Antigravity, one on one.'],
  O: ['Owl', 'You peak late.'], L: ['Lark', 'You peak early.'],
  M: ['Marathon', 'Long, deep sessions.'], Q: ['Quick', 'Short, sharp sessions.'],
};

// ---------- name ----------
let name = arg('name', null);
if (!name || name === true) {
  try { name = execSync('git config --global user.name', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split(/\s+/)[0]; } catch {}
  if (!name) { try { name = os.userInfo().username; } catch { name = 'You'; } }
  name = cap(String(name));
}

// ---------- assemble ----------
const heat = {};
for (const k of activeDayKeys) heat[k] = A.days[k].prompts || Math.max(1, Math.round((A.days[k].msgs || 0) / 4));
const peakHour = A.hours.indexOf(Math.max(...A.hours));
const fmtHour = h => `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;
const clockLabel = peakHour >= 21 || peakHour < 4 ? 'Night Owl' : peakHour < 10 ? 'Early Bird' : peakHour < 13 ? 'Morning Builder' : peakHour < 18 ? 'Afternoon Grinder' : 'Evening Shipper';
const firstDay = activeDayKeys[0] || null;
const perDay = usd / tokenDays;

const firstPromptOut = A.firstPrompt
  ? { date: dayKey(new Date(A.firstPrompt.ts)), text: A.firstPrompt.text, project: A.firstPrompt.project }
  : null;

const data = {
  version: 1,
  year: YEAR,
  name,
  generatedAt: new Date().toISOString(),
  coverage: {
    firstDay,
    lastDay: activeDayKeys.at(-1) || null,
    fromHistoryDays: extraDays,
    files: totalFiles,
    source: SOURCE_ARG,
  },
  totals: {
    sessions: sessionsMain.length,
    prompts: A.prompts || 0,
    replies: A.assistantTurns || 0,
    activeHours: Math.round(wallMinutes / 60),
    minutes: Math.round(wallMinutes),
    agentHours: Math.round(activeMinutes / 60),
    activeDays: activeDayKeys.length,
    longestStreak: longest,
    streakEnd: longestEnd,
    tokens: tokIn + tokOut + tokCR,
    input: tokIn,
    output: tokOut,
    cacheRead: tokCR,
    agentWords: A.agentWords || 0,
    promptWords: A.promptWords || 0,
    linesWritten: A.linesWritten || 0,
    filesTouched: A.filesTouched || 0,
    subagents: A.subagentsSpawned || 0,
    commits: A.gitCommits || 0,
    pushes: A.gitPushes || 0,
    webSearches: A.webSearches || 0,
    webFetches: A.webFetches || 0,
    toolCalls: toolTotal,
    projects: projects.length,
    medianSessionMin: medianSession,
  },
  surfaces,
  value: {
    usd: Math.round(usd),
    perActiveDay: Math.round(perDay * 100) / 100,
    note: 'Estimated from logged token counts using reference Gemini & Claude API rates',
  },
  models: models.slice(0, 6),
  projects: projects.slice(0, 5).map(p => ({ name: p.name, hours: Math.round(p.minutes / 6) / 10, sessions: p.sessions, prompts: p.prompts })),
  skills: top(A.skills, 5),
  slash: top(A.slash, 5),
  tools: top(A.tools, 8),
  mcp: top(Object.fromEntries(Object.entries(A.mcp || {}).filter(([k]) => !/^[0-9a-f]{8}-[0-9a-f]{4}/i.test(k))), 5),
  agentTypes: top(A.agentTypes, 5),
  langs,
  useCases: useCases.slice(0, 8),
  clock: { hours: A.hours, peakHour, peakLabel: fmtHour(peakHour), label: clockLabel },
  weekdays: A.weekdays,
  heat,
  biggestDay: biggest ? {
    date: biggest,
    prompts: A.days[biggest].prompts,
    hours: Math.round((wallByDay[biggest] || 0) / 6) / 10,
    agentHours: Math.round(A.days[biggest].minutes / 6) / 10,
    sessions: A.days[biggest].sessions,
  } : null,
  longestSession: longestSession ? {
    project: longestSession.project,
    minutes: longestSession.activeMin,
    date: dayKey(new Date(longestSession.start)),
    prompts: longestSession.prompts,
  } : null,
  receipts: {
    absolutelyRight: A.absolutelyRight || 0,
    greatQuestion: A.greatQuestion || 0,
    please: A.please || 0,
    thanks: A.thanks || 0,
    sorry: A.sorry || 0,
    swears: A.swears || 0,
    pushback: A.pushback || 0,
    errors: A.errors || 0,
    allCaps: A.allCaps || 0,
    questions: A.questions || 0,
    wow: A.wow || 0,
  },
  firstPrompt: firstPromptOut,
  entrypoints: A.entrypoints || {},
  personality: {
    key: persona.key,
    name: persona.name,
    tagline: persona.tagline,
    desc: persona.desc,
    colors: persona.colors,
    runnerUp: runnerUp.name,
    code,
    legend: code.split('').map(c => ({ letter: c, word: codeLegend[c][0], line: codeLegend[c][1] })),
    traits: [
      { label: 'Builder', value: traits.build },
      { label: 'Night owl', value: traits.night },
      { label: 'Delegator', value: traits.delegate },
      { label: 'Marathoner', value: traits.marathon },
    ],
  },
};

if (JSON_ONLY) {
  console.log(JSON.stringify(data, null, 2));
  process.exit(0);
}

// ---------- render ----------
fs.mkdirSync(OUT_DIR, { recursive: true });
const jsonPath = path.join(OUT_DIR, `antigravity-wrapped-${YEAR}.json`);
fs.writeFileSync(jsonPath, JSON.stringify(data, null, 2));
const tpl = fs.readFileSync(path.join(SKILL, 'assets', 'template.html'), 'utf8');
const html = tpl.replace('/*__WRAPPED_DATA__*/null', JSON.stringify(data).replace(/</g, '\\u003c'));
const htmlPath = path.join(OUT_DIR, `antigravity-wrapped-${YEAR}.html`);
fs.writeFileSync(htmlPath, html);

const t = data.totals;
log('');
log(`Done. ${t.prompts.toLocaleString()} prompts, ${t.activeHours.toLocaleString()} hours, ${t.activeDays} active days, top model ${models[0]?.name || 'n/a'}, personality ${persona.name}.`);
if (surfaces.length) log(`Surfaces: ${surfaces.map(s => `${s.short} (${s.prompts} prompts)`).join(', ')}`);
console.log(htmlPath);

if (OPEN) {
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', htmlPath], { detached: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'darwin') spawn('open', [htmlPath], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [htmlPath], { detached: true, stdio: 'ignore' }).unref();
  } catch {}
}
