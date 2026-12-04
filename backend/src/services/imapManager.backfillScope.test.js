// An unprompted backfill covers INBOX only, and every other folder fills in the first time
// someone opens it, bounded by the same BACKFILL_DAYS window. Walking the whole account on
// connect is what made a restart cost one login per folder per account.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('imapflow', () => ({ ImapFlow: vi.fn() }));
vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('./messageParser.js', () => ({ parseMessage: vi.fn(), parseMailboxList: vi.fn(), buildSnippetFromHtml: vi.fn(), snippetFromBody: vi.fn(), decodeMimeWords: vi.fn(), detectBulkFromParsedHeaders: vi.fn(), parseRawHeaders: vi.fn(), enrichParsedMetadata: vi.fn(p => p), MAX_HEADER_FIELD: 500 }));
vi.mock('../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn(), refreshGoogleToken: vi.fn() }));
vi.mock('./emailSanitizer.js', () => ({ sanitizeEmail: vi.fn() }));
vi.mock('./encryption.js', () => ({ decrypt: vi.fn(), encrypt: vi.fn() }));
vi.mock('./aiProvider.js', () => ({ getAiStatus: vi.fn(), completeText: vi.fn() }));
vi.mock('./pushNotifications.js', () => ({ sendPushToUser: vi.fn() }));
vi.mock('../utils/redact.js', () => ({ redactEmail: vi.fn(e => e) }));
vi.mock('./spamPipeline.js', () => ({ classifyAndTagMessage: vi.fn() }));
vi.mock('./mailAccess.js', () => ({ getAccountAddresses: vi.fn(async () => []) }));
vi.mock('./hostValidation.js', () => ({ resolveForConnection: vi.fn(), createPinnedLookup: vi.fn() }));
vi.mock('./connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn() }));

import { EventEmitter } from 'node:events';
import { ImapFlow } from 'imapflow';
import { query } from './db.js';
import { resolveForConnection } from './hostValidation.js';
import { getConnectionPolicy } from './connectionPolicy.js';
import { ImapManager } from './imapManager.js';

const account = {
  id: 'acct-scope', user_id: 'u1', email_address: 'me@example.test', enabled: true,
  imap_host: 'imap.example.test', imap_port: 993, imap_tls: true,
  auth_user: 'me@example.test', auth_pass: 'enc',
};

const WALKED = { backfill_uid_next: '5', backfill_uid_validity: '3', backfill_completed_at: new Date('2026-03-01T00:00:00Z') };
const SEEN_SINCE = { server_uid_next: '5', server_uid_validity: '3', server_counts_at: new Date('2026-03-02T00:00:00Z') };
const folderRow = (path, extra = {}) => ({ path, account_id: account.id, ...WALKED, ...SEEN_SINCE, ...extra });

function client() {
  return Object.assign(new EventEmitter(), {
    usable: true,
    mailbox: { exists: 1, uidValidity: 3, uidNext: 5 },
    connect: vi.fn().mockResolvedValue(),
    close: vi.fn(),
    logout: vi.fn().mockResolvedValue(),
    getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
    search: vi.fn(async () => []),
  });
}

const manager = () => {
  ImapFlow.mockReset();
  ImapFlow.mockImplementation(function () { return client(); });
  return {
    backfillAllRunning: new Set(),
    backfillRunning: new Set(),
    backfillMessages: ImapManager.prototype.backfillMessages,
    pluginFacade: {},
    _secondaryConnectBlocked: () => null,
    _noteSecondaryRefusal: vi.fn(),
    _bgConnSem: { acquire: vi.fn(), release: vi.fn() },
    broadcast: vi.fn(),
    maybeClassifyNewMessage: vi.fn(),
    refreshBulkFlags: vi.fn().mockResolvedValue(),
    startSnippetIndexer: vi.fn().mockResolvedValue(),
  };
};

let folders;
beforeEach(() => {
  folders = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  query.mockReset();
  query.mockImplementation(async (sql, params = []) => {
    if (sql.includes('FROM folders WHERE account_id = $1 AND path = $2')) {
      return { rows: folders.filter(row => row.account_id === params[0] && row.path === params[1]) };
    }
    if (sql.includes('FROM folders WHERE account_id')) return { rows: folders.filter(row => row.account_id === params[0]) };
    if (sql.includes('FROM email_accounts')) return { rows: [account] };
    if (sql.includes('SELECT uid_validity')) return { rows: [{ uid_validity: 3 }] };
    if (sql.includes('COUNT(*) as count')) return { rows: [{ count: '1', max_uid: '1' }] };
    return { rows: [] };
  });
  getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
  resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.DISABLE_AUTO_BACKFILL;
});

const walk = (mgr, options) => ImapManager.prototype.backfillAllFolders.call(mgr, account, options);
const backfilledFolders = () => query.mock.calls
  .filter(([sql]) => sql.includes('SET backfill_uid_next'))
  .map(([, params]) => params[3]);

describe('what an unprompted walk covers', () => {
  it('walks INBOX and stops there', async () => {
    const never = { backfill_uid_next: null, backfill_uid_validity: null, backfill_completed_at: null };
    folders = [folderRow('INBOX', never), folderRow('Sent', never), folderRow('Archive', never)];
    await walk(manager(), { only: 'INBOX' });
    expect(backfilledFolders()).toEqual(['INBOX']);
  });

  it('keeps the asked-for walk over every folder', async () => {
    const never = { backfill_uid_next: null, backfill_uid_validity: null, backfill_completed_at: null };
    folders = [folderRow('INBOX', never), folderRow('Sent', never), folderRow('Archive', never)];
    await walk(manager(), { manual: true });
    expect(new Set(backfilledFolders())).toEqual(new Set(['INBOX', 'Sent', 'Archive']));
  });

  it('does not follow an INBOX-only walk with a login per folder to classify mail', async () => {
    folders = [folderRow('INBOX'), folderRow('Sent')];
    const mgr = manager();
    await walk(mgr, { only: 'INBOX' });
    expect(mgr.refreshBulkFlags).toHaveBeenCalledWith(account, { only: 'INBOX' });
  });
});

describe('a folder opened for the first time', () => {
  const onView = (mgr, folder) => ImapManager.prototype.backfillFolderOnView.call(mgr, account, folder);
  const viewManager = () => {
    const mgr = manager();
    mgr.backfillMessages = vi.fn().mockResolvedValue();
    return mgr;
  };

  it('fills in its history', async () => {
    folders = [folderRow('Sent', { backfill_uid_next: null, backfill_uid_validity: null, backfill_completed_at: null })];
    const mgr = viewManager();
    await onView(mgr, 'Sent');
    expect(mgr.backfillMessages).toHaveBeenCalledWith(account, 'Sent', { manual: true });
  });

  it('is filled in once, not on every open', async () => {
    folders = [folderRow('Sent')];
    const mgr = viewManager();
    await onView(mgr, 'Sent');
    expect(mgr.backfillMessages).not.toHaveBeenCalled();
  });

  it('is filled in again when mail has arrived since', async () => {
    folders = [folderRow('Sent', { server_uid_next: '6' })];
    const mgr = viewManager();
    await onView(mgr, 'Sent');
    expect(mgr.backfillMessages).toHaveBeenCalledWith(account, 'Sent', { manual: true });
  });

  it('is filled in even with DISABLE_AUTO_BACKFILL on, because someone asked', async () => {
    process.env.DISABLE_AUTO_BACKFILL = 'true';
    folders = [folderRow('Sent', { backfill_uid_next: null, backfill_uid_validity: null, backfill_completed_at: null })];
    const mgr = viewManager();
    await onView(mgr, 'Sent');
    expect(mgr.backfillMessages).toHaveBeenCalled();
  });

  it('draws on the per-host background budget', async () => {
    folders = [folderRow('Archive', { backfill_uid_next: null })];
    const mgr = viewManager();
    await onView(mgr, 'Archive');
    expect(mgr._bgConnSem.acquire).toHaveBeenCalledWith('imap.example.test');
    expect(mgr._bgConnSem.release).toHaveBeenCalledWith('imap.example.test');
  });
});
