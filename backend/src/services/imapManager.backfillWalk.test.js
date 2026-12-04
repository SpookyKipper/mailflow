// A walk of every folder should cost nothing when nothing has changed.
//
// Two things make that true, and both are tested here: the walk borrows one connection for all
// its folders instead of logging in per folder, and it skips a folder whose server-side UIDNEXT
// and UIDVALIDITY are the ones the last completed backfill walked.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('imapflow', () => ({ ImapFlow: vi.fn() }));
vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('./messageParser.js', () => ({ parseMessage: vi.fn(), parseMailboxList: vi.fn(), buildSnippetFromHtml: vi.fn(), snippetFromBody: vi.fn(), decodeMimeWords: vi.fn(), detectBulkFromParsedHeaders: vi.fn(), parseRawHeaders: vi.fn(), enrichParsedMetadata: vi.fn(p => p), MAX_HEADER_FIELD: 500 }));
vi.mock('../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn(), refreshGoogleToken: vi.fn() }));
vi.mock('./emailSanitizer.js', () => ({ sanitizeEmail: vi.fn() }));
vi.mock('./encryption.js', () => ({ decrypt: vi.fn() }));
vi.mock('./aiProvider.js', () => ({ getAiStatus: vi.fn(), completeText: vi.fn() }));
vi.mock('./pushNotifications.js', () => ({ sendToPushToUser: vi.fn(), sendPushToUser: vi.fn() }));
vi.mock('../utils/redact.js', () => ({ redactEmail: vi.fn(e => e) }));
vi.mock('./hostValidation.js', () => ({ resolveForConnection: vi.fn(), createPinnedLookup: vi.fn() }));
vi.mock('./connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn() }));
vi.mock('./spamPipeline.js', () => ({ classifyAndTagMessage: vi.fn() }));
vi.mock('./mailAccess.js', () => ({ getAccountAddresses: vi.fn(async () => []) }));

import { EventEmitter } from 'node:events';
import { ImapFlow } from 'imapflow';
import { query } from './db.js';
import { resolveForConnection } from './hostValidation.js';
import { getConnectionPolicy } from './connectionPolicy.js';
import { ImapManager, backfillUnchanged } from './imapManager.js';

const account = {
  id: 'acct-walk', user_id: 'u1', email_address: 'me@example.test', enabled: true,
  imap_host: 'imap.example.test', imap_port: 993, imap_tls: true,
  auth_user: 'me@example.test', auth_pass: 'enc',
};

const WALKED = { backfill_uid_next: '5', backfill_uid_validity: '3', backfill_completed_at: new Date('2026-03-01T00:00:00Z') };
const SEEN_SINCE = { server_uid_next: '5', server_uid_validity: '3', server_counts_at: new Date('2026-03-02T00:00:00Z') };
const folderRow = (path, extra = {}) => ({ path, ...WALKED, ...SEEN_SINCE, ...extra });

// One session for the whole walk: `usable` is what lets the next folder borrow it.
function client(search = async () => []) {
  return Object.assign(new EventEmitter(), {
    usable: true,
    mailbox: { exists: 1, uidValidity: 3, uidNext: 5 },
    connect: vi.fn().mockResolvedValue(),
    close: vi.fn(),
    logout: vi.fn().mockResolvedValue(),
    getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
    search: vi.fn(search),
  });
}

// A manager that can run a real walk over a stubbed folder table.
const manager = (clientFor = client) => {
  ImapFlow.mockReset();
  ImapFlow.mockImplementation(function () { return clientFor(); });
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
    if (sql.includes('FROM folders WHERE account_id')) return { rows: folders.filter(row => row.account_id === params[0]) };
    if (sql.includes('FROM email_accounts')) return { rows: [account] };
    if (sql.includes('SELECT uid_validity')) return { rows: [{ uid_validity: 3 }] };
    if (sql.includes('COUNT(*) as count')) return { rows: [{ count: '1', max_uid: '1' }] };
    return { rows: [] };
  });
  getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
  resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
});
afterEach(() => vi.restoreAllMocks());

const walk = (mgr, options) => ImapManager.prototype.backfillAllFolders.call(mgr, account, options);
const watermarkWrites = () => query.mock.calls.filter(([sql]) => sql.includes('SET backfill_uid_next'));

