// PGP key storage: IndexedDB on the app origin. The private key is stored only as the
// passphrase-encrypted OpenPGP armor that utils/pgp.js produces on import — this module
// never sees an unencrypted key. Contact public keys are public, so storage is plain.
//
// The IndexedDB access sits behind a tiny backend interface (get/put/delete/scan over one
// store), set once here. Tests install an in-memory backend instead; `null` means the real
// IndexedDB, and an environment without it degrades to "nothing stored".

const DB_NAME = 'mailflow-pgp';
const DB_VERSION = 1;
const STORE = 'keys';

const PRIVATE_KEY_RECORD = 'private-key';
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

// Tests only: replaces IndexedDB with an in-memory store.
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
        req.onerror = () => reject(req.error);
        tx.onabort = () => reject(tx.error || new Error('indexedDB aborted'));
      });
    },
  };
}

// Storage read failures resolve to null/[], not throw: a database that cannot open must
// look like "no keys stored", never break rendering.
function store() { return backend || idbBackend(); }

export async function getPrivateKeyRecord() {
  try { return await store().get(PRIVATE_KEY_RECORD) || null; } catch { return null; }
}

export async function savePrivateKeyRecord(record) {
  return store().put(PRIVATE_KEY_RECORD, record);
}

export async function clearPrivateKeyRecord() {
  try { await store().delete(PRIVATE_KEY_RECORD); } catch { /* nothing stored, or no storage */ }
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
