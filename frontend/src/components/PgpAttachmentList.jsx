import { useTranslation } from 'react-i18next';
import { fileIcon, formatBytes } from '../utils/attachmentUi.jsx';

// The files that came out of a decrypted PGP/MIME message. Unlike the regular attachment
// strip these are in-memory blobs with no server part to fetch, so each row downloads from
// its own object URL.
export default function PgpAttachmentList({ attachments }) {
  const { t } = useTranslation();
  const list = attachments || [];
  if (!list.length) return null;

  const download = (att) => {
    const url = URL.createObjectURL(att.blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = att.filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div style={{ marginTop: 12 }}>
      <div style={{ fontSize: 12, color: 'var(--text-tertiary)', fontWeight: 500, marginBottom: 8 }}>
        {t('message.pgp.attachmentsTitle')}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {list.map((att, i) => (
          <button
            key={i}
            type="button"
            title={t('message.pgp.download')}
            aria-label={`${t('message.pgp.download')} ${att.filename}`}
            onClick={() => download(att)}
            style={{
              display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer',
              background: 'var(--bg-secondary)', border: '1px solid var(--border)',
              borderRadius: 8, padding: '7px 12px', color: 'var(--text-primary)',
            }}
          >
            <span style={{ color: 'var(--text-tertiary)', display: 'flex' }}>{fileIcon(att.type)}</span>
            <span style={{ fontSize: 12.5 }}>{att.filename}</span>
            {att.size > 0 && (
              <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>{formatBytes(att.size)}</span>
            )}
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" y1="15" x2="12" y2="3" />
            </svg>
          </button>
        ))}
      </div>
    </div>
  );
}