describe('backfillUnchanged', () => {
  it('skips a folder whose UIDNEXT and UIDVALIDITY are the ones the last walk saw', () => {
    expect(backfillUnchanged(folderRow('INBOX'))).toBe(true);
  });
  it('walks it again when a message has arrived', () => {
    expect(backfillUnchanged(folderRow('INBOX', { server_uid_next: '6' }))).toBe(false);
  });
  it('walks it again when the server rebuilt the mailbox', () => {
    expect(backfillUnchanged(folderRow('INBOX', { server_uid_validity: '4' }))).toBe(false);
  });
  it('will not skip on an observation from before the walk it is compared with', () => {
    expect(backfillUnchanged(folderRow('INBOX', { server_counts_at: new Date('2026-02-01T00:00:00Z') }))).toBe(false);
  });
  it.each([
    ['never walked', { backfill_uid_next: null, backfill_uid_validity: null, backfill_completed_at: null }],
    ['never observed', { server_uid_next: null, server_uid_validity: null, server_counts_at: null }],
    ['walked without an epoch', { backfill_uid_validity: null }],
  ])('walks a folder with no usable watermark: %s', (_, extra) => {
    expect(backfillUnchanged(folderRow('INBOX', extra))).toBe(false);
  });
  it('walks a folder it has no row for', () => {
    expect(backfillUnchanged(undefined)).toBe(false);
  });
});

describe('a walk of every folder', () => {
  it('logs in once for the whole account, not once per folder', async () => {
    folders = [{ path: 'INBOX', account_id: account.id }, { path: 'Archive', account_id: account.id }, { path: 'Sent', account_id: account.id }];
    const mgr = manager();
    await walk(mgr);
    const session = ImapFlow.mock.results[0].value;
    expect(ImapFlow).toHaveBeenCalledTimes(1);
    expect(session.search).toHaveBeenCalledTimes(3);
    expect(session.close).toHaveBeenCalledTimes(1);
  });

  it('opens no connection at all when nothing has arrived anywhere', async () => {
    folders = [
      { path: 'INBOX', account_id: account.id, ...folderRow('INBOX') },
      { path: 'Archive', account_id: account.id, ...folderRow('Archive') },
    ];
    const mgr = manager();
    await walk(mgr);
    expect(ImapFlow).not.toHaveBeenCalled();
    expect(console.log.mock.calls.flat().join(' ')).toContain('0 folder(s) walked, 2 unchanged and skipped');
  });

  it('walks only the folder whose STATUS moved', async () => {
    folders = [
      { path: 'INBOX', account_id: account.id, ...folderRow('INBOX') },
      { path: 'Archive', account_id: account.id, ...folderRow('Archive', { server_uid_next: '9' }) },
    ];
    const mgr = manager();
    await walk(mgr);
    const session = ImapFlow.mock.results[0].value;
    expect(session.search).toHaveBeenCalledTimes(1);
  });

  it('walks every folder when the user asked for it, watermark or not', async () => {
    folders = [
      { path: 'INBOX', account_id: account.id, ...folderRow('INBOX') },
      { path: 'Archive', account_id: account.id, ...folderRow('Archive') },
    ];
    const mgr = manager();
    await walk(mgr, { manual: true });
    expect(ImapFlow.mock.results[0].value.search).toHaveBeenCalledTimes(2);
  });
});

describe('the watermark a walk records', () => {
  it('stores the UIDNEXT and UIDVALIDITY a pass with nothing missing walked', async () => {
    folders = [{ path: 'INBOX', account_id: account.id }];
    const mgr = manager();
    await walk(mgr);
    expect(watermarkWrites()).toHaveLength(1);
    expect(watermarkWrites()[0][1]).toEqual([5, 3, account.id, 'INBOX']);
  });

  it('records nothing for a folder whose pass failed', async () => {
    folders = [{ path: 'INBOX', account_id: account.id }, { path: 'Archive', account_id: account.id }];
    const mgr = manager(() => Object.assign(client(), {
      search: vi.fn(async () => { throw new Error('Command failed'); }),
    }));
    await walk(mgr);
    expect(watermarkWrites()).toHaveLength(0);
  });

  it('keeps the second folder from re-reading what the first one recorded', async () => {
    folders = [{ path: 'INBOX', account_id: account.id }];
    const mgr = manager();
    await walk(mgr);
    const [update] = watermarkWrites();
    expect(update[0]).toContain('backfill_completed_at = NOW()');
  });
});
