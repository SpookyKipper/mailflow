// The encrypted send path: the plain message assembled from body, signature and quote, and
// the payload transformation applied before the send request. The full round-trip runs on
// real OpenPGP.js with the in-memory key backend (no IndexedDB, no DOM).

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as openpgp from 'openpgp';
import { buildPlainMessage, encryptInlineSendPayload } from './pgpSend.js';
import { importPrivateKey, unlockStoredKey } from './pgp.js';
import { setPgpKeysBackendForTest, saveContactKey } from './pgpKeys.js';

const PASSPHRASE = 'correct horse battery staple';
let keyArmored;
let recipientPublicKey;

beforeEach(async () => {
  setPgpKeysBackendForTest((() => {
    const map = new Map();
    return {
      get: async id => map.get(id),
      put: async (id, value) => { map.set(id, value); },
      delete: async id => { map.delete(id); },
      scan: async prefix => [...map.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v),
    };
  })());
  if (!keyArmored) {
    keyArmored = (await openpgp.generateKey({
      type: 'ecc', curve: 'curve25519', userIDs: [{ email: 'me@example.com', name: 'Me' }], format: 'armored',
    })).privateKey;
    recipientPublicKey = (await openpgp.generateKey({
      type: 'ecc', curve: 'curve25519', userIDs: [{ email: 'friend@example.com', name: 'Friend' }], format: 'armored',
    })).publicKey;
  }
});

describe('buildPlainMessage', () => {
  test('plain body, then the signature, then the quote', () => {
    const out = buildPlainMessage({
      body: 'Hello there',
      bodyIsHtml: false,
      editedSignature: 'Me',
      quotedBody: '\n\n> earlier words',
    });
    assert.equal(out, 'Hello there\n\n-- \nMe\n\n> earlier words');
  });

  test('a plain body alone stays as written', () => {
    assert.equal(buildPlainMessage({ body: 'Just this', bodyIsHtml: false, editedSignature: '', quotedBody: null }), 'Just this');
  });
});

describe('encryptInlineSendPayload', () => {
  test('the sent payload is an armored text body, with signature and quote folded inside', async () => {
    await importPrivateKey(keyArmored, PASSPHRASE);
    await unlockStoredKey(PASSPHRASE);
    await saveContactKey('friend@example.com', recipientPublicKey);
    const payload = {
      body: 'Encrypted hello',
      bodyIsHtml: true,
      editedSignature: 'Me',
      quotedBody: '\n\n> earlier words',
      to: ['friend@example.com'],
      subject: 'Hi',
    };
    const fields = await encryptInlineSendPayload(payload, { recipientEmails: ['friend@example.com'] });
    assert.equal(fields.bodyIsHtml, false);
    assert.equal(fields.editedSignature, '');
    assert.equal(fields.quotedBody, undefined);
    assert.match(fields.body, /^-----BEGIN PGP MESSAGE-----/);
    // Everything the user wrote is inside the armor, and nothing of it remains outside.
    const openpgpMod = await import('openpgp');
    const { data } = await openpgpMod.decrypt({
      message: await openpgpMod.readMessage({ armoredMessage: fields.body }),
      decryptionKeys: await openpgpMod.readKey({ armoredKey: keyArmored }),
    });
    assert.match(data, /Encrypted hello/);
    assert.match(data, /-- \nMe/);
    assert.match(data, /> earlier words/);
  });

  test('a recipient without an imported key fails with the address named', async () => {
    await importPrivateKey(keyArmored, PASSPHRASE);
    await unlockStoredKey(PASSPHRASE);
    await assert.rejects(
      () => encryptInlineSendPayload({ body: 'x', bodyIsHtml: false, editedSignature: '', quotedBody: null }, { recipientEmails: ['nobody@example.com'] }),
      err => { assert.deepEqual(err.missing, ['nobody@example.com']); assert.equal(err.code, 'PGP_MISSING_KEYS'); return true; },
    );
  });
});
