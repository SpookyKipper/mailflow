import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req, _res, next) => { req.session = { userId: 'user-1' }; next(); },
}));
vi.mock('../index.js', () => ({
  imapManager: { syncFolderOnDemand: vi.fn(), backfillFolderOnView: vi.fn(), broadcast: vi.fn() },
}));

import express from 'express';
import mailRoutes from './mail.js';
import { query } from '../services/db.js';
import { imapManager } from '../index.js';

const ACCOUNT_ID = 'd4d4d4d4-4444-4444-8444-d4d4d4d4d4d4';
const ACCOUNT = { id: ACCOUNT_ID, user_id: 'user-1', imap_host: 'imap.example.test' };

let server;
let base;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/mail', mailRoutes);
  await new Promise(r => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { await new Promise(r => server.close(r)); });

beforeEach(() => {
  query.mockReset();
  imapManager.syncFolderOnDemand.mockReset().mockResolvedValue(undefined);
  imapManager.backfillFolderOnView.mockReset().mockResolvedValue(undefined);
  query.mockImplementation(async sql => {
    if (sql.includes('FROM email_accounts WHERE id = $1 AND user_id = $2')) return { rows: [ACCOUNT] };
    return { rows: [] };
  });
});

const openFolder = folder => fetch(`${base}/api/mail/sync-folder`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ accountId: ACCOUNT_ID, folder }),
});

describe('POST /api/mail/sync-folder', () => {
  it('fills in the history of the folder that was opened', async () => {
    const res = await openFolder('Sent');
    expect(res.status).toBe(200);
    expect(imapManager.backfillFolderOnView).toHaveBeenCalledWith(ACCOUNT, 'Sent');
    expect(imapManager.syncFolderOnDemand).toHaveBeenCalledWith(ACCOUNT, 'Sent');
  });

  it('answers without waiting for the walk', async () => {
    imapManager.backfillFolderOnView.mockReturnValue(new Promise(() => {}));
    const res = await openFolder('Archive');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true });
  });
});
