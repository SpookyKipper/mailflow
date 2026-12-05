// The OpenPGP crypto layer. openpgp.js is imported dynamically, so browsers that never
// touch an encrypted message do not download it. The unlocked private key lives only in
// this module's memory for the session: storage (utils/pgpKeys.js) always holds the
// passphrase-encrypted armor, and nothing here writes key material anywhere else.
//
// The unlock state is a tiny external store so components re-render on lock/unlock
// (usePgpState, below) without threading another slice through the mail store.

import {
  getPrivateKeyRecord,
  savePrivateKeyRecord,
  clearPrivateKeyRecord,
} from './pgpKeys.js';

let openpgpPromise = null;
async function lib() {
  if (!openpgpPromise) openpgpPromise = import('openpgp');
  return openpgpPromise;
}

let unlockedKey = null; // decrypted openpgp.PrivateKey, this session only
let keyMeta = null; // { fingerprint, emails } of the stored key
// The external-store snapshot: one immutable object, replaced (never mutated) on change,
// so useSyncExternalStore sees a stable value between changes.
let snapshot = { unlocked: false, meta: null };
const listeners = new Set();

function publish() {
  snapshot = { unlocked: Boolean(unlockedKey), meta: keyMeta };
  listeners.forEach(l => l());
}

export function pgpSubscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function pgpSnapshot() {
  return snapshot;
}

export function isUnlocked() { return Boolean(unlockedKey); }
export function keyInfo() { return keyMeta; }

export function lock() {
  if (!unlockedKey) return;
  unlockedKey = null;
  publish();
}

function requireKey() {
  if (!unlockedKey) {
    const err = new Error('PGP key is locked');
    err.code = 'PGP_LOCKED';
    throw err;
  }
  return unlockedKey;
}

// Validates and stores a private key, encrypted under `passphrase`. The passphrase never
// leaves this function. Returns the key metadata for display.
export async function importPrivateKey(armored, passphrase) {
  const openpgp = await lib();
  let key = await openpgp.readKey({ armoredKey: armored }).catch(() => {
    throw new Error('Not a readable OpenPGP key');
  });
  if (key.isPrivate() !== true) throw new Error('Not a private key');
  if (!passphrase) throw new Error('A passphrase is required');
  // Exports from Thunderbird or GnuPG arrive passphrase-protected, and encryptKey refuses
  // an already-protected key. The passphrase entered is the key's own: decrypt first, then
  // re-encrypt, which also normalizes keys protected only in parts.
  if (!key.isDecrypted()) {
    try {
      key = await openpgp.decryptKey({ privateKey: key, passphrase });
    } catch {
      const err = new Error('This key is protected by its own passphrase — enter the passphrase of the key itself');
      err.code = 'PGP_KEY_PASSPHRASE_MISMATCH';
      throw err;
    }
  }
  const encrypted = await openpgp.encryptKey({ privateKey: key, passphrase });
  const emails = key.users.map(u => u.userID?.email).filter(Boolean);
  const meta = { fingerprint: key.getFingerprint().toUpperCase(), emails };
  await savePrivateKeyRecord({ armored: encrypted.armor(), ...meta });
  keyMeta = meta;
  publish();
  return meta;
}

export async function removePrivateKey() {
  lock();
  keyMeta = null;
  await clearPrivateKeyRecord();
  publish();
}

// Decrypts the stored key into memory for the session. A wrong passphrase rejects.
export async function unlockStoredKey(passphrase) {
  const record = await getPrivateKeyRecord();
  if (!record) throw new Error('No key imported');
  const openpgp = await lib();
  const key = await openpgp.decryptKey({
    privateKey: await openpgp.readKey({ armoredKey: record.armored }),
    passphrase,
  });
  unlockedKey = key;
  keyMeta = { fingerprint: record.fingerprint, emails: record.emails };
  publish();
  return keyMeta;
}

// The user's own public key, armored — always encrypted to so the Sent copy stays readable.
export async function ownPublicKeyArmored() {
  const key = requireKey();
  return key.toPublic().armor();
}

// Metadata of an armored public key, for the contact key list.
export async function describePublicKey(armored) {
  const openpgp = await lib();
  const key = await openpgp.readKey({ armoredKey: armored }).catch(() => {
    throw new Error('Not a readable OpenPGP key');
  });
  return {
    fingerprint: key.getFingerprint().toUpperCase(),
    emails: key.users.map(u => u.userID?.email).filter(Boolean),
  };
}

// Decrypts an inline PGP block to text.
export async function decryptArmoredText(armored) {
  const openpgp = await lib();
  const { data } = await openpgp.decrypt({
    message: await openpgp.readMessage({ armoredMessage: armored }),
    decryptionKeys: requireKey(),
  });
  return data;
}

// Decrypts the payload of a PGP/MIME message. RFC 3156 ships it as ASCII armor inside the
// octet-stream part, but a binary OpenPGP message is also accepted, as some senders use.
export async function decryptBytes(bytes) {
  const openpgp = await lib();
  const text = new TextDecoder().decode(bytes);
  const message = text.startsWith('-----BEGIN PGP MESSAGE-----')
    ? await openpgp.readMessage({ armoredMessage: text })
    : await openpgp.readMessage({ binaryMessage: bytes });
  const { data } = await openpgp.decrypt({
    message,
    decryptionKeys: requireKey(),
    format: 'binary',
  });
  return data;
}

// Encrypts text for sending, to every recipient key given plus the user's own, so the
// Sent copy decrypts. Throws with `missing` naming recipients without an imported key.
export async function encryptToArmored(text, { recipientKeys, missing = [] }) {
  if (missing.length) {
    const err = new Error('Missing recipient public keys');
    err.code = 'PGP_MISSING_KEYS';
    err.missing = missing;
    throw err;
  }
  const openpgp = await lib();
  const encryptionKeys = await Promise.all(
    [...recipientKeys].map(a => openpgp.readKey({ armoredKey: a })));
  return openpgp.encrypt({
    message: await openpgp.createMessage({ text }),
    encryptionKeys: [...encryptionKeys, requireKey().toPublic()],
    format: 'armored',
  });
}
