// A folder-status pass must ask a question, not buy a session to ask it in.
//
// The rotation runs once a minute per account. On a host with twenty-six accounts that was
// twenty-six fresh logins a minute, on top of every poll tick's own login — the login rate a
// per-IP limit is spent on, and the difference between MailFlow and a desktop client, which keeps
// one session per account and sends STATUS on it. These tests pin the borrowing rule: a session
// the account already has open answers the pass, an account with none still logs in as before, and
// the integrity path (which does real work on the session) is deliberately not a borrower.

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
import { ImapFlow, } from 'imapflow';
import { query } from './db.js';
import { resolveForConnection } from './hostValidation.js';
import { getConnectionPolicy } from './connectionPolicy.js';
import { ImapManager } from './imapManager.js';

const account = {
  id: 'acct-status', user_id: 'u1', email_address: 'me@example.test', enabled: true,
  imap_host: 'us2.workspace.org', imap_port: 993, imap_tls: true,
  auth_user: 'me@example.test', auth_pass: 'enc',
};

const session = (extra = {}) => Object.assign(new EventEmitter(), {
  usable: true,
  mailbox: { exists: 3, uidValidity: 1, uidNext: 4 },
  connect: vi.fn().mockResolvedValue(),
  noop: vi.fn().mockResolvedValue(true),
  close: vi.fn(),
  logout: vi.fn().mockResolvedValue(),
  ...extra,
});

const manager = () => {
  const mgr = new ImapManager(null);
  clearInterval(mgr._folderStatusTimer);
  clearInterval(mgr._healthCheckTimer);
  clearInterval(mgr._snippetSchedulerTimer);
  mgr._bgConnSem = { acquire: vi.fn(), release: vi.fn() };
  mgr.broadcast = vi.fn();
  return mgr;
};

let mgr;
beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  query.mockReset().mockResolvedValue({ rows: [{ ...account }] });
  getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: true });
  resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
  ImapFlow.mockReset();
  ImapFlow.mockImplementation(function () { return session(); });
  mgr = manager();
});
afterEach(() => vi.restoreAllMocks());

describe('a status pass on an account with a session open', () => {
  it('runs on the persistent connection and opens no login', async () => {
    const persistent = session();
    mgr.connections.set(account.id, persistent);
    const seen = [];
    const result = await mgr._withCountClient(account, async client => {
      seen.push(client);
      return 'counts';
    }, { borrow: true });

    expect(result).toBe('counts');
    expect(seen).toEqual([persistent]);
    expect(ImapFlow).not.toHaveBeenCalled();
    expect(persistent.noop).toHaveBeenCalledOnce();     // the selected mailbox is not read frozen
    expect(persistent.close).not.toHaveBeenCalled();    // the owner closes it, not this pass
  });

  it('runs on the session a poll tick is using right now', async () => {
    const polling = session();
    mgr._pollOnlyClients.set(account.id, polling);
    const seen = [];
    await mgr._withCountClient(account, async client => { seen.push(client); }, { borrow: true });
    expect(seen).toEqual([polling]);
    expect(ImapFlow).not.toHaveBeenCalled();
  });

  it('ignores a session that is no longer usable', async () => {
    mgr.connections.set(account.id, session({ usable: false }));
    const seen = [];
    await mgr._withCountClient(account, async client => { seen.push(client); }, { borrow: true });
    expect(ImapFlow).toHaveBeenCalledOnce();  // a dead session is not a session
    expect(seen[0]).not.toBe(mgr.connections.get(account.id));
  });

  it('does not arm a ladder or close the session when the pass fails', async () => {
    const persistent = session({ noop: vi.fn().mockRejectedValue(new Error('Socket timeout')) });
    mgr.connections.set(account.id, persistent);
    await expect(mgr._withCountClient(account, async () => {}, { borrow: true }))
      .rejects.toThrow(/Live session refresh/);
    expect(persistent.close).not.toHaveBeenCalled();
  });
});

describe('a call that was not invited to borrow', () => {
  it('still opens its own login for the integrity pass', async () => {
    mgr.connections.set(account.id, session());
    const seen = [];
    await mgr._withCountClient(account, async client => { seen.push(client); });
    expect(ImapFlow).toHaveBeenCalledOnce();
    expect(seen[0]).not.toBe(mgr.connections.get(account.id));
  });
});

describe('an account with nothing open', () => {
  it('logs in as before', async () => {
    const seen = [];
    await mgr._withCountClient(account, async client => { seen.push(client); }, { borrow: true });
    expect(ImapFlow).toHaveBeenCalledOnce();
    expect(seen).toHaveLength(1);
  });
});
