// Antigravity Wrapped: scans a batch of Antigravity / agy session transcripts
// (transcript_full.jsonl or transcript.jsonl) and returns mergeable aggregates.
// Runs in a worker thread. Read-only.
import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import { GAP_CAP_MS, categorize, dayKey, inc, newAgg, scorePrompt, scoreReply } from './common.mjs';
import { loadConversationGenMeta } from './db-meta.mjs';

const { items, year, homeDir } = workerData;

const LANGS = {
  ts: 'TypeScript', tsx: 'TypeScript', js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  py: 'Python', ipynb: 'Python', rb: 'Ruby', go: 'Go', rs: 'Rust', java: 'Java', kt: 'Kotlin', swift: 'Swift',
  c: 'C', h: 'C', cpp: 'C++', cc: 'C++', hpp: 'C++', cs: 'C#', php: 'PHP', scala: 'Scala', dart: 'Dart',
  lua: 'Lua', r: 'R', jl: 'Julia', ex: 'Elixir', exs: 'Elixir', sol: 'Solidity', zig: 'Zig', vue: 'Vue', svelte: 'Svelte',
  qml: 'QML', html: 'HTML', htm: 'HTML', css: 'CSS', scss: 'CSS', sass: 'CSS', less: 'CSS',
  md: 'Markdown', mdx: 'Markdown', txt: 'Plain text', rst: 'Plain text',
  json: 'JSON', jsonl: 'JSON', yaml: 'YAML', yml: 'YAML', toml: 'TOML', xml: 'XML', csv: 'CSV', tsv: 'CSV',
  kdl: 'KDL', sql: 'SQL', sh: 'Shell', bash: 'Shell', zsh: 'Shell', ps1: 'PowerShell', bat: 'Shell', dockerfile: 'Docker',
  svg: 'SVG', tf: 'Terraform', prisma: 'Prisma', graphql: 'GraphQL', gql: 'GraphQL',
};

const BUILTIN_SLASH = new Set([
  '/clear', '/compact', '/model', '/config', '/help', '/resume', '/login', '/logout', '/cost', '/status',
  '/exit', '/quit', '/memory', '/permissions', '/doctor', '/init', '/mcp', '/hooks', '/agents', '/context',
  '/usage', '/rewind', '/effort', '/fast', '/vim', '/theme', '/settings', '/quota', '/rename', '/switch',
  '/add-dir', '/export', '/bug', '/feedback', '/plugin', '/plugins', '/skills', '/sandbox',
]);

const READ_TOOLS = { read_file: 'Path', view_file: 'AbsolutePath' };
const WRITE_TOOLS = { write_file: ['Path', 'Content'], write_to_file: ['TargetFile', 'CodeContent'] };
const EDIT_TOOLS = { edit_file: ['Path', 'Replacement'], replace_file_content: ['TargetFile', 'ReplacementContent'] };
const DIR_TOOLS = { list_dir: 'DirectoryPath', find_by_name: 'SearchDirectory', grep_search: 'SearchPath' };

const A = newAgg();
const YEAR_START = new Date(year, 0, 1).getTime();
const minuteMap = new Uint8Array(367 * 1440);
const markMinutes = (from, to) => {
  const a = Math.max(0, Math.floor((from - YEAR_START) / 60000));
  const b = Math.min(minuteMap.length - 1, Math.floor((to - YEAR_START) / 60000));
  for (let i = a; i <= b; i++) minuteMap[i] = 1;
};

const fileSet = new Set();
const gitRootCache = new Map();
const day = k => (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0 });
const surf = k => (A.surfaces[k] ||= { sessions: 0, prompts: 0, msgs: 0, activeMs: 0, tokens: 0 });

function parseArg(v) {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (!t) return '';
  if ((t[0] === '"' && t.at(-1) === '"') || t[0] === '{' || t[0] === '[' || t === 'true' || t === 'false') {
    try { return JSON.parse(t); } catch {}
  }
  return v;
}

function parseArgs(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) out[k] = parseArg(v);
  return out;
}

