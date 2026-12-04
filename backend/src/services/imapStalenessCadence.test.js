// A slow backstop cadence must not read as a broken connection, and the staleness probe must not
// buy a fresh login every three minutes to answer a question a reuse of the open session answers.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('imapflow', () => ({ ImapFlow: vi.fn() }));
vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('./messageParser.js', () => ({ parseMessage: vi.fn(), parseMailboxList: vi.fn(), buildSnippetFromHtml: vi.fn(), snippetFromBody: vi.fn(), decodeMimeWords: vi.fn(), detectBulkFromParsedHeaders: vi.fn(), parseRawHeaders: vi.fn(), enrichParsedMetadata: vi.fn(p => p), MAX_HEADER_FIELD: 500 }));
vi.mock('../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn(), refreshGoogleToken: vi.fn() }));
vi.mock('./emailSanitizer.js', () => ({ sanitizeEmail: vi.fn() }));
vi.mock('./encryption.js', () => ({ decrypt: vi.fn(), encrypt: vi.fn() }));
vi.mock('./hostValidation.js', () => ({ resolveForConnection: vi.fn(), createPinnedLookup: vi.fn() }));
vi.mock('./connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn() }));
vi.mock('./aiProvider.js', () => ({ getAiStatus: vi.fn(), completeText: vi.fn() }));
vi.mock('./pushNotifications.js', () => ({ sendPushToUser: vi.fn() }));
vi.mock('../utils/redact.js', () => ({ redactEmail: vi.fn(e => e) }));
vi.mock('./spamPipeline.js', () => ({ classifyAndTagMessage: vi.fn() }));
vi.mock('./mailAccess.js', () => ({ getAccountAddresses: vi.fn(async () => []) }));

import { EventEmitter } from 'node:events';
import { ImapFlow } from 'imapflow';
import { query } from './db.js';
import { resolveForConnection } from './hostValidation.js';
import { getConnectionPolicy } from './connectionPolicy.js';
import { ImapManager, staleSyncWarnMs, STALE_SYNC_WARN_MS } from './imapManager.js';
import { DEFAULT_POLL_INTERVAL_MS } from './providers.js';

describe('staleSyncWarnMs', () => {
  it('keeps the five minutes for an account polled every minute', () => {
    expect(staleSyncWarnMs(60000)).toBe(STALE_SYNC_WARN_MS);
  });

  it('allows a slow backstop a whole poll plus half of another', () => {
    expect(staleSyncWarnMs(DEFAULT_POLL_INTERVAL_MS)).toBe(DEFAULT_POLL_INTERVAL_MS * 1.5);
    expect(staleSyncWarnMs(DEFAULT_POLL_INTERVAL_MS)).toBeGreaterThan(DEFAULT_POLL_INTERVAL_MS);
  });

  it('never warns sooner than the floor, however fast the account is polled', () => {
    expect(staleSyncWarnMs(15000)).toBe(STALE_SYNC_WARN_MS);
  });
});

describe('the health check on a slow cadence', () => {
  const account = { id: 'hc-1', user_id: 'u1', email_address: 'me@example.test', imap_host: 'imap.example.test', imap_tls: true };

  let mgr;
  let healthCycle;

  beforeEach(() => {
    vi.useFakeTimers();
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    query.mockReset();
    query.mockImplementation(async sql => {
      if (sql.includes('FROM email_accounts WHERE enabled')) return { rows: [account] };
      return { rows: [] };
    });
    const interval = vi.spyOn(globalThis, 'setInterval');
    mgr = new ImapManager(null);
    healthCycle = interval.mock.calls.find(([, ms]) => ms === 90000)[0];
    vi.clearAllTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mgr.connections.set(account.id, { idling: true, usable: true, close: vi.fn() });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const warnings = () => console.warn.mock.calls.map(args => String(args[0])).filter(line => line.includes('possible stale connection'));

  it('does not call a healthy account stale between its backstop polls', async () => {
    mgr.lastSyncOkAt.set(account.id, Date.now() - 12 * 60 * 1000);
    await healthCycle();
    expect(warnings()).toEqual([]);
  });

  it('still reports a connection that has missed a whole poll', async () => {
    mgr.lastSyncOkAt.set(account.id, Date.now() - DEFAULT_POLL_INTERVAL_MS * 2);
    await healthCycle();
    expect(warnings()).toHaveLength(1);
  });
});

describe('what the staleness probe costs', () => {
  const account = { id: 'probe-1', user_id: 'u1', imap_host: 'imap.example.test', imap_tls: true };

  let mgr;
  let probeCycle;
  let logins;

  beforeEach(() => {
    vi.useFakeTimers();
    getConnectionPolicy.mockResolvedValue({ allowPrivateHosts: true });
    resolveForConnection.mockResolvedValue({ host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null });
    query.mockReset();
    query.mockImplementation(async sql => ({ rows: sql.includes('MAX(uid)') ? [{ maxuid: 100 }] : [account] }));
    const interval = vi.spyOn(globalThis, 'setInterval');
    mgr = new ImapManager(null);
    probeCycle = interval.mock.calls.find(([, ms]) => ms === 180000)[0];
    vi.clearAllTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mgr.connections.set(account.id, { close: vi.fn(), usable: true });
    logins = 0;
    ImapFlow.mockImplementation(function () {
      logins++;
      return Object.assign(new EventEmitter(), {
        connect: vi.fn().mockResolvedValue(),
        close: vi.fn(),
        usable: true,
        noop: vi.fn(async () => true),
        getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
        search: vi.fn().mockResolvedValue([]),
        fetch: vi.fn(async function* () {}),
        logout: vi.fn().mockResolvedValue(),
      });
    });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('buys one fresh login, then works over the session it already has', async () => {
    await probeCycle();
    expect(logins).toBeGreaterThan(0);
    await probeCycle();
    // The pool has to exist before it can be reused, so the second cycle may grow it once.
    const warm = logins;
    for (let cycle = 0; cycle < 4; cycle++) await probeCycle();
    expect(logins).toBe(warm);
  });

  it('buys a fresh login again once the independent check is due', async () => {
    await probeCycle();
    const afterFirst = logins;
    mgr._lastFreshProbeAt.set(account.id, Date.now() - 31 * 60 * 1000);
    await probeCycle();
    expect(logins).toBeGreaterThan(afterFirst);
  });
});
