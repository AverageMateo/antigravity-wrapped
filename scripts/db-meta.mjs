// Antigravity Wrapped: reads SQLite metadata (conversation_summaries.db and
// conversations/<id>.db gen_metadata protobufs) using Node's built-in node:sqlite.
import fs from 'node:fs';
import path from 'node:path';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null;
}

function openReadOnly(dbPath) {
  if (!DatabaseSync || !fs.existsSync(dbPath)) return null;
  try {
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
}

function uriToPath(uri) {
  if (!uri || typeof uri !== 'string') return null;
  if (uri.startsWith('file://')) {
    try { return decodeURIComponent(new URL(uri).pathname); } catch { return uri.slice(7); }
  }
  return uri;
}

/**
 * Loads conversation metadata (workspace path, parent ID, title, nesting depth)
 * from a surface's conversation_summaries.db.
 */
export function loadSurfaceSummaries(surfaceDir) {
  const out = new Map();
  const db = openReadOnly(path.join(surfaceDir, 'conversation_summaries.db'));
  if (!db) return out;
  try {
    const rows = db.prepare(
      'SELECT conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth, app_data_dir FROM conversation_summaries'
    ).all();
    for (const r of rows) {
      let workspacePath = null;
      if (r.workspace_uris) {
        try {
          const uris = JSON.parse(r.workspace_uris);
          if (Array.isArray(uris) && uris.length) workspacePath = uriToPath(uris[0]);
        } catch {}
      }
      out.set(r.conversation_id, {
        title: r.title || '',
        workspacePath,
        parentId: r.parent_conversation_id || null,
        nestingDepth: Number(r.nesting_depth || 0),
        appDataDir: r.app_data_dir || '',
      });
    }
  } catch {
    // Table may not exist or be locked; return partial map.
  } finally {
    try { db.close(); } catch {}
  }
  return out;
}

// Minimal protobuf wire decoder for conversations/<id>.db gen_metadata blobs.
function decodePb(buf, depth = 0) {
  if (!buf || !buf.length) return null;
  const fields = [];
  let i = 0;
  while (i < buf.length) {
    let tag = 0, shift = 0;
    while (i < buf.length) {
      const b = buf[i++];
      tag |= (b & 0x7f) << shift;
      if (!(b & 0x80)) break;
      shift += 7;
      if (shift > 35) return null;
    }
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (!fn) return null;
    if (wt === 0) {
      let val = 0n, s = 0n;
      while (i < buf.length) {
        const b = buf[i++];
        val |= BigInt(b & 0x7f) << s;
        if (!(b & 0x80)) break;
        s += 7n;
        if (s > 63n) return null;
      }
      fields.push([fn, 'v', Number(val)]);
    } else if (wt === 1) {
      if (i + 8 > buf.length) return null;
      i += 8;
    } else if (wt === 5) {
      if (i + 4 > buf.length) return null;
      i += 4;
    } else if (wt === 2) {
      let len = 0, shift2 = 0;
      while (i < buf.length) {
        const b = buf[i++];
        len |= (b & 0x7f) << shift2;
        if (!(b & 0x80)) break;
        shift2 += 7;
        if (shift2 > 28) return null;
      }
      if (len < 0 || i + len > buf.length) return null;
      const chunk = buf.subarray(i, i + len);
      i += len;
      fields.push([fn, 'b', chunk]);
    } else {
      return null;
    }
  }
  return fields;
}

function asAsciiString(buf) {
  if (!buf || !buf.length) return null;
  for (let i = 0; i < buf.length; i++) {
    const c = buf[i];
    if (c < 0x20 || c >= 0x7f) return null;
  }
  return Buffer.from(buf).toString('utf8');
}

/**
 * Fallback reader for older conversations whose transcript.jsonl omitted
 * model IDs or token counts: extracts them from conversations/<id>.db gen_metadata.
 */
export function loadConversationGenMeta(convDbPath) {
  const db = openReadOnly(convDbPath);
  if (!db) return null;
  try {
    const rows = db.prepare('SELECT data FROM gen_metadata ORDER BY idx').all();
    if (!rows.length) return null;
    const turns = [];
    for (const r of rows) {
      const raw = r.data ? (Buffer.isBuffer(r.data) ? r.data : Buffer.from(r.data)) : null;
      const outer = decodePb(raw);
      if (!outer) continue;
      const f1 = outer.find(([fn, t]) => fn === 1 && t === 'b');
      if (!f1) continue;
      const inner = decodePb(f1[2]);
      if (!inner) continue;
      let model = null;
      let input = 0, output = 0, cacheRead = 0;
      const f19 = inner.find(([fn, t]) => fn === 19 && t === 'b');
      if (f19) {
        const s = asAsciiString(f19[2]);
        if (s) model = s;
      }
      const f4 = inner.find(([fn, t]) => fn === 4 && t === 'b');
      if (f4) {
        const tokFields = decodePb(f4[2]) || [];
        for (const [fn, t, v] of tokFields) {
          if (t !== 'v') continue;
          if (fn === 2) input = v;
          else if (fn === 3) output = v;
          else if (fn === 5) cacheRead = v;
        }
      }
      if (model || input || output || cacheRead) {
        turns.push({ model, input, output, cacheRead });
      }
    }
    return turns.length ? turns : null;
  } catch {
    return null;
  } finally {
    try { db.close(); } catch {}
  }
}
