// What a backfill covers, and when MailFlow may start one unasked.
//
// Two environment settings decide both: DISABLE_AUTO_BACKFILL (a backfill only when someone asks)
// and BACKFILL_DAYS (how far back it reaches). They are read per call so a running process needs
// no restart to change them, which is also what lets these tests set them.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('imapflow', () => ({ ImapFlow: vi.fn() }));
vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('./messageParser.js', () => ({ parseMessage: vi.fn(), parseMailboxList: vi.fn(), buildSnippetFromHtml: vi.fn(), snippetFromBody: vi.fn(), decodeMimeWords: vi.fn(), detectBulkFromParsedHeaders: vi.fn(), parseRawHeaders: vi.fn(), enrichParsedMetadata: vi.fn(p => p), MAX_HEADER_FIELD: 500 }));
vi.mock('../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn(), refreshGoogleToken: vi.fn() }));
vi.mock('./emailSanitizer.js', () => ({ sanitizeEmail: vi.fn() }));
vi.mock('./encryption.js', () => ({ decrypt: vi.fn() }));
vi.mock('./aiProvider.js', () => ({ getAiStatus: vi.fn(), completeText: vi.fn() }));
vi.mock('./pushNotifications.js', () => ({ sendPushToUser: vi.fn() }));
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
import { ImapManager } from './imapManager.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const account = {
  id: 'acct-backfill-policy', user_id: 'u1', email_address: 'me@example.test', enabled: true,
  imap_host: 'imap.example.test', imap_port: 993, imap_tls: true,
  auth_user: 'me@example.test', auth_pass: 'enc',
};

// A folder with mail on the server that we already hold every UID of, so a backfill stops at
// the UID diff and never reaches the FETCH pipeline. What these tests assert is the command that
// produced that diff, and whether it ran at all.
function client() {
  return Object.assign(new EventEmitter(), {
    mailbox: { exists: 2, uidValidity: 1 },
    connect: vi.fn().mockResolvedValue(),
    close: vi.fn(),
    logout: vi.fn().mockResolvedValue(),
    getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
    search: vi.fn(async () => []),
  });
}

const manager = () => ({
  backfillRunning: new Set(),
  broadcast: vi.fn(),
  pluginFacade: {},
  _secondaryConnectBlocked: () => null,
  _noteSecondaryRefusal: vi.fn(),
  maybeClassifyNewMessage: vi.fn(),
});

const KNOBS = ['DISABLE_AUTO_BACKFILL', 'BACKFILL_DAYS'];
const env = Object.fromEntries(KNOBS.map(key => [key, process.env[key]]));
beforeEach(() => {
  for (const key of KNOBS) delete process.env[key];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  query.mockReset();
  query.mockImplementation(async (sql) => {
    if (sql.includes('SELECT * FROM email_accounts')) return { rows: [account] };
    if (sql.includes('SELECT uid_validity')) return { rows: [{ uid_validity: 1 }] };
    if (sql.includes('COUNT(*) as count')) return { rows: [{ count: '2', max_uid: '2' }] };
    return { rows: [] };
  });
  getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
  resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
  ImapFlow.mockReset();
  ImapFlow.mockImplementation(function () { return client(); });
});
afterEach(() => {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  vi.restoreAllMocks();
});

const backfill = (mgr, options) => ImapManager.prototype.backfillMessages.call(mgr, account, 'INBOX', options);
const searched = () => {
  const made = ImapFlow.mock.results.map(r => r.value).filter(c => c?.search?.mock?.calls.length);
  return made.length ? made[0].search.mock.calls[0][0] : null;
};

describe('BACKFILL_DAYS sets what a backfill reads', () => {
  it('asks for the whole mailbox when no window is set', async () => {
    await backfill(manager());
    expect(searched()).toEqual({ all: true });
  });

  it('asks only for mail inside the window when one is set', async () => {
    process.env.BACKFILL_DAYS = '30';
    const before = Date.now();
    await backfill(manager());
    const since = searched().since;
    expect(since).toBeInstanceOf(Date);
    expect(since.getTime()).toBeGreaterThanOrEqual(before - 30 * DAY_MS);
    expect(since.getTime()).toBeLessThanOrEqual(Date.now() - 30 * DAY_MS + 1000);
  });

  it('still reads the window on a backfill someone asked for', async () => {
    process.env.BACKFILL_DAYS = '7';
    process.env.DISABLE_AUTO_BACKFILL = 'true';
    await backfill(manager(), { manual: true });
    expect(searched().since).toBeInstanceOf(Date);
  });
});

describe('DISABLE_AUTO_BACKFILL stops backfills nobody asked for', () => {
  it('leaves the mailbox alone and opens no connection', async () => {
    process.env.DISABLE_AUTO_BACKFILL = 'true';
    const mgr = manager();
    await backfill(mgr);
    expect(ImapFlow).not.toHaveBeenCalled();
    expect(mgr.backfillRunning.size).toBe(0);
  });

  it('runs the backfill the user asked for', async () => {
    process.env.DISABLE_AUTO_BACKFILL = 'true';
    await backfill(manager(), { manual: true });
    expect(searched()).toEqual({ all: true });
  });

  it('does not stop automatic backfill unless it is set', async () => {
    process.env.DISABLE_AUTO_BACKFILL = 'false';
    await backfill(manager());
    expect(ImapFlow).toHaveBeenCalledTimes(1);
  });

  it('is what a walk of every folder passes down to each folder', async () => {
    process.env.DISABLE_AUTO_BACKFILL = 'true';
    const mgr = new ImapManager(null);
    clearInterval(mgr._folderStatusTimer);
    clearInterval(mgr._healthCheckTimer);
    clearInterval(mgr._snippetSchedulerTimer);
    mgr._bgConnSem = { acquire: vi.fn(), release: vi.fn() };
    mgr.broadcast = vi.fn();
    mgr.refreshBulkFlags = vi.fn(() => Promise.resolve());
    mgr.startSnippetIndexer = vi.fn(() => Promise.resolve());
    mgr.backfillMessages = vi.fn(() => Promise.resolve());
    mgr._secondaryConnectBlocked = () => null;
    await mgr.backfillAllFolders(account);
    expect(mgr.backfillMessages.mock.calls.every(([, , options]) => options?.manual === false)).toBe(true);
    await mgr.backfillAllFolders(account, { manual: true }).catch(() => {});
    expect(mgr.backfillMessages).toHaveBeenCalledWith(account, 'INBOX', expect.objectContaining({ manual: true }));
  });
});
