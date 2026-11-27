import { verifyUploadedObject } from './storage-validation.mjs';

// Dependency injection is only for local tests. index.ts retains Deno.serve.
// Shared-workspace model: every visitor can read and write. No owner column.
export function application({ db, storage, BackendError }) {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
  const MAX_BYTES = 8 * 1024 * 1024;
  const fail = (code, status) => { throw new BackendError(code, status); };
  const rows = result => { if (result.error) fail(result.error.code, result.error.status); return result.data; };

  async function json(request, limit = 8192) {
    if (!request.headers.get('content-type')?.startsWith('application/json')) fail('invalid_input', 400);
    const reader = request.body?.getReader(); if (!reader) fail('invalid_input', 400);
    let size = 0; const chunks = [];
    try {
      while (true) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > limit) { await reader.cancel(); fail('payload_too_large', 413); } chunks.push(value); }
    } finally { reader.releaseLock(); }
    const bytes = new Uint8Array(size); let offset = 0; for (const c of chunks) { bytes.set(c, offset); offset += c.length; }
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { fail('invalid_input', 400); }
  }

  const name = v => typeof v === 'string' && v.trim().length >= 1 && v.trim().length <= 40 ? v.trim() : null;
  const id = v => typeof v === 'string' && UUID.test(v) ? v : null;
  const sha = v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) ? v : null;
  const count = v => Number.isSafeInteger(v) && v > 0 && v <= 32768;
  const bytes = v => Number.isSafeInteger(v) && v > 0 && v <= MAX_BYTES;

  async function verifyObject(path, expectedBytes, type) {
    let response;
    try { response = await storage.download(path); }
    catch (error) { if (error?.code === 'storage_object_not_found') fail('upload_pending', 409); throw error; }
    try { return await verifyUploadedObject(response, { maxBytes: MAX_BYTES, expectedBytes, allowedContentTypes: IMAGE_TYPES }); }
    catch (error) {
      const code = error?.message;
      if (code === 'upload_too_large' || code === 'upload_size_mismatch' || code === 'upload_type_mismatch') fail('invalid_upload', 422);
      if (code === 'upload_validation_timeout') fail('storage_unavailable', 503);
      if (code === 'upload_object_unavailable') fail('upload_pending', 409);
      throw error;
    }
  }

  return async ctx => {
    const request = ctx.request;
    const pathname = new URL(request.url).pathname;
    const match = pathname.match(/^\/(?:functions\/v1\/)?(?:app|app-d[0-9a-f]{32})(\/.*)?$/);
    if (!match) fail('not_found', 404);
    const path = match[1] || '/';
    const m = request.method;

    if (path === '/api/health' && m === 'GET') return Response.json({ ok: true });

    // ---- channels ----
    if (path === '/api/channels' && m === 'GET') {
      return Response.json(rows(await db.from('channels').select('id,name,created_at').order('name', { ascending: true }).limit(200)));
    }
    if (path === '/api/channels' && m === 'POST') {
      const body = await json(request);
      const n = name(body?.name); if (!n) fail('invalid_input', 400);
      const cid = crypto.randomUUID();
      rows(await db.from('channels').insert({ id: cid, name: n, created_at: new Date().toISOString() }));
      return Response.json({ id: cid, name: n }, { status: 201 });
    }
    const channel = path.match(/^\/api\/channels\/([0-9a-f-]{36})$/);
    if (channel && id(channel[1]) && m === 'PATCH') {
      const body = await json(request);
      const n = name(body?.name); if (!n) fail('invalid_input', 400);
      const updated = rows(await db.from('channels').update({ name: n }).eq('id', channel[1]).select('id,name'));
      if (!updated?.length) fail('not_found', 404);
      return Response.json(updated[0]);
    }
    if (channel && id(channel[1]) && m === 'DELETE') {
      // Moving shots to unfiled first keeps the delete idempotent across retries.
      await db.from('shots').update({ channel_id: null }).eq('channel_id', channel[1]);
      const deleted = rows(await db.from('channels').delete().eq('id', channel[1]).select('id'));
      if (!deleted?.length) fail('not_found', 404);
      return Response.json({ ok: true });
    }

    // ---- shots ----
    if (path === '/api/shots' && m === 'GET') {
      return Response.json(rows(await db.from('shots').select('id,channel_id,sha256,width,height,bytes,status,created_at').order('created_at', { ascending: false }).limit(300)));
    }
    if (path === '/api/shots' && m === 'POST') {
      const body = await json(request);
      const key = request.headers.get('idempotency-key');
      const digest = sha(body?.sha256);
      if (!id(key) || !digest || !count(body?.width) || !count(body?.height) || !bytes(body?.bytes) || !IMAGE_TYPES.includes(body?.contentType)) fail('invalid_input', 400);
      // Content-addressed: same bytes -> same paths. A retry with the same key returns the existing row.
      const objectPath = `sha256/${digest}`;
      const thumbPath = `thumbs/${digest}.jpg`;
      const existing = rows(await db.from('shots').select('id,channel_id,width,height,bytes,status,created_at').eq('idempotency_key', key).limit(1));
      if (existing?.length) {
        if (existing[0].bytes !== body.bytes) fail('idempotency_conflict', 409);
        return Response.json({ ...existing[0], upload: await storage.createSignedUploadUrl(objectPath, { upsert: true }), thumbUpload: await storage.createSignedUploadUrl(thumbPath, { upsert: true }) });
      }
      const sid = crypto.randomUUID();
      const inserted = rows(await db.from('shots').insertIfAbsent({
        id: sid, idempotency_key: key, channel_id: null, sha256: digest, object_path: objectPath, thumb_path: thumbPath,
        width: body.width, height: body.height, bytes: body.bytes, status: 'pending', created_at: new Date().toISOString(),
      }, { onConflict: 'idempotency_key' }).select('id,channel_id,width,height,bytes,status,created_at'));
      const row = inserted[0] || rows(await db.from('shots').select('id,channel_id,width,height,bytes,status,created_at').eq('idempotency_key', key).limit(1))[0];
      return Response.json({ ...row, upload: await storage.createSignedUploadUrl(objectPath, { upsert: true }), thumbUpload: await storage.createSignedUploadUrl(thumbPath, { upsert: true }) }, { status: 201 });
    }
    const shot = path.match(/^\/api\/shots\/([0-9a-f-]{36})(?:\/(complete|file))?$/);
    if (shot && id(shot[1])) {
      const found = rows(await db.from('shots').select('id,channel_id,object_path,thumb_path,bytes,status,width,height,created_at').eq('id', shot[1]).limit(1));
      if (!found?.length) fail('not_found', 404);
      const s = found[0];
      if (!shot[2] && m === 'GET') return Response.json({ id: s.id, channel_id: s.channel_id, width: s.width, height: s.height, bytes: s.bytes, status: s.status, created_at: s.created_at });
      if (!shot[2] && m === 'PATCH') {
        const body = await json(request);
        const target = body?.channel_id === null ? null : id(body?.channel_id);
        if (body?.channel_id !== null && !target) fail('invalid_input', 400);
        if (target) {
          const ch = rows(await db.from('channels').select('id').eq('id', target).limit(1));
          if (!ch?.length) fail('not_found', 404);
        }
        const updated = rows(await db.from('shots').update({ channel_id: target }).eq('id', s.id).select('id,channel_id'));
        return Response.json(updated[0]);
      }
      if (!shot[2] && m === 'DELETE') {
        // Delete the object first so a crash before the row delete leaves an orphan the reconcile endpoint can see, not a dangling row.
        try { await storage.remove([s.object_path, s.thumb_path]); } catch (error) { if (error?.code !== 'storage_object_not_found') throw error; }
        rows(await db.from('shots').delete().eq('id', s.id).select('id'));
        return Response.json({ ok: true });
      }
      if (shot[2] === 'complete' && m === 'POST') {
        const body = await json(request);
        if (!bytes(body?.thumbBytes)) fail('invalid_input', 400);
        const original = await verifyObject(s.object_path, s.bytes, body.contentType);
        const thumb = await verifyObject(s.thumb_path, body.thumbBytes, ['image/jpeg']);
        if (s.status === 'pending') rows(await db.from('shots').update({ status: 'ready' }).eq('id', s.id).eq('status', 'pending'));
        return Response.json({ id: s.id, status: 'ready', original, thumb });
      }
      if (shot[2] === 'file' && m === 'GET') {
        if (s.status !== 'ready') fail('upload_pending', 409);
        const which = new URL(request.url).searchParams.get('variant') === 'thumb' ? s.thumb_path : s.object_path;
        return Response.json(await storage.createSignedUrl(which, 300));
      }
    }

    // ---- reconcile ----
    if (path === '/api/admin/reconcile' && m === 'GET') {
      const dbPaths = new Set(rows(await db.from('shots').select('object_path,thumb_path').limit(1000)).flatMap(r => [r.object_path, r.thumb_path]));
      const storagePaths = new Set();
      for (const prefix of ['sha256', 'thumbs']) {
        let offset = 0;
        while (true) {
          const page = await storage.list(prefix, { limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } });
          const entries = Array.isArray(page) ? page : page?.items || page?.objects || [];
          for (const e of entries) storagePaths.add(e.name || e.path || e.key);
          if (entries.length < 1000) break;
          offset += 1000;
        }
      }
      const orphans = [...storagePaths].filter(p => !dbPaths.has(p));
      return Response.json({ dbRecords: dbPaths.size / 2, storageObjects: storagePaths.size, orphans });
    }

    fail('not_found', 404);
  };
}
