# Écran

> *Ceci n'est pas un écran.*

A shared, publicly writable screenshot archive. Paste a screenshot anywhere on the page, it lands in a masonry wall, drag it into a folder, delete it when done. Built for [Qoder Sites](https://qoder.com) with a Deno Edge Function, a Postgres database and object storage.

Flat design on a Swiss grid. One decorative element: a one-pixel pipe.

## Features

- **Paste to capture.** Global `paste` listener catches clipboard images (`Ctrl+V` / `Cmd+V`). Falls back to file picker and drag-and-drop. Handles the Firefox `text/html` data-URL case.
- **Content-addressed storage.** Original bytes are hashed with SHA-256 before upload. The same image pasted twice is one record, not two.
- **Client-side thumbnails.** The browser renders a 480px long-side JPEG with `OffscreenCanvas` and uploads it alongside the original. The wall never loads originals.
- **Idempotent create.** Every record carries an idempotency key. A lost response retried with the same key returns the existing row.
- **Verified uploads.** The Function downloads the stored object and checks real byte count and MIME type before marking a record ready. Browser claims are not trusted.
- **Cascade delete.** Deleting a record removes both the original and the thumbnail from storage. `GET /api/admin/reconcile` reports any orphaned objects.
- **Folders as channels.** Flat list. Drag a card onto a folder, or use the folder picker inside the lightbox on touch devices.

## Stack

| Layer | Choice |
| --- | --- |
| Frontend | Single `index.html`, no build step, no dependencies |
| Function | Deno Edge Function at `functions/index.ts`, injected `_qoder/backend.mjs` and `_qoder/storage.mjs` |
| Database | Postgres via Supabase adapter, schema in `schema.sql` |
| Storage | Platform object storage with signed upload and download URLs |
| Layout | JS masonry (chosen by measurement, see `EXPERIMENTS.md`) |

## Local development

Requires Node 20+.

```sh
node dev/serve.mjs
```

Opens http://127.0.0.1:4174/ with an in-memory database and storage. Data resets on restart. The real `routes.mjs` runs; only the platform adapters are faked.

Run the route checks without a browser:

```sh
node dev/check.mjs
```

20 assertions covering idempotency, cascade delete, reconcile, type and size rejection.

## Deploy to Qoder Sites

The site needs a plan that includes database and storage. On a static-only plan `ensure_backend` returns `sites_quota_exceeded`.

1. Prepare a static bootstrap draft to obtain the Project and Site IDs.
2. `ensure_backend` with `database`, `functions`, `storage` and `databaseAccessModel: function_backend`.
3. Apply `schema.sql` through `create_database_migration` with `accessPolicies: []`.
4. Read `schemaRef` from `get_database_schema`.
5. Prepare the full draft with `webDirectory: public`, `functionDirectory: functions`, `databaseAccess: read_write`, and the `schemaRef`.
6. Publish.

## Project layout

```
public/            Static site (webDirectory)
functions/         Edge Function (functionDirectory)
  index.ts         Deno.serve entry
  routes.mjs       All business routes, dependency-injected for local tests
  storage-validation.mjs  Byte-bounded upload verification (platform helper)
schema.sql         Database schema
dev/serve.mjs      Local server with in-memory backend
dev/check.mjs      Route assertions
EXPERIMENTS.md     Layout and thumbnail measurements
PROMPT.md          Original brief
```

## Shared-workspace model

Everyone who can reach the site can read, upload, move and delete. There is no per-user ownership. This is intentional for a small trusted group. For a public deployment, add the Qoder user context (`requireUser`) and an `owner_id` column before exposing it.

## License

MIT
