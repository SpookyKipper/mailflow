import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePgpState } from '../hooks/usePgpState.js';
import {
  importPrivateKey, removeKey, unlockKeys, lock, listPrivateKeys, ownPublicKeysArmored, describePublicKey,
  exportAllKeys, importAllKeys,
} from '../utils/pgp.js';
import {
  saveContactKey, deleteContactKey, listContactKeys,
} from '../utils/pgpKeys.js';

function Row({ title, help, children }) {
  return (
    <div style={{ padding: '14px 0', borderTop: '1px solid var(--border-subtle)' }}>
      <div style={{ fontWeight: 600, fontSize: 14, marginBottom: 4 }}>{title}</div>
      {help ? <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginBottom: 10 }}>{help}</div> : null}
      {children}
    </div>
  );
}

// The Encryption tab (Settings → Security & Privacy → Encryption): the user's OpenPGP
// keys — any number of them, e.g. personal and work — stored passphrase-encrypted in this
// browser (utils/pgpKeys.js), and the public keys of recipients that encrypted mail can
// be sent to. One unlock prompt covers every key whose passphrase matches.
export default function PgpSettings() {
  const { t } = useTranslation();
  const pgp = usePgpState();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [keys, setKeys] = useState([]);
  const [armoredInput, setArmoredInput] = useState('');
  const [importPassphrase, setImportPassphrase] = useState('');
  const [unlockFormOpen, setUnlockFormOpen] = useState(false);
  const [unlockPassphrase, setUnlockPassphrase] = useState('');
  const [removeArmed, setRemoveArmed] = useState(null); // fingerprint of the armed key
  const [contacts, setContacts] = useState([]);
  const [contactEmail, setContactEmail] = useState('');
  const [contactArmored, setContactArmored] = useState('');
  const [notice, setNotice] = useState('');
  const transferFileRef = useRef(null);

  const refreshKeys = () => listPrivateKeys().then(setKeys);
  useEffect(() => { refreshKeys(); listContactKeys().then(setContacts); }, []);

  const run = async (fn) => {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (err) {
      setError(err.message || t('common.error', { message: '' }));
    } finally {
      setBusy(false);
    }
  };

  const handleImport = () => run(async () => {
    await importPrivateKey(armoredInput.trim(), importPassphrase);
    setArmoredInput('');
    setImportPassphrase('');
    await refreshKeys();
  });

  const handleUnlock = () => run(async () => {
    await unlockKeys(unlockPassphrase);
    setUnlockPassphrase('');
    setUnlockFormOpen(false);
  });

  const handleExportPublic = () => run(async () => {
    const armored = (await ownPublicKeysArmored()).join('\n');
    const blob = new Blob([armored], { type: 'application/pgp-keys' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'publickeys.asc';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  });

  // The stored private key, still passphrase-encrypted — the classic .asc export, for
  // backups and for importing into other software.
  const handleExportPrivateKey = (key) => {
    const blob = new Blob([key.armored], { type: 'application/pgp-keys' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(key.emails?.[0] || 'privatekey').replace(/[^\w.@-]/g, '_')}-${key.fingerprint.slice(0, 8)}-private-key.asc`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleRemoveKey = (fingerprint) => {
    if (removeArmed !== fingerprint) { setRemoveArmed(fingerprint); return; }
    setRemoveArmed(null);
    run(async () => {
      await removeKey(fingerprint);
      await refreshKeys();
    });
  };

  const handleAddContact = () => run(async () => {
    const email = contactEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new Error(t('admin.pgp.contactEmailInvalid'));
    const armored = contactArmored.trim();
    const meta = await describePublicKey(armored);
    await saveContactKey(email, armored, meta.fingerprint);
    setContactEmail('');
    setContactArmored('');
    setContacts(await listContactKeys());
  });

  const handleRemoveContact = (email) => run(async () => {
    await deleteContactKey(email);
    setContacts(await listContactKeys());
  });

  const handleExportAll = () => run(async () => {
    const text = await exportAllKeys();
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'mailflow-pgp-keys.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  });

  const handleImportFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setNotice('');
    await run(async () => {
      const { keys: importedKeys, contacts: importedContacts } = await importAllKeys(await file.text());
      await refreshKeys();
      setContacts(await listContactKeys());
      setNotice(t('admin.pgp.importDone', { keys: importedKeys, contacts: importedContacts }));
    });
  };

  const inputStyle = {
    padding: '8px 10px', borderRadius: 8, border: '1px solid var(--border)',
    background: 'var(--bg-primary)', color: 'var(--text-primary)',
    fontSize: 13, outline: 'none', width: '100%', boxSizing: 'border-box',
  };
  const buttonStyle = {
    padding: '7px 14px', borderRadius: 7, border: '1px solid var(--border)',
    background: 'var(--bg-tertiary)', color: 'var(--text-primary)', cursor: busy ? 'default' : 'pointer',
    fontSize: 13, opacity: busy ? 0.6 : 1,
  };

  return (
    <div style={{ maxWidth: 560 }}>
      <div style={{ fontSize: 13.5, color: 'var(--text-secondary)', marginBottom: 6 }}>
        {t('admin.pgp.intro')}
      </div>
      {error && (
        <div style={{ fontSize: 13, color: 'var(--red, #f87171)', padding: '8px 10px', borderRadius: 6, background: 'rgba(248,113,113,0.08)', marginBottom: 10 }}>
          {error}
        </div>
      )}

      <Row title={t('admin.pgp.yourKey')} help={t('admin.pgp.yourKeyHelp')}>
        {keys.map(k => {
          const unlocked = pgp.fingerprints.includes(k.fingerprint);
          return (
            <div key={k.fingerprint} style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '5px 0' }}>
              <span style={{ fontSize: 12.5, color: unlocked ? 'var(--green, #2fb344)' : 'var(--text-tertiary)' }}>
                ● {unlocked ? t('admin.pgp.unlocked') : t('admin.pgp.locked')}
              </span>
              <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                {t('admin.pgp.keyInfo', { emails: (k.emails || []).join(', '), fingerprint: k.fingerprint })}
              </span>
              {unlocked && (
                <button type="button" onClick={lock} disabled={busy} style={{ ...buttonStyle, padding: '3px 10px', fontSize: 12 }}>
                  {t('admin.pgp.lock')}
                </button>
              )}
              <button
                type="button"
                onClick={() => handleExportPrivateKey(k)}
                disabled={busy}
                title={t('admin.pgp.exportPrivateHint')}
                style={{ ...buttonStyle, padding: '3px 10px', fontSize: 12 }}
              >
                {t('admin.pgp.exportPrivate')}
              </button>
              <button
                type="button"
                onClick={() => handleRemoveKey(k.fingerprint)}
                disabled={busy}
                style={{ ...buttonStyle, padding: '3px 10px', fontSize: 12, marginLeft: 'auto', color: 'var(--red, #f87171)' }}
              >
                {removeArmed === k.fingerprint ? t('admin.pgp.removeConfirm') : t('admin.pgp.remove')}
              </button>
            </div>
          );
        })}
        {keys.length > 0 && (
          <div style={{ marginBottom: 10 }}>
            <button type="button" onClick={handleExportPublic} disabled={busy} style={buttonStyle}>
              {t('admin.pgp.exportPublic')}
            </button>
          </div>
        )}
        <form onSubmit={e => { e.preventDefault(); handleImport(); }} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <label style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-secondary)' }}>
            {t('admin.pgp.armoredLabel')}
          </label>
          <textarea
            value={armoredInput}
            onChange={e => setArmoredInput(e.target.value)}
            rows={4}
            placeholder="-----BEGIN PGP PRIVATE KEY BLOCK-----"
            style={{ ...inputStyle, fontFamily: 'monospace', fontSize: 12, resize: 'vertical' }}
          />
          <label style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-secondary)' }}>
            {t('admin.pgp.passphraseLabel')}
          </label>
          <input
            type="password"
            value={importPassphrase}
            onChange={e => setImportPassphrase(e.target.value)}
            autoComplete="new-password"
            style={inputStyle}
          />
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="submit" disabled={busy || !armoredInput.trim() || !importPassphrase} style={buttonStyle}>
              {t('admin.pgp.import')}
            </button>
            {keys.length > 0 && pgp.count < keys.length && (
              <button type="button" onClick={() => setUnlockFormOpen(open => !open)} disabled={busy} style={buttonStyle}>
                {t('admin.pgp.unlockTitle')}
              </button>
            )}
          </div>
          <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
            {t('admin.pgp.passphraseHint')}
          </span>
        </form>
        {unlockFormOpen && (
          <form onSubmit={e => { e.preventDefault(); handleUnlock(); }} style={{ display: 'flex', gap: 8, marginTop: 10 }}>
            <input
              type="password"
              value={unlockPassphrase}
              onChange={e => setUnlockPassphrase(e.target.value)}
              placeholder={t('admin.pgp.passphraseLabel')}
              aria-label={t('admin.pgp.passphraseLabel')}
              autoFocus
              style={inputStyle}
            />
            <button type="submit" disabled={busy || !unlockPassphrase} style={buttonStyle}>
              {t('admin.pgp.unlock')}
            </button>
          </form>
        )}
      </Row>

      <Row title={t('admin.pgp.transferTitle')} help={t('admin.pgp.transferHelp')}>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            type="button"
            onClick={handleExportAll}
            disabled={busy || (!keys.length && !contacts.length)}
            style={{ ...buttonStyle, opacity: (!keys.length && !contacts.length) ? 0.5 : busy ? 0.6 : 1 }}
          >
            {t('admin.pgp.exportAll')}
          </button>
          <button type="button" onClick={() => transferFileRef.current?.click()} disabled={busy} style={buttonStyle}>
            {t('admin.pgp.importAll')}
          </button>
          <input
            ref={transferFileRef}
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={handleImportFile}
          />
        </div>
        {notice && <div style={{ fontSize: 12.5, color: 'var(--green, #2fb344)', marginTop: 8 }}>{notice}</div>}
      </Row>
      <Row title={t('admin.pgp.contactsTitle')} help={t('admin.pgp.contactsHelp')}>
        {contacts.length === 0 && (
          <div style={{ fontSize: 12.5, color: 'var(--text-tertiary)' }}>{t('admin.pgp.noContacts')}</div>
        )}
        {contacts.map(c => (
          <div key={c.email} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 0' }}>
            <span style={{ fontSize: 13, color: 'var(--text-primary)' }}>{c.email}</span>
            {c.fingerprint && <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>{c.fingerprint}</span>}
            <button type="button" onClick={() => handleRemoveContact(c.email)} disabled={busy} style={{
              marginLeft: 'auto', background: 'none', border: 'none', cursor: 'pointer',
              color: 'var(--red, #f87171)', fontSize: 12,
            }}>
              {t('admin.pgp.removeContact')}
            </button>
          </div>
        ))}
        <form onSubmit={e => { e.preventDefault(); handleAddContact(); }} style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: contacts.length ? 10 : 0 }}>
          <input
            type="email"
            value={contactEmail}
            onChange={e => setContactEmail(e.target.value)}
            placeholder={t('admin.pgp.contactEmail')}
            aria-label={t('admin.pgp.contactEmail')}
            style={inputStyle}
          />
          <textarea
            value={contactArmored}
            onChange={e => setContactArmored(e.target.value)}
            rows={4}
            placeholder="-----BEGIN PGP PUBLIC KEY BLOCK-----"
            style={{ ...inputStyle, fontFamily: 'monospace', fontSize: 12, resize: 'vertical' }}
          />
          <div>
            <button type="submit" disabled={busy || !contactEmail.trim() || !contactArmored.trim()} style={buttonStyle}>
              {t('admin.pgp.addContact')}
            </button>
          </div>
        </form>
      </Row>
    </div>
  );
}
