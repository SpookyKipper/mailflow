import { describe, it, expect, vi } from 'vitest';

vi.mock('imapflow', () => ({ ImapFlow: vi.fn() }));
vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn(), refreshGoogleToken: vi.fn() }));
vi.mock('./encryption.js', () => ({ decrypt: vi.fn(), encrypt: vi.fn() }));
vi.mock('./messageParser.js', () => ({ parseMessage: vi.fn(), parseMailboxList: vi.fn(), buildSnippetFromHtml: vi.fn(), snippetFromBody: vi.fn(), decodeMimeWords: vi.fn(), detectBulkFromParsedHeaders: vi.fn(), parseRawHeaders: vi.fn(), enrichParsedMetadata: vi.fn(p => p), MAX_HEADER_FIELD: 500 }));
vi.mock('./emailSanitizer.js', () => ({ sanitizeEmail: vi.fn() }));
vi.mock('./aiProvider.js', () => ({ getAiStatus: vi.fn(), completeText: vi.fn() }));
vi.mock('./pushNotifications.js', () => ({ sendPushToUser: vi.fn() }));
vi.mock('../utils/redact.js', () => ({ redactEmail: vi.fn(e => e) }));
vi.mock('./connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn() }));
vi.mock('./spamPipeline.js', () => ({ classifyAndTagMessage: vi.fn() }));
vi.mock('./mailAccess.js', () => ({ getAccountAddresses: vi.fn(async () => []) }));
vi.mock('./hostValidation.js', () => ({ resolveForConnection: vi.fn(), createPinnedLookup: vi.fn() }));

import { pollIntervalMs, DEFAULT_POLL_INTERVAL_MS, DEFAULT_SYNC_INTERVAL_MS } from './providers.js';
import { pollPhaseMs, firstPollDelayMs } from './imapManager.js';

const account = (host, extra = {}) => ({ id: 'a1', imap_host: host, oauth_provider: null, ...extra });

describe('pollIntervalMs', () => {
  it('re-checks an IDLE-pushed INBOX on the slow backstop cadence', () => {
    expect(DEFAULT_POLL_INTERVAL_MS).toBe(30 * 60 * 1000);
    expect(pollIntervalMs(account('us2.workspace.org'))).toBe(DEFAULT_POLL_INTERVAL_MS);
  });

  it('leaves Gmail on the minute, because its IDLE does not push flag changes', () => {
    expect(DEFAULT_SYNC_INTERVAL_MS).toBe(60 * 1000);
    expect(pollIntervalMs(account('imap.gmail.com'))).toBe(DEFAULT_SYNC_INTERVAL_MS);
    expect(pollIntervalMs(account('imap.googlemail.com'))).toBe(DEFAULT_SYNC_INTERVAL_MS);
  });

  it('honours an interval the user chose', () => {
    expect(pollIntervalMs(account('us2.workspace.org'), 15000)).toBe(15000);
    expect(pollIntervalMs(account('imap.gmail.com'), 120000)).toBe(120000);
  });

  it('still applies the provider ceiling to the slow default', () => {
    expect(pollIntervalMs(account('imap.purelymail.com'))).toBe(120000);
  });
});

describe('pollPhaseMs', () => {
  const interval = DEFAULT_POLL_INTERVAL_MS;

  it('is stable for the same account, so a restart does not re-deal the offsets', () => {
    const a = pollPhaseMs('0b5f2e6a-1c4d-4e8a-9f3b-2a7c1d0e5f42', interval);
    const b = pollPhaseMs('0b5f2e6a-1c4d-4e8a-9f3b-2a7c1d0e5f42', interval);
    expect(a).toBe(b);
  });

  it('lands inside the interval', () => {
    for (let i = 0; i < 200; i++) {
      const phase = pollPhaseMs(`account-${i}`, interval);
      expect(phase).toBeGreaterThanOrEqual(0);
      expect(phase).toBeLessThan(interval);
    }
    expect(pollPhaseMs('anything', 60000)).toBeLessThan(60000);
  });

  it('spreads a fleet across the whole interval instead of a 30-second window', () => {
    const phases = Array.from({ length: 26 }, (_, i) => pollPhaseMs(`acct-${i}`, interval));
    const oldest = Math.min(...phases);
    const newest = Math.max(...phases);
    expect(newest - oldest).toBeGreaterThan(interval * 0.8);
    expect(new Set(phases).size).toBe(26);
  });

  it('degrades to zero rather than NaN for a missing id or interval', () => {
    expect(pollPhaseMs(undefined, interval)).toBe(0);
    expect(pollPhaseMs('a1', 0)).toBe(0);
  });
});

describe('firstPollDelayMs', () => {
  it('uses the stable phase once the interval is long enough to spread a fleet', () => {
    const interval = DEFAULT_POLL_INTERVAL_MS;
    expect(firstPollDelayMs('acct-1', interval)).toBe(pollPhaseMs('acct-1', interval));
    expect(firstPollDelayMs('acct-1', interval)).toBe(firstPollDelayMs('acct-1', interval));
  });

  it('keeps a short interval inside a half-minute window', () => {
    for (let i = 0; i < 50; i++) {
      const delay = firstPollDelayMs(`acct-${i}`, DEFAULT_SYNC_INTERVAL_MS);
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThan(DEFAULT_SYNC_INTERVAL_MS);
    }
  });
});
