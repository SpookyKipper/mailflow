// The PGP crypto layer, against real OpenPGP.js: import under a passphrase, unlock, decrypt
// inline armor and a PGP/MIME payload (armored and binary), and encrypt a send to a
// recipient plus self. Storage is the in-memory backend, so no IndexedDB is involved.

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as openpgp from 'openpgp';
import {
  importPrivateKey, unlockStoredKey, removePrivateKey, isUnlocked, lock,
  decryptArmoredText, decryptBytes, encryptToArmored, describePublicKey,
} from './pgp.js';
import { setPgpKeysBackendForTest } from './pgpKeys.js';

const PASSPHRASE = 'correct horse battery staple';

const memoryBackend = () => {
  const map = new Map();
  return {
    get: async id => map.get(id),
    put: async (id, value) => { map.set(id, value); },
    delete: async id => { map.delete(id); },
    scan: async prefix => [...map.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v),
  };
};

let keyArmored;
let recipientArmored;
let recipientPrivateKey;

beforeEach(async () => {
  setPgpKeysBackendForTest(memoryBackend());
  if (!keyArmored) {
    keyArmored = (await openpgp.generateKey({
      type: 'ecc', curve: 'curve25519', userIDs: [{ email: 'me@example.com', name: 'Me' }], format: 'armored',
    })).privateKey;
    const recipient = await openpgp.generateKey({
      type: 'ecc', curve: 'curve25519', userIDs: [{ email: 'friend@example.com', name: 'Friend' }], format: 'armored',
    });
    recipientArmored = recipient.publicKey;
    recipientPrivateKey = recipient.privateKey;
  }
});

describe('import, unlock, lock, remove', () => {
  test('import stores the key encrypted and reports its metadata', async () => {
    const meta = await importPrivateKey(keyArmored, PASSPHRASE);
    assert.match(meta.fingerprint, /^[0-9A-F]{40}$/);
    assert.deepEqual(meta.emails, ['me@example.com']);
    assert.equal(isUnlocked(), false);
  });

  test('an already passphrase-protected key imports under its own passphrase', async () => {
    // A Thunderbird/GnuPG export: the private key itself ships encrypted.
    const protectedArmored = (await openpgp.encryptKey({
      privateKey: await openpgp.readKey({ armoredKey: keyArmored }),
      passphrase: 'key-own-pass',
    })).armor();
    const meta = await importPrivateKey(protectedArmored, 'key-own-pass');
    assert.match(meta.fingerprint, /^[0-9A-F]{40}$/);
    const unlocked = await unlockStoredKey('key-own-pass');
    assert.equal(unlocked.emails[0], 'me@example.com');
    lock();
    // The key's own passphrase is required: anything else is refused at import.
    await assert.rejects(
      () => importPrivateKey(protectedArmored, 'not the key passphrase'),
      err => err.code === 'PGP_KEY_PASSPHRASE_MISMATCH',
    );
  });

  test('unlocking with the right passphrase works, the wrong one does not', async () => {
    await importPrivateKey(keyArmored, PASSPHRASE);
    await assert.rejects(() => unlockStoredKey('wrong'), /Error|passphrase/i);
    const meta = await unlockStoredKey(PASSPHRASE);
    assert.equal(meta.emails[0], 'me@example.com');
    assert.equal(isUnlocked(), true);
    lock();
    assert.equal(isUnlocked(), false);
  });

  test('removing clears the stored key', async () => {
    await importPrivateKey(keyArmored, PASSPHRASE);
    await removePrivateKey();
    await assert.rejects(() => unlockStoredKey(PASSPHRASE), /No key imported/);
  });
});

describe('decrypt', () => {
  test('inline armor round-trips', async () => {
    await importPrivateKey(keyArmored, PASSPHRASE);
    await unlockStoredKey(PASSPHRASE);
    const message = await openpgp.encrypt({
      message: await openpgp.createMessage({ text: 'secret words' }),
      encryptionKeys: await openpgp.readKey({ armoredKey: keyArmored }).then(k => k.toPublic()),
      format: 'armored',
    });
    assert.equal(await decryptArmoredText(message), 'secret words');
  });

  test('the PGP/MIME payload decrypts armored or binary', async () => {
    await importPrivateKey(keyArmored, PASSPHRASE);
    await unlockStoredKey(PASSPHRASE);
    const message = await openpgp.encrypt({
      message: await openpgp.createMessage({ text: 'mime payload' }),
      encryptionKeys: await openpgp.readKey({ armoredKey: keyArmored }).then(k => k.toPublic()),
      format: 'armored',
    });
    const armoredBytes = new TextEncoder().encode(message);
    assert.equal(new TextDecoder().decode(await decryptBytes(armoredBytes)), 'mime payload');
    const binary = await openpgp.encrypt({
      message: await openpgp.createMessage({ text: 'mime payload' }),
      encryptionKeys: await openpgp.readKey({ armoredKey: keyArmored }).then(k => k.toPublic()),
      format: 'binary',
    });
    assert.equal(new TextDecoder().decode(await decryptBytes(binary)), 'mime payload');
  });

  test('decrypting while locked throws the PGP_LOCKED code', async () => {
    await importPrivateKey(keyArmored, PASSPHRASE);
    lock();
    assert.equal(isUnlocked(), false);
    const message = await openpgp.encrypt({
      message: await openpgp.createMessage({ text: 'x' }),
      encryptionKeys: await openpgp.readKey({ armoredKey: keyArmored }).then(k => k.toPublic()),
      format: 'armored',
    });
    await assert.rejects(() => decryptArmoredText(message), err => err.code === 'PGP_LOCKED');
  });
});

describe('encryptToArmored', () => {
  test('encrypts to the recipient and self', async () => {
    await importPrivateKey(keyArmored, PASSPHRASE);
    await unlockStoredKey(PASSPHRASE);
    const armored = await encryptToArmored('for both of us', { recipientKeys: [recipientArmored] });
    // Self: the session key decrypts the Sent copy.
    assert.equal(await decryptArmoredText(armored), 'for both of us');
    // Recipient: the matching private half reads it.
    const { data } = await openpgp.decrypt({
      message: await openpgp.readMessage({ armoredMessage: armored }),
      decryptionKeys: await openpgp.readKey({ armoredKey: recipientPrivateKey }),
    });
    assert.equal(data, 'for both of us');
  });

  test('refuses with the missing addresses when a recipient has no key', async () => {
    await importPrivateKey(keyArmored, PASSPHRASE);
    await unlockStoredKey(PASSPHRASE);
    await assert.rejects(
      () => encryptToArmored('x', { recipientKeys: [], missing: ['a@b.com', 'c@d.com'] }),
      err => { assert.deepEqual(err.missing, ['a@b.com', 'c@d.com']); assert.equal(err.code, 'PGP_MISSING_KEYS'); return true; },
    );
  });
});

describe('describePublicKey', () => {
  test('reads fingerprint and emails from an armored public key', async () => {
    const meta = await describePublicKey(recipientArmored);
    assert.match(meta.fingerprint, /^[0-9A-F]{40}$/);
    assert.deepEqual(meta.emails, ['friend@example.com']);
  });

  test('rejects something that is not a key', async () => {
    await assert.rejects(() => describePublicKey('not a key'), /Not a readable OpenPGP key/);
  });
});
