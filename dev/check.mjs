// Local check: runs the real routes.mjs against in-memory db/storage fakes.
// Node only. Run: node dev/check.mjs
import { randomUUID } from 'node:crypto';
import { application } from '../functions/routes.mjs';

class LocalError extends Error { constructor(code, status) { super(code); this.code = code; this.status = status; } }

function makeRuntime() {
  const tables = { channels: [], shots: [] };
  const objects = new Map();
  const signatures = new Map();
  const eq = (row, k, v) => row[k] === v;
  const db = { from(table) {
    if (!(table in tables)) throw new LocalError('invalid_table', 400);
    const filters = []; let mode = 'read', values, conflict, columns, count = 1000, order;
    const q = {
      select(v) { columns = v; return q; },
      eq(k, v) { filters.push([k, v]); return q; },
      order(k, o = {}) { order = [k, o.ascending !== false]; return q; },
      limit(v) { count = v; return q; },
      insert(v) { mode = 'insert'; values = v; return q; },
      insertIfAbsent(v, o) { mode = 'insert'; values = v; conflict = o.onConflict.split(','); return q; },
      update(v) { mode = 'update'; values = v; return q; },
      delete() { mode = 'delete'; return q; },
      then(f, r) {
        return Promise.resolve().then(() => {
          let result = tables[table].filter(row => filters.every(([k, v]) => eq(row, k, v)));
          if (mode === 'insert') {
            if (conflict && tables[table].some(row => conflict.every(k => row[k] === values[k]))) result = [];
            else { const row = { ...values }; tables[table].push(row); result = [row]; }
          } else if (mode === 'update') { result.forEach(row => Object.assign(row, values)); }
          else if (mode === 'delete') { tables[table] = tables[table].filter(row => !result.includes(row)); }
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
    async createSignedUploadUrl(p) { return sign(p, 'upload'); },
    async createSignedUrl(p) { return sign(p, 'download'); },
    async download(p) { const o = objects.get(p); if (!o) throw new LocalError('storage_object_not_found', 404); return new Response(o.bytes, { headers: { 'content-type': o.type } }); },
    async remove(paths) { for (const p of paths) { if (!objects.has(p)) throw new LocalError('storage_object_not_found', 404); } for (const p of paths) objects.delete(p); return {}; },
    async list(prefix) { return [...objects.keys()].filter(k => k.startsWith(prefix + '/')).map(name => ({ name })); },
    async put(p, bytes, type) { objects.set(p, { bytes, type }); },
  };
  return { db, storage, objects, tables };
}

const hash = n => n.toString(16).padStart(64, '0');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR5kAAAAASUVORK5CYII=', 'base64');
const results = [];
const check = (label, ok, detail = '') => { results.push({ label, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`); };

const rt = makeRuntime();
const app = application({ db: rt.db, storage: rt.storage, BackendError: LocalError });
const call = async (method, path, body, headers = {}) => {
  try {
    return await app({ request: new Request('http://x/functions/v1/app' + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) }) });
  } catch (error) {
    // Mirrors the production errorResponse boundary in index.ts.
    if (error instanceof LocalError) return Response.json({ error: error.code }, { status: error.status });
    throw error;
  }
};
const ok = r => r.status < 400;
const J = async r => ({ status: r.status, body: await r.json().catch(() => null) });

// 1. create shot with idempotency key -> 201, returns signed urls
const key1 = randomUUID();
const shotBody = { sha256: hash(1), width: 1600, height: 900, bytes: png.length, contentType: 'image/png' };
let r = await J(await call('POST', '/api/shots', shotBody, { 'idempotency-key': key1 }));
check('create shot 201', r.status === 201 && r.body.id && r.body.upload?.signedUrl && r.body.status === 'pending', JSON.stringify(r.body));
const shotId = r.body.id;
// 2. same key + same body -> 200, same id, no second row
r = await J(await call('POST', '/api/shots', shotBody, { 'idempotency-key': key1 }));
check('retry same key returns same id, 200', r.status === 200 && r.body.id === shotId, `status=${r.status} id=${r.body.id}`);
check('still exactly 1 row', rt.tables.shots.length === 1, `rows=${rt.tables.shots.length}`);
// 3. same key + different bytes -> 409
r = await J(await call('POST', '/api/shots', { ...shotBody, bytes: 999 }, { 'idempotency-key': key1 }));
check('same key different payload -> 409', r.status === 409, `status=${r.status}`);
// 4. complete before upload -> 409 upload_pending
r = await J(await call('POST', `/api/shots/${shotId}/complete`, { thumbBytes: 100 }));
check('complete before upload -> 409', r.status === 409, `status=${r.status} code=${r.body?.error}`);
// 5. put objects, complete -> ready
await rt.storage.put(`sha256/${hash(1)}`, png, 'image/png');
await rt.storage.put(`thumbs/${hash(1)}.jpg`, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), 'image/jpeg');
r = await J(await call('POST', `/api/shots/${shotId}/complete`, { thumbBytes: 7, contentType: 'image/png' }));
check('complete after upload -> ready', r.status === 200 && r.body.status === 'ready', JSON.stringify(r.body));
// 6. complete with wrong thumb byte count -> 422
const key2 = randomUUID();
r = await J(await call('POST', '/api/shots', { ...shotBody, sha256: hash(2) }, { 'idempotency-key': key2 }));
const shot2 = r.body.id;
await rt.storage.put(`sha256/${hash(2)}`, png, 'image/png');
await rt.storage.put(`thumbs/${hash(2)}.jpg`, Buffer.from([0xff, 0xd8]), 'image/jpeg');
r = await J(await call('POST', `/api/shots/${shot2}/complete`, { thumbBytes: 99, contentType: 'image/png' }));
check('complete with wrong thumb size -> 422', r.status === 422, `status=${r.status} code=${r.body?.error}`);
// 7. wrong type rejected at create
r = await J(await call('POST', '/api/shots', { ...shotBody, contentType: 'image/svg+xml' }, { 'idempotency-key': randomUUID() }));
check('svg content type rejected -> 400', r.status === 400, `status=${r.status}`);
// 8. channels: create, move shot, delete channel nulls shot.channel_id
r = await J(await call('POST', '/api/channels', { name: '  工作  ' }));
const chId = r.body?.id;
check('create channel 201 trimmed', r.status === 201 && r.body.name === '工作', JSON.stringify(r.body));
r = await J(await call('PATCH', `/api/shots/${shotId}`, { channel_id: chId }));
check('move shot to channel', r.status === 200 && r.body.channel_id === chId, JSON.stringify(r.body));
r = await J(await call('DELETE', `/api/channels/${chId}`));
check('delete channel', r.status === 200, `status=${r.status}`);
r = await J(await call('GET', `/api/shots/${shotId}`));
check('shot.channel_id null after channel delete', r.body.channel_id === null, JSON.stringify(r.body));
// 9. delete shot removes objects
check('objects present before delete', rt.objects.has(`sha256/${hash(1)}`) && rt.objects.has(`thumbs/${hash(1)}.jpg`));
r = await J(await call('DELETE', `/api/shots/${shotId}`));
check('delete shot 200', r.status === 200, `status=${r.status}`);
check('objects removed after delete', !rt.objects.has(`sha256/${hash(1)}`) && !rt.objects.has(`thumbs/${hash(1)}.jpg`));
r = await J(await call('DELETE', `/api/shots/${shotId}`));
check('second delete -> 404', r.status === 404, `status=${r.status}`);
// 10. reconcile
r = await J(await call('GET', '/api/admin/reconcile'));
check('reconcile counts', r.status === 200 && typeof r.body.dbRecords === 'number' && Array.isArray(r.body.orphans), JSON.stringify(r.body));
await rt.storage.put('sha256/' + hash(99), png, 'image/png');
r = await J(await call('GET', '/api/admin/reconcile'));
check('reconcile sees orphan', r.body.orphans.length === 1 && r.body.orphans[0] === 'sha256/' + hash(99), JSON.stringify(r.body));
// 11. unknown route
r = await J(await call('GET', '/api/nope'));
check('unknown route 404', r.status === 404, `status=${r.status}`);
// 12. GET must not mutate: GET /api/shots/:id/file on pending -> 409
r = await J(await call('GET', `/api/shots/${shot2}/file`));
check('file on pending shot -> 409', r.status === 409, `status=${r.status}`);

const failed = results.filter(x => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