function findGitRoot(p) {
  let cur = p;
  for (let i = 0; i < 6 && cur && cur !== '/' && cur !== homeDir; i++) {
    if (gitRootCache.has(cur)) return gitRootCache.get(cur);
    try {
      if (fs.existsSync(path.join(cur, '.git'))) {
        gitRootCache.set(cur, cur);
        return cur;
      }
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function projectCandidateFromPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return null;
  let p = rawPath.startsWith('~/') ? path.join(homeDir, rawPath.slice(2)) : rawPath;
  if (!path.isAbsolute(p)) return null;
  p = path.normalize(p);
  if (p.startsWith(path.join(homeDir, '.gemini')) || p.startsWith('/tmp/') || p.startsWith(path.join(homeDir, '.cache'))) return null;

  const gr = findGitRoot(p);
  if (gr) return path.basename(gr);

  if (p.startsWith(homeDir + path.sep)) {
    const rel = p.slice(homeDir.length + 1).split(path.sep).filter(Boolean);
    if (!rel.length) return null;
    if ((rel[0] === 'Documents' && rel[1] === 'GitHub') ||
        rel[0] === 'Projects' || rel[0] === 'src' || rel[0] === 'code' || rel[0] === '.config') {
      if (rel[0] === 'Documents') return rel[2] || null;
      return rel[1] || null;
    }
    if (!rel[0].startsWith('.')) return rel[0];
  }
  return null;
}

function resolveProject(workspacePath, touchedCounts) {
  if (workspacePath && workspacePath !== homeDir && workspacePath !== '/') {
    return path.basename(workspacePath).replace(/[-_][0-9a-f]{6,}$/i, '') || null;
  }
  let best = null, bestN = 0;
  for (const [name, n] of touchedCounts.entries()) {
    if (n > bestN) { best = name; bestN = n; }
  }
  if (best) return best;
  if (workspacePath === homeDir) return 'Home (~)';
  return null;
}

function extractUserPrompt(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const req = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  let text = req ? req[1] : raw;
  text = text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?(?=<[A-Z_]+>|$)/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?(?=<[A-Z_]+>|$)/g, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .trim();
  if (!text) return null;
  if (text.startsWith('# Resuming from a compaction') || text.startsWith('This session is being continued')) return null;
  return text;
}

function recordFileLang(fp, weight, addWritten) {
  if (typeof fp !== 'string' || !fp) return;
  const base = path.basename(fp).toLowerCase();
  const ext = base === 'dockerfile' ? 'dockerfile' : base.includes('.') ? base.split('.').pop() : '';
  const lang = LANGS[ext];
  if (lang) inc(A.langs, lang, weight);
  if (addWritten && fileSet.size < 200000) fileSet.add(fp);
}

function detectSkill(fp, isSkillFlag) {
  if (typeof fp !== 'string') return null;
  const m = fp.match(/[\\/]skills[\\/]([^\\/]+)[\\/]SKILL\.md$/i);
  if (m) return m[1];
  if (isSkillFlag) return path.basename(path.dirname(fp)) || null;
  return null;
}

function processItem(item) {
  const { file, convDbPath, surface, conversationId, workspacePath, isSubagent } = item;
  let stat;
  try { stat = fs.statSync(file); } catch { return; }
  A.files++; A.bytes += stat.size;
  if (isSubagent) A.subagentFiles++;

  const S = {
    id: conversationId, surface, workspacePath, start: 0, end: 0, activeMs: 0,
    prompts: 0, msgs: 0, tokens: 0, text: '', textPrompts: 0, last: 0,
    days: new Set(), lastDay: null, touched: new Map(),
    seenSteps: new Set(), hasModel: false, hasTokens: false, modelCalls: 0,
    unattributedTok: { input: 0, output: 0, cacheRead: 0 },
  };

  const addTouched = fp => {
    const c = projectCandidateFromPath(fp);
    if (c) S.touched.set(c, (S.touched.get(c) || 0) + 1);
  };

  const touch = (ts, kind) => {
    if (!ts) return false;
    const d = new Date(ts);
    if (d.getFullYear() !== year) return false;
    if (!S.start || ts < S.start) S.start = ts;
    if (ts > S.end) S.end = ts;
    if (S.last && ts > S.last) {
      const gap = ts - S.last;
      const add = Math.min(gap, GAP_CAP_MS);
      S.activeMs += add;
      if (!isSubagent) {
        day(dayKey(d)).minutes += add / 60000;
        surf(surface).activeMs += add;
        markMinutes(ts - add, ts);
      }
    }
    if (ts > S.last) S.last = ts;
    if (!isSubagent && kind) {
      const dk = dayKey(d);
      S.days.add(dk);
      S.lastDay = dk;
    }
    return true;
  };

  const handleObj = o => {
    if (!o || typeof o !== 'object') return;
    if (o.status === 'ERROR' || o.status === 'INVALID' || o.type === 'ERROR_MESSAGE') A.errors++;

    const ts = Date.parse(o.created_at);
    if (!ts) return;

    if (o.type === 'USER_INPUT') {
      if (isSubagent || (o.source && o.source !== 'USER_EXPLICIT')) return;
      if (!touch(ts, 'prompt')) return;
      const prompt = extractUserPrompt(o.content);
      if (!prompt) return;

      const d = new Date(ts), dk = dayKey(d);
      let cleaned = prompt;
      const slashMatch = prompt.match(/^(\/[a-z0-9_-]+)(?:\s+([\s\S]*))?$/i);
      if (slashMatch) {
        const cmd = slashMatch[1].toLowerCase();
        A.slashPrompts++;
        if (!BUILTIN_SLASH.has(cmd)) inc(A.slash, cmd.slice(1));
        cleaned = (slashMatch[2] || '').trim() || cmd;
      }

      A.prompts++; S.prompts++;
      day(dk).prompts++;
      surf(surface).prompts++;
      A.hours[d.getHours()]++;
      A.weekdays[d.getDay()]++;
      inc(A.entrypoints, surface);

      const words = scorePrompt(A, cleaned);
      if (S.textPrompts < 3) { S.text += ' ' + cleaned.slice(0, 1500); S.textPrompts++; }
      const snippet = cleaned.replace(/\s+/g, ' ').slice(0, 160);
      if (!A.firstPrompt || ts < A.firstPrompt.ts) A.firstPrompt = { ts, text: snippet, project: null, cid: conversationId };
      if (!A.longestPrompt || words > A.longestPrompt.words) A.longestPrompt = { ts, words };
      return;
    }

    if (o.type === 'PLANNER_RESPONSE') {
      if (!touch(ts, 'msg')) return;
      const d = new Date(ts), dk = dayKey(d);
      const stepKey = o.step_index != null ? `p:${o.step_index}` : null;
      const first = !stepKey || !S.seenSteps.has(stepKey);
      if (stepKey) S.seenSteps.add(stepKey);

      if (first) {
        S.modelCalls++;
        const inTok = Number(o.input_tokens || 0);
        const outTok = Number(o.output_tokens || 0);
        const crTok = Number(o.cache_read_tokens || 0);
        const tok = inTok + outTok + crTok;
        if (tok > 0) S.hasTokens = true;
        if (o.model) {
          S.hasModel = true;
          const mm = (A.models[o.model] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
          mm.msgs++;
          mm.input += inTok;
          mm.output += outTok;
          mm.cacheRead += crTok;
        } else if (tok > 0) {
          S.unattributedTok.input += inTok;
          S.unattributedTok.output += outTok;
          S.unattributedTok.cacheRead += crTok;
        }
        S.tokens += tok;
        day(dk).tokens += tok;
        surf(surface).tokens += tok;

        if (!isSubagent && typeof o.content === 'string' && o.content.trim()) {
          A.assistantTurns++;
          S.msgs++;
          day(dk).msgs++;
          surf(surface).msgs++;
        }
      }

      if (typeof o.content === 'string' && o.content.trim()) scoreReply(A, o.content);

      for (const tc of Array.isArray(o.tool_calls) ? o.tool_calls : []) {
        if (!tc || typeof tc !== 'object') continue;
        const name = tc.name || 'unknown';
        const args = parseArgs(tc.args);

        if (name.startsWith('mcp__')) {
          inc(A.mcp, name.split('__')[1] || 'mcp');
          inc(A.tools, 'MCP');
        } else if (name.startsWith('mcp_')) {
          inc(A.mcp, name.split('_')[1] || 'mcp');
          inc(A.tools, 'MCP');
        } else {
          inc(A.tools, name);
        }

        if (name === 'invoke_subagent') {
          A.subagentsSpawned++;
          inc(A.agentTypes, args.TypeName || args.Role || 'subagent');
        } else if (name === 'swarm' && args.action === 'add') {
          const count = Number(args.n || (Array.isArray(args.tasks) ? args.tasks.length : 1)) || 1;
          A.subagentsSpawned += count;
          inc(A.agentTypes, args.name || 'swarm');
        }

        if (name === 'search_web') A.webSearches++;
        if (name === 'read_url_content') A.webFetches++;
        if (name === 'manage_task' || name === 'update_steps' || name === 'update_focus') A.todoUpdates++;

        if (name === 'run_command') {
          if (typeof args.Cwd === 'string') addTouched(args.Cwd);
          if (typeof args.CommandLine === 'string') {
            if (/\bgit\b[^\n]*\bcommit\b/.test(args.CommandLine)) A.gitCommits++;
            if (/\bgit\b[^\n]*\bpush\b/.test(args.CommandLine)) A.gitPushes++;
          }
        }

        if (READ_TOOLS[name]) {
          const fp = args[READ_TOOLS[name]];
          if (typeof fp === 'string') {
            const sk = detectSkill(fp, args.IsSkillFile === true);
            if (sk) inc(A.skills, sk);
            else { addTouched(fp); recordFileLang(fp, 1, false); }
          }
        } else if (WRITE_TOOLS[name]) {
          const [pKey, cKey] = WRITE_TOOLS[name];
          const fp = args[pKey];
          if (typeof fp === 'string') { addTouched(fp); recordFileLang(fp, 3, true); }
          if (typeof args[cKey] === 'string') A.linesWritten += args[cKey].split('\n').length;
        } else if (EDIT_TOOLS[name]) {
          const [pKey, cKey] = EDIT_TOOLS[name];
          const fp = args[pKey];
          if (typeof fp === 'string') { addTouched(fp); recordFileLang(fp, 3, true); }
          if (typeof args[cKey] === 'string') A.linesWritten += args[cKey].split('\n').length;
        } else if (name === 'multi_replace_file_content') {
          const fp = args.TargetFile;
          if (typeof fp === 'string') { addTouched(fp); recordFileLang(fp, 3, true); }
          if (Array.isArray(args.ReplacementChunks)) {
            for (const ch of args.ReplacementChunks) {
              if (typeof ch?.ReplacementContent === 'string') A.linesWritten += ch.ReplacementContent.split('\n').length;
            }
          }
        } else if (DIR_TOOLS[name]) {
          const dp = args[DIR_TOOLS[name]];
          if (typeof dp === 'string') addTouched(dp);
        }
      }
      return;
    }

    if (o.type === 'GENERIC' || o.type === 'CHECKPOINT') {
      touch(ts, null);
    }
  };

  const fd = fs.openSync(file, 'r');
  const CHUNK = 1 << 22;
  const buf = Buffer.allocUnsafe(CHUNK);
  let carry = null;
  let pos = 0;
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK, pos);
      if (n <= 0) break;
      pos += n;
      let data = buf.subarray(0, n);
      if (carry) { data = Buffer.concat([carry, data]); carry = null; }
      let start = 0;
      for (;;) {
        const nl = data.indexOf(10, start);
        if (nl === -1) { carry = Buffer.from(data.subarray(start)); break; }
        if (nl > start) {
          try { handleObj(JSON.parse(data.subarray(start, nl).toString('utf8'))); } catch {}
        }
        start = nl + 1;
      }
    }
    if (carry && carry.length) {
      try { handleObj(JSON.parse(carry.toString('utf8'))); } catch {}
    }
  } finally { fs.closeSync(fd); }

  if (!S.start) return;

  // Backfill model/token metadata from conversations/<id>.db when older transcripts lack them.
  if ((!S.hasModel || !S.hasTokens) && convDbPath) {
    const genTurns = loadConversationGenMeta(convDbPath);
    if (genTurns && genTurns.length) {
      if (!S.hasTokens) {
        for (const t of genTurns) {
          const tok = (t.input || 0) + (t.output || 0) + (t.cacheRead || 0);
          S.tokens += tok;
          if (S.lastDay) day(S.lastDay).tokens += tok;
          surf(surface).tokens += tok;
          if (t.model) {
            const mm = (A.models[t.model] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
            mm.msgs++;
            mm.input += t.input || 0;
            mm.output += t.output || 0;
            mm.cacheRead += t.cacheRead || 0;
          }
        }
      } else if (!S.hasModel) {
        const counts = new Map();
        for (const t of genTurns) if (t.model) counts.set(t.model, (counts.get(t.model) || 0) + 1);
        let primary = null, bestN = 0;
        for (const [m, n] of counts.entries()) if (n > bestN) { primary = m; bestN = n; }
        if (primary) {
          const mm = (A.models[primary] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
          mm.msgs += Math.max(1, S.modelCalls);
          mm.input += S.unattributedTok.input;
          mm.output += S.unattributedTok.output;
          mm.cacheRead += S.unattributedTok.cacheRead;
        }
      }
    }
  }

  if (isSubagent) return;

  for (const k of S.days) day(k).sessions++;
  if (S.prompts > 0) surf(surface).sessions++;
  const project = resolveProject(workspacePath, S.touched);
  if (A.firstPrompt && A.firstPrompt.cid === conversationId && project) {
    A.firstPrompt.project = project;
  }
  const sd = new Date(S.start);
  A.sessions.push({
    project: project || 'Antigravity',
    surface,
    start: S.start,
    end: S.end,
    activeMin: Math.round(S.activeMs / 60000),
    prompts: S.prompts,
    msgs: S.msgs,
    tokens: S.tokens,
    entry: surface,
    cat: categorize(S.text),
    weekday: sd.getDay(),
  });
}

for (const item of items) {
  try { processItem(item); } catch {}
  parentPort.postMessage({ progress: 1 });
}
A.filesTouched = fileSet.size;
parentPort.postMessage({ done: A, minuteMap });
