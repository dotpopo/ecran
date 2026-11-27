import { createDatabaseClient, errorResponse, BackendError } from './_qoder/backend.mjs';
import { createStorageClient } from './_qoder/storage.mjs';
import { application } from './routes.mjs';

const handle = application({ db: createDatabaseClient(), storage: createStorageClient(), BackendError });
Deno.serve(async request => {
  try { return await handle({ request }); }
  catch (error) { return errorResponse(error, undefined); }
});
