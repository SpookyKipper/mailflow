import { useTranslation } from 'react-i18next';

// Gmail's own "Important" marker (messages.is_important), shown beside the spam verdict and the
// reader's own tags. Gmail sets it from the reader's history and exposes it as the \Important
// label; no other provider has it, so their messages render nothing here.
export default function ImportantTag({ message, small = false }) {
  const { t } = useTranslation();
  if (!message?.is_important) return null;
  return (
    <span
      style={{
        display: 'inline-flex', alignItems: 'center', flexShrink: 0,
        fontSize: small ? 10 : 11, fontWeight: 600, lineHeight: 1,
        padding: small ? '2px 6px' : '3px 8px', borderRadius: 999,
        color: 'var(--amber, #d97706)', background: 'rgba(251, 191, 36, 0.16)',
        border: '1px solid rgba(251, 191, 36, 0.45)',
      }}
    >
      {t('message.important')}
    </span>
  );
}
