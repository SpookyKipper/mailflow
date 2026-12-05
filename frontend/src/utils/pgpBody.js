// Decrypting a fetched message body for display: from the detection made by
// utils/pgpDetection.js to the content the reading pane renders. The decrypted result has
// the same shape the body API returns ({ html, text, attachments }) so the views can swap
// it in for the original body without caring where it came from.

import DOMPurify from 'dompurify';
import { decryptArmoredText, decryptBytes } from './pgp.js';

async function fetchEncryptedPart(messageId, part) {
  const res = await fetch(`/api/mail/messages/${messageId}/attachments/${encodeURIComponent(part)}`, {
    credentials: 'include',
    headers: { 'X-Requested-With': 'MailFlow' },
  });
  if (!res.ok) throw new Error('Could not fetch the encrypted part');
  return new Uint8Array(await res.arrayBuffer());
}

// The decrypted MIME of a PGP/MIME message is a complete email: parse it, sanitize its
// HTML like any other email HTML, and hand its files over as blobs.
async function parseDecryptedMime(bytes) {
  const { default: PostalMime } = await import('postal-mime');
  const parsed = await PostalMime.parse(bytes);
  return {
    html: parsed.html ? DOMPurify.sanitize(parsed.html) : null,
    text: parsed.text || null,
    attachments: (parsed.attachments || []).map(a => ({
      filename: a.filename || 'attachment',
      type: a.mimeType || 'application/octet-stream',
      size: a.content?.length ?? 0,
      blob: new Blob([a.content], { type: a.mimeType || 'application/octet-stream' }),
    })),
  };
}

// Decrypts what `detection` (detectPgpBody) found for this message. Resolves to a body
// shape ({ html, text, attachments }) for the views.
export async function decryptDetectedBody(messageId, detection) {
  if (detection.kind === 'inline') {
    return { html: null, text: await decryptArmoredText(detection.armored), attachments: [] };
  }
  const bytes = await fetchEncryptedPart(messageId, detection.attachment.part);
  return parseDecryptedMime(await decryptBytes(bytes));
}
