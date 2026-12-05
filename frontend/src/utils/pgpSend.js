// Sending encrypted mail. Today: inline PGP — the whole message as one armored text/plain
// body, which Thunderbird, K-9 and Proton read without any MIME support on our side.
//
// PGP/MIME sending later adds a second mode beside this one: it would emit the RFC 3156
// structure (multipart/encrypted with the pgp-encrypted version part) instead, and the
// send call site only needs to pick the mode and set the payload fields it returns. The
// pieces it must never change — byte-exactness for signing, the version part, the
// protocol parameter — belong there, not in the composer.

import { getContactKey } from './pgpKeys.js';
import { encryptToArmored } from './pgp.js';

// The plain text an encrypted message is built from, mirroring how the backend assembles a
// plain body (services/outgoingMail.js): text, then the signature after the standard
// separator, then the quoted original. The HTML composer's content is reduced to text —
// inline PGP is a text/plain mechanism — so the recipient reads the same wording.
export function buildPlainMessage({ body, bodyIsHtml, editedSignature, quotedBody }) {
  let text = String(body ?? '');
  if (bodyIsHtml && typeof document !== 'undefined') {
    const doc = new DOMParser().parseFromString(text, 'text/html');
    text = doc.body ? (doc.body.innerText || doc.body.textContent || '') : text;
  }
  let out = text.replace(/\n{3,}/g, '\n\n').trim();
  if (editedSignature) out += `\n\n-- \n${editedSignature}`;
  if (quotedBody) out += quotedBody;
  return out;
}

// Turns a send payload into its encrypted inline form. Resolves to the fields the caller
// spreads over the payload; rejects with a PGP_MISSING_KEYS error when a recipient has no
// imported key, and with PGP_NO_OWN_KEY when the user's key is not unlocked.
export async function encryptInlineSendPayload(payload, { recipientEmails }) {
  const plain = buildPlainMessage({
    body: payload.body,
    bodyIsHtml: payload.bodyIsHtml,
    editedSignature: payload.editedSignature,
    quotedBody: payload.quotedBody,
  });
  if (!plain.trim()) {
    const err = new Error('Nothing to encrypt');
    err.code = 'PGP_EMPTY';
    throw err;
  }
  const keys = await Promise.all(recipientEmails.map(async (email) => ({
    email,
    armored: (await getContactKey(email))?.armored || null,
  })));
  const missing = keys.filter(k => !k.armored).map(k => k.email);
  const armored = await encryptToArmored(plain, {
    recipientKeys: keys.filter(k => k.armored).map(k => k.armored),
    missing,
  });
  return {
    body: armored,
    bodyIsHtml: false,
    // The server must not append signature or quote around the armor: both are already
    // inside the encrypted text.
    editedSignature: '',
    quotedBody: undefined,
    quotedBodyHtml: undefined,
  };
}
