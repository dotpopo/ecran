// Local dev server: serves public/ and mounts the real routes.mjs on /functions/v1/app
// with in-memory db/storage. Also emulates the signed PUT/GET transfer so the browser
// flow can run end to end. Node only. Run: node dev/serve.mjs [port]
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, extname } from 'node:path';
import { application } from '../functions/routes.mjs';

class LocalError extends Error { constructor(code, status) { super(code); this.code = code; this.status = status; } }

function makeRuntime() {
  const tables = { channels: [], shots: [] }; const objects = new Map(); const signatures = new Map();
  const db = { from(table) {
    if (!(table in tables)) throw new LocalError('invalid_table', 400);
    const filters = []; let mode = 'read', values, conflict, columns, count = 1000, order;
    const q = {
      select(v) { columns = v; return q; }, eq(k, v) { filters.push([k, v]); return q; },
      order(k, o = {}) { order = [k, o.ascending !== false]; return q; }, limit(v) { count = v; return q; },
      insert(v) { mode = 'insert'; values = v; return q; },
      insertIfAbsent(v, o) { mode = 'insert'; values = v; conflict = o.onConflict.split(','); return q; },
      update(v) { mode = 'update'; values = v; return q; }, delete() { mode = 'delete'; return q; },
      then(f, r) {
        return Promise.resolve().then(() => {
          let result = tables[table].filter(row => filters.every(([k, v]) => row[k] === v));
          if (mode === 'insert') {
            if (conflict && tables[table].some(row => conflict.every(k => row[k] === values[k]))) result = [];
            else { const row = { ...values }; tables[table].push(row); result = [row]; }
          } else if (mode === 'update') result.forEach(row => Object.assign(row, values));
          else if (mode === 'delete') tables[table] = tables[table].filter(row => !result.includes(row));
          if (order) { const [k, asc] = order; result = [...result].sort((a, b) => (a[k] < b[k] ? -1 : a[k] > b[k] ? 1 : 0) * (asc ? 1 : -1)); }
          result = result.slice(0, count).map(row => columns ? Object.fromEntries(columns.split(',').map(k => [k, row[k]])) : { ...row });
          return { data: result, error: null };
        }).then(f, r);
      },
    };
    return q;
  } };
  const sign = (path, op) => { const token = randomUUID(); signatures.set(token, { path, op }); return { signedUrl: `/storage/${op}?token=${token}` }; };
  const storage = {
    async createSignedUploadUrl(p) { return sign(p, 'upload'); }, async createSignedUrl(p) { return sign(p, 'download'); },
    async download(p) { const o = objects.get(p); if (!o) throw new LocalError('storage_object_not_found', 404); return new Response(o.bytes, { headers: { 'content-type': o.type } }); },
    async remove(paths) { for (const p of paths) { if (!objects.has(p)) throw new LocalError('storage_object_not_found', 404); } for (const p of paths) objects.delete(p); return {}; },
    async list(prefix) { return [...objects.keys()].filter(k => k.startsWith(prefix + '/')).map(name => ({ name })); },
  };
  return { db, storage, objects, signatures, tables };
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const port = +(process.argv[2] || 4173);
const rt = makeRuntime();
const handle = application({ db: rt.db, storage: rt.storage, BackendError: LocalError });
const pub = resolve(import.meta.dirname, '../public');

createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const send = (status, body, type = 'application/json') => { res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
  try {
    // signed transfer emulation
    if (url.pathname.startsWith('/storage/')) {
      const op = url.pathname.split('/')[2]; const s = rt.signatures.get(url.searchParams.get('token'));
      if (!s) return send(403, '{"error":"signature_expired"}');
      if (op === 'download' && req.method === 'GET') { const r = await rt.storage.download(s.path); return send(200, Buffer.from(await r.arrayBuffer()), r.headers.get('content-type')); }
      if (op === 'upload' && req.method === 'PUT') { const chunks = []; for await (const c of req) chunks.push(c); rt.objects.set(s.path, { bytes: new Uint8Array(Buffer.concat(chunks)), type: req.headers['content-type'] }); return send(200, '{"ok":true}'); }
      return send(405, '{"error":"method_not_allowed"}');
    }
    if (url.pathname.startsWith('/functions/v1/app')) {
      const chunks = []; for await (const c of req) chunks.push(c);
      const request = new Request(url, { method: req.method, headers: req.headers, ...(req.method === 'GET' || req.method === 'HEAD' ? {} : { body: Buffer.concat(chunks) }) });
      const response = await handle({ request });
      return send(response.status, Buffer.from(await response.arrayBuffer()), response.headers.get('content-type') || 'application/json');
    }
    let p = resolve(pub, '.' + url.pathname); if (!p.startsWith(pub)) return send(403, 'forbidden', 'text/plain');
    if (existsSync(p) && !extname(p)) p = resolve(p, 'index.html');
    if (!existsSync(p)) return send(404, 'not found', 'text/plain');
    send(200, readFileSync(p), MIME[extname(p)] || 'application/octet-stream');
  } catch (error) {
    if (error instanceof LocalError) return send(error.status, JSON.stringify({ error: error.code }));
    console.error(error); send(500, '{"error":"local_failure"}');
  }
}).listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${port}/  (in-memory backend, ${pub})`));
