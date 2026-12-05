// The OpenPGP crypto layer. openpgp.js is imported dynamically, so browsers that never
// touch an encrypted messages do not download it. Unlocked private keys live only in this
// module's memory for the session; storage (utils/pgpKeys.js) always holds passphrase-
// encrypted armor, never key material in the clear.
//
// Multiple private keys are supported (e.g. personal and work, or before and after a
// rotation): unlock tries the passphrase against every stored key, decryption tries every
// unlocked key, and sending encrypts to all of your own public keys so every device
// stays able to read the Sent copy.
//
// The unlock state is a tiny external store so components re-render on lock/unlock
// (usePgpState, below) without threading another slice through the mail store.

import {
  listPrivateKeyRecords,
  savePrivateKeyRecord,
  deletePrivateKeyRecord,
  listContactKeys,
  saveContactKey,
} from './pgpKeys.js';

let openpgpPromise = null;
async function lib() {
  if (!openpgpPromise) openpgpPromise = import('openpgp');
  return openpgpPromise;
}

const unlockedKeys = new Map(); // fingerprint -> decrypted openpgp.PrivateKey, this session

// The external-store snapshot: one immutable object, replaced (never mutated) on change,
// so useSyncExternalStore sees a stable value between changes.
let snapshot = { unlocked: false, count: 0, fingerprints: [] };
const listeners = new Set();

function publish() {
  const fingerprints = [...unlockedKeys.keys()];
  snapshot = { unlocked: fingerprints.length > 0, count: fingerprints.length, fingerprints };
  listeners.forEach(l => l());
}

export function pgpSubscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function pgpSnapshot() {
  return snapshot;
}

export function isUnlocked() { return snapshot.unlocked; }
export function unlockedFingerprints() { return [...unlockedKeys.keys()]; }
export function isFingerprintUnlocked(fingerprint) { return unlockedKeys.has(fingerprint); }

export function lock() {
  if (!unlockedKeys.size) return;
  unlockedKeys.clear();
  publish();
}

// Repairs common copy-paste damage to ASCII armor, keys and encrypted messages alike.
// RFC 4880 requires a blank line between the header section (the BEGIN line plus any
// Version/Comment headers) and the base64 data, and mail clients and editors that drop
// blank lines produce armor openpgp.js refuses with "Mandatory blank line between armor
// headers and armor data" (GnuPG tolerates it). The boundary is recoverable: header
// lines always contain a colon, base64 lines never do, and an already-present blank
// line is kept. Anything without a recognizable armor block is returned untouched.
export function repairArmor(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const begin = lines.findIndex(l => l.startsWith('-----BEGIN PGP '));
  if (begin === -1) return String(text ?? '');
  const end = lines.findIndex((l, i) => i > begin && l.startsWith('-----END PGP '));
  if (end === -1) return String(text ?? '');
  const block = [lines[begin].trimEnd()];
  let dataStarted = false;
  for (let i = begin + 1; i < end; i++) {
    const line = lines[i].trimEnd();
    if (dataStarted) { block.push(line); continue; }
    if (line === '') { dataStarted = true; block.push(line); continue; }
    if (line.includes(':')) { block.push(line); continue; }
    dataStarted = true;
    block.push('');
    block.push(line);
  }
  block.push(lines[end].trimEnd());
  return [...lines.slice(0, begin), ...block, ...lines.slice(end + 1)].join('\n');
}

