// PGP key storage: IndexedDB on the app origin. Private keys are stored only as
// passphrase-encrypted OpenPGP armor produced by utils/pgp.js on import — this module
// never sees an unencrypted key. Contact public keys are public, so they are stored plain.
//
// The IndexedDB access sits behind a tiny backend interface (get/put/delete/scan over one
// store), set once here. Tests install an in-memory backend instead; `null` means the real
// IndexedDB, and an environment without it degrades to "nothing stored".

const DB_NAME = 'mailflow-pgp';
const DB_VERSION = 1;
const STORE = 'keys';

const PRIVATE_KEY_PREFIX = 'private-key:';
const CONTACT_PREFIX = 'contact:';
const contactRecordId = email => CONTACT_PREFIX + String(email).toLowerCase();

let dbPromise = null;

function openDb() {
  if (typeof indexedDB === 'undefined') return Promise.reject(new Error('no indexedDB'));
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => { req.result.createObjectStore(STORE); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { dbPromise = null; reject(req.error || new Error('indexedDB open failed')); };
    });
  }
  return dbPromise;
}

let backend = null;

// Tests only: replaces the real IndexedDB with an in-memory store.
export function setPgpKeysBackendForTest(replacement) {
  backend = replacement;
  dbPromise = null;
}

function idbBackend() {
  return {
    async get(id) {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly');
        const req = tx.objectStore(STORE).get(id);
        tx.oncomplete = () => resolve(req.result);
        tx.onerror = () => reject(tx.error || new Error('indexedDB failed'));
        tx.onabort = () => reject(tx.error || new Error('indexedDB aborted'));
      });
    },
    async put(id, value) {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put(value, id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('indexedDB failed'));
        tx.onabort = () => reject(tx.error || new Error('indexedDB aborted'));
      });
    },
    async delete(id) {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('indexedDB failed'));
        tx.onabort = () => reject(tx.error || new Error('indexedDB aborted'));
      });
    },
    async scan(prefix) {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly');
        const req = tx.objectStore(STORE).openCursor();
        const out = [];
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          if (String(cursor.key).startsWith(prefix)) out.push(cursor.value);
          cursor.continue();
        };
        tx.oncomplete = () => resolve(out);
        tx.onerror = () => reject(tx.error || new Error('indexedDB failed'));
        tx.onabort = () => reject(tx.error || new Error('indexedDB aborted'));
      });
    },
  };
}

function store() { return backend || idbBackend(); }

// Private keys: one record per key, id'd by fingerprint — multiple keys are supported
// (personal and work, before and after a rotation). Read failures resolve to empty so a
// database that cannot open looks like "no keys stored", never breaks rendering.
//
// The single-key era stored its one record under the bare id 'private-key', which the
// fingerprint-prefixed scan never sees — so a key imported before the multi-key change
// vanished from the list. Migrate it on first read, then read it like any other.
const LEGACY_SINGLE_KEY_ID = 'private-key';

export async function listPrivateKeyRecords() {
  try {
    const records = await store().scan(PRIVATE_KEY_PREFIX) || [];
    const legacy = await store().get(LEGACY_SINGLE_KEY_ID);
    if (legacy?.fingerprint && legacy.armored) {
      if (!records.some(r => r.fingerprint === legacy.fingerprint)) {
        await store().put(PRIVATE_KEY_PREFIX + legacy.fingerprint, legacy);
        records.push(legacy);
      }
      await store().delete(LEGACY_SINGLE_KEY_ID);
    }
    return records;
  } catch { return []; }
}

export async function savePrivateKeyRecord(record, fingerprint) {
  return store().put(PRIVATE_KEY_PREFIX + fingerprint, record);
}

export async function deletePrivateKeyRecord(fingerprint) {
  try { await store().delete(PRIVATE_KEY_PREFIX + fingerprint); } catch { /* as above */ }
}

export async function getContactKey(email) {
  try { return await store().get(contactRecordId(email)) || null; } catch { return null; }
}

export async function saveContactKey(email, armored, fingerprint = null) {
  return store().put(contactRecordId(email), { email: String(email).toLowerCase(), armored, fingerprint });
}

export async function deleteContactKey(email) {
  try { await store().delete(contactRecordId(email)); } catch { /* as above */ }
}

export async function listContactKeys() {
  try { return await store().scan(CONTACT_PREFIX) || []; } catch { return []; }
}
