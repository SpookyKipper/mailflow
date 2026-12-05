import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from '../store/index.js';
import { usePgpState } from '../hooks/usePgpState.js';
import { listPrivateKeys, unlockKeys } from '../utils/pgp.js';
import { decryptDetectedBody } from '../utils/pgpBody.js';

// The decrypt UI shown in place of an encrypted message's body (MessagePane and the
// conversation card). With the key stored but locked it asks for the passphrase; once the
// key is unlocked it decrypts on its own, and onDecrypted receives a body-shaped object
// ({ html, text, attachments }) that the caller renders through its normal body path.
export default function PgpDecryptPanel({ messageId, detection, onDecrypted }) {
  const { t } = useTranslation();
  const setShowAdmin = useStore(s => s.setShowAdmin);
  const setAdminTab = useStore(s => s.setAdminTab);
  const pgp = usePgpState();
  const [hasStoredKey, setHasStoredKey] = useState(null); // null = not checked yet
  const [passphrase, setPassphrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let mounted = true;
    listPrivateKeys().then(keys => { if (mounted) setHasStoredKey(keys.length > 0); });
    return () => { mounted = false; };
  }, [pgp]);

  const decryptNow = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      onDecrypted(await decryptDetectedBody(messageId, detection));
    } catch (err) {
      setError(err?.code === 'PGP_LOCKED' ? t('message.pgp.lockedFirst') : (err.message || t('message.pgp.failed')));
    } finally {
      setBusy(false);
    }
  }, [messageId, detection, onDecrypted, t]);

  // Decrypt on its own as soon as the key is unlocked, wherever that happened from.
  useEffect(() => {
    if (pgp.unlocked) decryptNow();
  }, [pgp.unlocked, decryptNow]);

  const unlockAndDecrypt = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      // Publishing the unlock runs the auto-decrypt effect above; keys whose passphrase
      // differs stay locked and are simply not tried for decryption.
      await unlockKeys(passphrase);
    } catch (err) {
      setError(err?.code === 'PGP_WRONG_PASSPHRASE' ? t('message.pgp.wrongPassphrase') : (err.message || t('message.pgp.failed')));
      setBusy(false);
    }
  };

  const openSettings = () => {
    setShowAdmin(true);
    setAdminTab('security');
  };

  return (
    <div data-pgp-panel style={{
      display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 10,
      padding: '16px 18px', margin: '4px 0 12px',
      background: 'var(--bg-secondary)', border: '1px solid var(--border)',
      borderLeft: '3px solid var(--accent)', borderRadius: 8, maxWidth: 480,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" aria-hidden="true">
          <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
          <path d="M7 11V7a5 5 0 0110 0v4" />
        </svg>
        <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>
          {t('message.pgp.title')}
        </span>
      </div>

      {hasStoredKey === false && (
        <>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{t('message.pgp.noKey')}</div>
          <button type="button" onClick={openSettings} style={{
            background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 6,
            padding: '6px 14px', cursor: 'pointer', color: 'var(--text-secondary)', fontSize: 13,
          }}>
            {t('message.pgp.openSettings')}
          </button>
        </>
      )}

      {hasStoredKey && !pgp.unlocked && (
        <form onSubmit={unlockAndDecrypt} style={{ display: 'flex', gap: 8, width: '100%' }}>
          <input
            type="password"
            value={passphrase}
            onChange={e => setPassphrase(e.target.value)}
            placeholder={t('message.pgp.passphrase')}
            aria-label={t('message.pgp.passphrase')}
            autoFocus
            style={{
              flex: 1, padding: '7px 10px', borderRadius: 6, border: '1px solid var(--border)',
              background: 'var(--bg-primary)', color: 'var(--text-primary)', fontSize: 13, outline: 'none',
            }}
          />
          <button type="submit" disabled={busy || !passphrase} style={{
            background: 'var(--accent)', border: 'none', borderRadius: 6, padding: '7px 14px',
            color: 'var(--accent-text)', cursor: busy || !passphrase ? 'default' : 'pointer',
            fontSize: 13, fontWeight: 500, opacity: busy || !passphrase ? 0.6 : 1,
          }}>
            {t('message.pgp.decrypt')}
          </button>
        </form>
      )}

      {busy && <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{t('message.pgp.decrypting')}</div>}
      {error && <div style={{ fontSize: 12, color: 'var(--red, #e03131)' }}>{error}</div>}
    </div>
  );
}