// Validates and stores a private key, encrypted under `passphrase`. Existing keys with
// the same fingerprint are replaced. The passphrase never leaves this function.
export async function importPrivateKey(armored, passphrase) {
  const openpgp = await lib();
  const repaired = repairArmor(armored);
  let key = await openpgp.readKey({ armoredKey: repaired }).catch((err) => {
    throw new Error(`Not a readable OpenPGP key: ${err?.message || 'unknown error'}`);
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
  const fingerprint = key.getFingerprint().toUpperCase();
  const emails = key.users.map(u => u.userID?.email).filter(Boolean);
  const encrypted = await openpgp.encryptKey({ privateKey: key, passphrase });
  await savePrivateKeyRecord({
    fingerprint,
    emails,
    armored: encrypted.armor(),
    publicArmored: key.toPublic().armor(),
  }, fingerprint);
  return { fingerprint, emails };
}

// Stored keys, with metadata (armor included for export/re-unlock paths that need it).
export async function listPrivateKeys() {
  return listPrivateKeyRecords();
}

export async function removeKey(fingerprint) {
  unlockedKeys.delete(fingerprint);
  publish();
  await deletePrivateKeyRecord(fingerprint);
}

// Tries the passphrase against every stored key and unlocks the ones that match — keys may
// have different passphrases, so unlocking is per key and the prompt stays one per session.
// Rejects with PGP_WRONG_PASSPHRASE only when nothing was already unlocked and nothing
// matched.
export async function unlockKeys(passphrase) {
  const openpgp = await lib();
  let matched = false;
  for (const record of await listPrivateKeyRecords()) {
    if (unlockedKeys.has(record.fingerprint)) { matched = true; continue; }
    try {
      const key = await openpgp.decryptKey({
        privateKey: await openpgp.readKey({ armoredKey: record.armored }),
        passphrase,
      });
      unlockedKeys.set(record.fingerprint, key);
      matched = true;
    } catch { /* a different passphrase protects this key */ }
  }
  if (!matched) {
    const err = new Error('Wrong passphrase');
    err.code = 'PGP_WRONG_PASSPHRASE';
    throw err;
  }
  publish();
}

// The public keys of all stored private keys, armored — encrypted mail goes to all of
// them, so every device stays able to read the Sent copy.
export async function ownPublicKeysArmored() {
  const records = await listPrivateKeyRecords();
  if (!records.length) {
    const err = new Error('No OpenPGP key imported');
    err.code = 'PGP_NO_KEYS';
    throw err;
  }
  return records.map(r => r.publicArmored || r.armored);
}

// Decrypts an inline PGP block to text, trying every unlocked key. The armor is
// repaired first: inline messages routinely arrive with the blank line between headers
// and data eaten by mail clients, which openpgp.js refuses but GnuPG tolerates.
export async function decryptArmoredText(armored) {
  const openpgp = await lib();
  const { data } = await openpgp.decrypt({
    message: await openpgp.readMessage({ armoredMessage: repairArmor(armored) }),
    decryptionKeys: requireUnlocked(),
  });
  return data;
}

// Decrypts the payload of a PGP/MIME message. RFC 3156 ships it as ASCII armor inside the
// octet-stream part, but a binary OpenPGP message is also accepted, as some senders use.
export async function decryptBytes(bytes) {
  const openpgp = await lib();
  const text = repairArmor(new TextDecoder().decode(bytes));
  const message = text.startsWith('-----BEGIN PGP MESSAGE-----')
    ? await openpgp.readMessage({ armoredMessage: text })
    : await openpgp.readMessage({ binaryMessage: bytes });
  const { data } = await openpgp.decrypt({
    message,
    decryptionKeys: requireUnlocked(),
    format: 'binary',
  });
  return data;
}

function requireUnlocked() {
  if (!unlockedKeys.size) {
    const err = new Error('PGP key locked');
    err.code = 'PGP_LOCKED';
    throw err;
  }
  return [...unlockedKeys.values()];
}

// Encrypts text to every recipient key given plus all of your own. Rejects with
// PGP_MISSING_KEYS (naming the addresses) when a recipient has no imported key.
export async function encryptToArmored(text, { recipientKeys, missing = [] }) {
  if (missing.length) {
    const err = new Error('Missing recipient public keys');
    err.code = 'PGP_MISSING_KEYS';
    err.missing = missing;
    throw err;
  }
  const openpgp = await lib();
  const ownArmored = await ownPublicKeysArmored();
  const keys = [...recipientKeys, ...ownArmored];
  const encryptionKeys = await Promise.all(keys.map(a => openpgp.readKey({ armoredKey: a })));
  return openpgp.encrypt({ message: await openpgp.createMessage({ text }), encryptionKeys, format: 'armored' });
}

// Metadata of an armored public key, for the contact key list.
export async function describePublicKey(armored) {
  const openpgp = await lib();
  const key = await openpgp.readKey({ armoredKey: repairArmor(armored) }).catch((err) => {
    throw new Error(`Not a readable OpenPGP key: ${err?.message || 'unknown error'}`);
  });
  return {
    fingerprint: key.getFingerprint().toUpperCase(),
    emails: key.users.map(u => u.userID?.email).filter(Boolean),
  };
}

// Transfer between devices: one JSON file with every stored key. Private keys travel in
// their stored form — passphrase-encrypted armor — so the file is safe to handle and
// nothing has to be retyped on the other device; unlocking there works as always.
const BUNDLE_FORMAT = 'mailflow-pgp-keys';
const BUNDLE_VERSION = 1;

export async function exportAllKeys() {
  const [privateKeys, contacts] = await Promise.all([listPrivateKeyRecords(), listContactKeys()]);
  return JSON.stringify({
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    privateKeys: privateKeys.map(({ fingerprint, emails, armored }) => ({ fingerprint, emails, armored })),
    contacts: contacts.map(({ email, fingerprint, armored }) => ({ email, fingerprint, armored })),
  }, null, 2);
}

export async function importAllKeys(text) {
  let bundle;
  try {
    bundle = JSON.parse(String(text));
  } catch {
    throw new Error('Not a MailFlow key export file');
  }
  if (bundle?.format !== BUNDLE_FORMAT || !Array.isArray(bundle.privateKeys)) {
    throw new Error('Not a MailFlow key export file');
  }
  const openpgp = await lib();
  let keys = 0;
  let contacts = 0;
  for (const entry of bundle.privateKeys) {
    const armored = repairArmor(String(entry?.armored || ''));
    const key = await openpgp.readKey({ armoredKey: armored })
      .catch(() => { throw new Error('The file contains an unreadable private key'); });
    if (!key.isPrivate()) throw new Error('The file contains a public key where a private key was expected');
    const fingerprint = key.getFingerprint().toUpperCase();
    await savePrivateKeyRecord({
      fingerprint,
      emails: key.users.map(u => u.userID?.email).filter(Boolean),
      armored,
      publicArmored: key.toPublic().armor(),
    }, fingerprint);
    keys++;
  }
  for (const entry of bundle.contacts || []) {
    if (!entry?.email || !entry.armored) continue;
    await saveContactKey(entry.email, entry.armored, entry.fingerprint || null);
    contacts++;
  }
  return { keys, contacts };
}
