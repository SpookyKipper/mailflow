// The PGP crypto layer, against real OpenPGP.js: import under a passphrase (protected,
// unprotected and armor-damaged keys), multiple keys with per-key unlock, decryption of
// inline armor and PGP/MIME payloads, and encryption to recipients plus all own keys.
// Storage is the in-memory backend, so no IndexedDB is involved.

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as openpgp from 'openpgp';
import {
  importPrivateKey, unlockKeys, removeKey, listPrivateKeys, isUnlocked, lock,
  isFingerprintUnlocked, decryptArmoredText, decryptBytes, encryptToArmored,
  describePublicKey, repairArmor,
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

let keyArmored; // own key, 'me@example.com'
let keyArmored2; // own second key, 'also-me@example.com'
let recipientArmored; // contact public key
let recipientPrivateKey; // its private half, for proving the recipient can read

beforeEach(async () => {
  setPgpKeysBackendForTest(memoryBackend());
  lock(); // the unlocked set is module state; no test starts with another's keys
  if (!keyArmored) {
    keyArmored = (await openpgp.generateKey({
      type: 'ecc', curve: 'curve25519', userIDs: [{ email: 'me@example.com', name: 'Me' }], format: 'armored',
    })).privateKey;
    keyArmored2 = (await openpgp.generateKey({
      type: 'ecc', curve: 'curve25519', userIDs: [{ email: 'also-me@example.com', name: 'Me Too' }], format: 'armored',
    })).privateKey;
    const recipient = await openpgp.generateKey({
      type: 'ecc', curve: 'curve25519', userIDs: [{ email: 'friend@example.com', name: 'Friend' }], format: 'armored',
    });
    recipientArmored = recipient.publicKey;
    recipientPrivateKey = recipient.privateKey;
  }
});

const encryptTo = async (text, armoredKey) => openpgp.encrypt({
  message: await openpgp.createMessage({ text }),
  encryptionKeys: await openpgp.readKey({ armoredKey }),
  format: 'armored',
});

// Drops the armor's blank line the way a mail client does, between headers and data.
const dropArmorBlankLine = (armored) => {
  const lines = armored.split('\n');
  const firstBlank = lines.findIndex((l, i) => i > 0 && l === '');
  return lines.filter((l, i) => i !== firstBlank).join('\n');
};

describe('repairArmor', () => {
  test('restores the mandatory blank line mail clients drop', async () => {
    const damaged = dropArmorBlankLine(keyArmored);
    await assert.rejects(() => openpgp.readKey({ armoredKey: damaged })); // the damage is real
    const repaired = repairArmor(damaged);
    await openpgp.readKey({ armoredKey: repaired }); // and the repair parses
    assert.equal(await openpgp.readKey({ armoredKey: repaired }).then(k => k.getFingerprint()),
      await openpgp.readKey({ armoredKey: keyArmored }).then(k => k.getFingerprint()));
  });

  test('leaves intact armor and non-armor text untouched', () => {
    assert.equal(repairArmor(keyArmored), keyArmored);
    assert.equal(repairArmor('not armor at all'), 'not armor at all');
  });
});

describe('import and unlock', () => {
  test('import stores the key encrypted and reports its metadata', async () => {
    const meta = await importPrivateKey(keyArmored, PASSPHRASE);
    assert.match(meta.fingerprint, /^[0-9A-F]{40}$/);
    assert.deepEqual(meta.emails, ['me@example.com']);
    assert.equal(isUnlocked(), false);
    assert.equal((await listPrivateKeys()).length, 1);
  });

  test('an already passphrase-protected key imports under its own passphrase', async () => {
    const protectedArmored = (await openpgp.encryptKey({
      privateKey: await openpgp.readKey({ armoredKey: keyArmored }),
      passphrase: 'key-own-pass',
    })).armor();
    const meta = await importPrivateKey(protectedArmored, 'key-own-pass');
    assert.match(meta.fingerprint, /^[0-9A-F]{40}$/);
    await unlockKeys('key-own-pass');
    assert.equal(isUnlocked(), true);
    lock();
    await assert.rejects(
      () => importPrivateKey(protectedArmored, 'not the key passphrase'),
      err => err.code === 'PGP_KEY_PASSPHRASE_MISMATCH',
    );
  });

  test('a key whose armor lost its blank line still imports', async () => {
    const damaged = dropArmorBlankLine(keyArmored);
    const meta = await importPrivateKey(damaged, PASSPHRASE);
    assert.match(meta.fingerprint, /^[0-9A-F]{40}$/);
    await unlockKeys(PASSPHRASE);
    assert.equal(await decryptArmoredText(await encryptTo('round trip', keyArmored)), 'round trip');
  });

  test('multiple keys: unlock tries each; keys with other passphrases stay locked', async () => {
    await importPrivateKey(keyArmored, 'first-pass');
    await importPrivateKey(keyArmored2, 'second-pass');
    const stored = await listPrivateKeys();
    const fpA = stored.find(k => k.emails[0] === 'me@example.com').fingerprint;
    const fpB = stored.find(k => k.emails[0] === 'also-me@example.com').fingerprint;

    await unlockKeys('first-pass');
    assert.equal(isUnlocked(), true);
    assert.equal(isFingerprintUnlocked(fpA), true);
    assert.equal(isFingerprintUnlocked(fpB), false);

    await unlockKeys('second-pass');
    assert.equal(isFingerprintUnlocked(fpB), true);
  });

  test('a wrong passphrase with nothing unlocked is refused', async () => {
    await importPrivateKey(keyArmored, PASSPHRASE);
    await assert.rejects(() => unlockKeys('wrong'), err => err.code === 'PGP_WRONG_PASSPHRASE');
  });

  test('re-importing a fingerprint replaces the stored record', async () => {
    await importPrivateKey(keyArmored, PASSPHRASE);
    await importPrivateKey(keyArmored, 'new-pass');
    assert.equal((await listPrivateKeys()).length, 1);
    lock();
    await unlockKeys('new-pass');
    assert.equal(isUnlocked(), true);
  });

  test('removing a key clears its record and its unlocked state', async () => {
    const meta = await importPrivateKey(keyArmored, PASSPHRASE);
    await importPrivateKey(keyArmored2, PASSPHRASE);
    await unlockKeys(PASSPHRASE);
    await removeKey(meta.fingerprint);
    assert.equal((await listPrivateKeys()).length, 1);
    assert.equal(isFingerprintUnlocked(meta.fingerprint), false);
  });
});

describe('decrypt', () => {
  test('inline armor round-trips', async () => {
    await importPrivateKey(keyArmored, PASSPHRASE);
    await unlockKeys(PASSPHRASE);
    assert.equal(await decryptArmoredText(await encryptTo('secret words', keyArmored)), 'secret words');
  });

  test('an inline message with the armor blank line eaten by transit decrypts', async () => {
    await importPrivateKey(keyArmored, PASSPHRASE);
    await unlockKeys(PASSPHRASE);
    const armored = await encryptTo('mailed through a client that ate the blank line', keyArmored);
    // Reshape into the Mailvelope-style damage: headers spliced in after BEGIN, the
    // mandatory blank line between headers and data removed.
    const lines = armored.split('\n');
    const damaged = [
      lines[0],
      'Version: Mailvelope v6.3.0',
      'Comment: https://mailvelope.com',
      ...lines.slice(1).filter(l => l !== ''),
    ].join('\n');
    assert.equal(await decryptArmoredText(damaged), 'mailed through a client that ate the blank line');
  });

  test('the PGP/MIME payload decrypts armored or binary', async () => {
    await importPrivateKey(keyArmored, PASSPHRASE);
    await unlockKeys(PASSPHRASE);
    const armored = await encryptTo('mime payload', keyArmored);
    const armoredBytes = new TextEncoder().encode(armored);
    assert.equal(new TextDecoder().decode(await decryptBytes(armoredBytes)), 'mime payload');
    // The same payload with the armor blank line eaten in transit also decrypts.
    const damagedLines = armored.split('\n');
    const firstBlank = damagedLines.findIndex((l, i) => i > 0 && l === '');
    const damaged = new TextEncoder().encode(damagedLines.filter((l, i) => i !== firstBlank).join('\n'));
    assert.equal(new TextDecoder().decode(await decryptBytes(damaged)), 'mime payload');
    const binary = await openpgp.encrypt({
      message: await openpgp.createMessage({ text: 'mime payload' }),
      encryptionKeys: await openpgp.readKey({ armoredKey: keyArmored }).then(k => k.toPublic()),
      format: 'binary',
    });
    assert.equal(new TextDecoder().decode(await decryptBytes(binary)), 'mime payload');
  });

  test('a message to the second key decrypts once that key is unlocked', async () => {
    await importPrivateKey(keyArmored, 'first-pass');
    await importPrivateKey(keyArmored2, 'second-pass');
    await unlockKeys('first-pass');
    const message = await encryptTo('for the second me', keyArmored2);
    await assert.rejects(() => decryptArmoredText(message));
    await unlockKeys('second-pass');
    assert.equal(await decryptArmoredText(message), 'for the second me');
  });

  test('decrypting while locked throws the PGP_LOCKED code', async () => {
    await importPrivateKey(keyArmored, PASSPHRASE);
    lock();
    assert.equal(isUnlocked(), false);
    const message = await encryptTo('x', keyArmored);
    await assert.rejects(() => decryptArmoredText(message), err => err.code === 'PGP_LOCKED');
  });
});

describe('encryptToArmored', () => {
  test('encrypts to the recipient and every own key', async () => {
    await importPrivateKey(keyArmored, PASSPHRASE);
    await importPrivateKey(keyArmored2, PASSPHRASE);
    await unlockKeys(PASSPHRASE);
    const armored = await encryptToArmored('for everyone', { recipientKeys: [recipientArmored] });
    // Both own keys read it, so either device or identity can open the Sent copy.
    assert.equal(await decryptArmoredText(armored), 'for everyone');
    const { data } = await openpgp.decrypt({
      message: await openpgp.readMessage({ armoredMessage: armored }),
      decryptionKeys: await openpgp.readKey({ armoredKey: recipientPrivateKey }),
    });
    assert.equal(data, 'for everyone');
  });

  test('a recipient with no key is refused with the address named', async () => {
    await importPrivateKey(keyArmored, PASSPHRASE);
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

  test('repairs a public key whose blank line was dropped', async () => {
    const meta = await describePublicKey(dropArmorBlankLine(recipientArmored));
    assert.match(meta.fingerprint, /^[0-9A-F]{40}$/);
  });

  test('rejects something that is not a key', async () => {
    await assert.rejects(() => describePublicKey('not a key'), /Not a readable OpenPGP key/);
  });
});

describe('key transfer (export/import all)', () => {
  test('export then import on a fresh storage restores keys and contacts', async () => {
    const { importPrivateKey: ipk, unlockKeys: uk, listPrivateKeys: lpk } = await import('./pgp.js');
    const { saveContactKey: sc, listContactKeys: lc } = await import('./pgpKeys.js');
    const { exportAllKeys, importAllKeys } = await import('./pgp.js');
    const { describePublicKey: dpk } = await import('./pgp.js');

    const meta = await ipk(keyArmored, PASSPHRASE);
    await sc('friend@example.com', recipientArmored, (await dpk(recipientArmored)).fingerprint);
    const bundle = await exportAllKeys();
    const parsed = JSON.parse(bundle);
    assert.equal(parsed.format, 'mailflow-pgp-keys');
    assert.equal(parsed.privateKeys.length, 1);
    assert.equal(parsed.contacts.length, 1);

    // The other device: fresh storage, same passphrase knowledge.
    setPgpKeysBackendForTest(memoryBackend());
    const result = await importAllKeys(bundle);
    assert.deepEqual(result, { keys: 1, contacts: 1 });
    const restored = await lpk();
    assert.equal(restored.length, 1);
    assert.equal(restored[0].fingerprint, meta.fingerprint);
    await uk(PASSPHRASE);
    assert.equal(await decryptArmoredText(await encryptTo('across devices', keyArmored)), 'across devices');
    assert.equal((await lc()).length, 1);
  });

  test('a file that is not a MailFlow export is refused', async () => {
    const { importAllKeys } = await import('./pgp.js');
    await assert.rejects(() => importAllKeys('{"nope": true}'), /Not a MailFlow key export/);
    await assert.rejects(() => importAllKeys('not json at all'), /Not a MailFlow key export/);
  });
});

describe('legacy single-key storage migration', () => {
  test('a key stored before the multi-key change is picked up and re-filed', async () => {
    // The old shape: one record under the bare id, no fingerprint prefix.
    const backend = memoryBackend();
    setPgpKeysBackendForTest(backend);
    const legacyRecord = {
      fingerprint: (await openpgp.readKey({ armoredKey: keyArmored })).getFingerprint().toUpperCase(),
      emails: ['me@example.com'],
      armored: (await openpgp.encryptKey({
        privateKey: await openpgp.readKey({ armoredKey: keyArmored }),
        passphrase: PASSPHRASE,
      })).armor(),
    };
    await backend.put('private-key', legacyRecord);

    const records = await listPrivateKeys();
    assert.equal(records.length, 1);
    assert.equal(records[0].fingerprint, legacyRecord.fingerprint);
    // The legacy slot is gone; the key now lives under its fingerprint.
    assert.equal(await backend.get('private-key'), undefined);
    // And it keeps working: unlock and decrypt.
    await unlockKeys(PASSPHRASE);
    assert.equal(await decryptArmoredText(await encryptTo('after migration', keyArmored)), 'after migration');
  });

  test('a legacy record duplicating a fingerprint-keyed one is dropped, not doubled', async () => {
    const backend = memoryBackend();
    setPgpKeysBackendForTest(backend);
    await importPrivateKey(keyArmored, PASSPHRASE);
    const modern = (await listPrivateKeys())[0];
    await backend.put('private-key', { ...modern });
    const records = await listPrivateKeys();
    assert.equal(records.length, 1);
    assert.equal(await backend.get('private-key'), undefined);
  });
});

describe('private key export', () => {
  test('the exported .asc decrypts with the key passphrase', async () => {
    await importPrivateKey(keyArmored, PASSPHRASE);
    const [record] = await listPrivateKeys();
    assert.match(record.armored, /-----BEGIN PGP PRIVATE KEY BLOCK-----/);
    const key = await openpgp.decryptKey({
      privateKey: await openpgp.readKey({ armoredKey: record.armored }),
      passphrase: PASSPHRASE,
    });
    assert.equal(key.isDecrypted(), true);
  });
});
