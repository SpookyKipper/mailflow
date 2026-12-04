// A host that refuses logins refuses all of them.
//
// Per-account ladders space one account's retries. On a server where many accounts share an
// address, that is many logins per cycle at a host that is already saying no — which is how a
// burst becomes a block, and how a block never clears. These tests pin the aggregate rule: a
// streak of host-level failures benches the whole host for a cooldown, one wave is allowed when
// it expires, and a rejected password never counts (that is one account's problem).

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
import {
  connectImapClient, hostLoginBlockedMs, hostLoginCooldownMs, isHostLoginFailure, isTlsFailure,
  noteHostLoginFailure, noteHostLoginSuccess, resetHostLoginBackoff,
} from './imapManager.js';

const HOST = 'us2.workspace.org';
const account = { id: 'acct-1', email_address: 'me@example.test', imap_host: HOST, imap_port: 993, imap_tls: true, auth_user: 'me@example.test', auth_pass: 'enc' };
const resolved = { host: '127.0.0.1', addresses: ['127.0.0.1'], servername: null };

// The exact line from the incident: the reseller answers refused logins with plaintext, so the
// TLS record header is not a TLS record header.
const TLS_BLOCK = '281473195444704:error:1408F10B:SSL routines:ssl3_get_record:wrong version number:../ssl/record/ssl3_record.c:331:';
const AUTH = 'Invalid credentials (Failure)';

const client = (error) => Object.assign(new EventEmitter(), {
  connect: error ? vi.fn().mockRejectedValue(error) : vi.fn().mockResolvedValue(),
  close: vi.fn(),
  logout: vi.fn().mockResolvedValue(),
});
const connect = () => connectImapClient(account, resolved, {}, 5000, 'Test connect');

let now;
beforeEach(() => {
  resetHostLoginBackoff();
  now = Date.now();
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  ImapFlow.mockReset();
});
afterEach(() => {
  resetHostLoginBackoff();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('classifying a failure as the host’s', () => {
  it('recognises a plaintext answer where TLS was expected', () => {
    expect(isTlsFailure(TLS_BLOCK)).toBe(true);
    expect(isTlsFailure('SSL routines:tls_validate_record_header:wrong version number')).toBe(true);
    expect(isTlsFailure(AUTH)).toBe(false);
    expect(isTlsFailure('Command failed')).toBe(false);
  });

  it('counts TLS blocks and provider refusals, but never a rejected password', () => {
    expect(isHostLoginFailure(TLS_BLOCK)).toBe(true);
    expect(isHostLoginFailure('[LIMIT] Rate limit hit')).toBe(true);
    expect(isHostLoginFailure('Connection not available')).toBe(true);
    expect(isHostLoginFailure(AUTH)).toBe(false);
    expect(isHostLoginFailure('[AUTHENTICATIONFAILED] Server said no')).toBe(false);
  });

  it('does not start cooling down on the first failure', () => {
    expect(hostLoginCooldownMs(1)).toBe(0);
    expect(hostLoginCooldownMs(2)).toBe(0);
    expect(hostLoginCooldownMs(3)).toBe(30 * 1000);
    expect(hostLoginCooldownMs(4)).toBe(60 * 1000);
    expect(hostLoginCooldownMs(40)).toBe(15 * 60 * 1000);
  });

  // A host that answers in plaintext is not merely busy: the lockout it imposes lasts about an
  // hour, so probing every 30 seconds is what keeps it locked.
  it('gives a TLS block the lockout scale it actually imposes', () => {
    expect(hostLoginCooldownMs(2, { tls: true })).toBe(0);
    expect(hostLoginCooldownMs(3, { tls: true })).toBe(15 * 60 * 1000);
    expect(hostLoginCooldownMs(4, { tls: true })).toBe(30 * 60 * 1000);
    expect(hostLoginCooldownMs(5, { tls: true })).toBe(60 * 60 * 1000);
    expect(hostLoginCooldownMs(9, { tls: true })).toBe(60 * 60 * 1000);
  });

  it('lets the failure kind choose the scale', () => {
    for (let i = 0; i < 3; i++) noteHostLoginFailure(HOST, Date.now(), { tls: true });
    expect(hostLoginBlockedMs(HOST)).toBe(15 * 60 * 1000);
  });
});

describe('the host breaker', () => {
  it('blocks only once a streak reaches the threshold, then expires', () => {
    noteHostLoginFailure(HOST);
    noteHostLoginFailure(HOST);
    expect(hostLoginBlockedMs(HOST)).toBe(0);
    expect(noteHostLoginFailure(HOST)).toEqual({ failures: 3, ms: 30 * 1000 });
    expect(hostLoginBlockedMs(HOST)).toBe(30 * 1000);
    expect(hostLoginBlockedMs(HOST, now + 30 * 1000)).toBe(0);
  });

  it('keeps one host out of another’s way', () => {
    for (let i = 0; i < 3; i++) noteHostLoginFailure(HOST);
    expect(hostLoginBlockedMs(HOST)).toBeGreaterThan(0);
    expect(hostLoginBlockedMs('imap.gmail.com')).toBe(0);
  });

  it('is cleared by a login that works', () => {
    for (let i = 0; i < 3; i++) noteHostLoginFailure(HOST);
    noteHostLoginSuccess(HOST);
    expect(hostLoginBlockedMs(HOST)).toBe(0);
    noteHostLoginFailure(HOST);
    expect(hostLoginBlockedMs(HOST)).toBe(0);
  });
});

describe('a connect against a blocked host', () => {
  it('opens no socket at all until the cooldown passes', async () => {
    ImapFlow.mockImplementation(function () { return client(new Error(TLS_BLOCK)); });
    for (let i = 0; i < 3; i++) await expect(connect()).rejects.toThrow(/wrong version number/);
    expect(ImapFlow).toHaveBeenCalledTimes(3);

    await expect(connect()).rejects.toThrow(/temporarily unavailable/);
    expect(ImapFlow).toHaveBeenCalledTimes(3);

    // Fifteen minutes, not thirty seconds: this host's TLS lockout lasts about an hour, so the
    // first probe is deliberately late.
    vi.setSystemTime(now + 15 * 60 * 1000 + 1000);
    await expect(connect()).rejects.toThrow(/wrong version number/);
    expect(ImapFlow).toHaveBeenCalledTimes(4);
  });

  it('never benches a host because one account has the wrong password', async () => {
    ImapFlow.mockImplementation(function () { return client(new Error(AUTH)); });
    for (let i = 0; i < 5; i++) await expect(connect()).rejects.toThrow(/Invalid credentials/);
    expect(ImapFlow).toHaveBeenCalledTimes(5);
    expect(hostLoginBlockedMs(HOST)).toBe(0);
  });

  it('forgets the streak when a login succeeds', async () => {
    ImapFlow.mockImplementation(function () { return client(new Error(TLS_BLOCK)); });
    for (let i = 0; i < 3; i++) await expect(connect()).rejects.toThrow(/wrong version number/);

    vi.setSystemTime(now + 15 * 60 * 1000 + 1000);
    ImapFlow.mockImplementation(function () { return client(); });
    await expect(connect()).resolves.toBeTruthy();
    expect(hostLoginBlockedMs(HOST)).toBe(0);

    ImapFlow.mockImplementation(function () { return client(new Error(TLS_BLOCK)); });
    await expect(connect()).rejects.toThrow(/wrong version number/);
    expect(hostLoginBlockedMs(HOST)).toBe(0);
  });
});
