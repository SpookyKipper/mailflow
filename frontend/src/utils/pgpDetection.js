// Detection of PGP-encrypted mail in what the body API serves. Pure functions, no crypto:
// they decide whether a message needs decryption, and what to feed the decryptor.

const ARMOR_BEGIN = '-----BEGIN PGP MESSAGE-----';
const ARMOR_END = '-----END PGP MESSAGE-----';

// An inline PGP block inside the text body. Only the first block is returned: a message
// with more than one is malformed in a way this client does not try to fix.
export function inlinePgpBlock(text) {
  if (!text) return null;
  const start = text.indexOf(ARMOR_BEGIN);
  if (start === -1) return null;
  const end = text.indexOf(ARMOR_END, start + ARMOR_BEGIN.length);
  if (end === -1) return null;
  return text.slice(start, end + ARMOR_END.length);
}

// The encrypted payload of a PGP/MIME message (RFC 3156) reaches the client as an ordinary
// attachment, fetched by part through the existing attachment endpoint. It is an .asc file of
// type application/octet-stream. The other .asc parts a PGP mail can carry are signatures
// (application/pgp-signature) and key material (application/pgp-keys), both of a distinct
// type, and the version marker of the container carries no filename at all — so the type is
// what separates the decryptable payload from everything else.
export function encryptedPgpAttachment(attachments) {
  if (!Array.isArray(attachments)) return null;
  return attachments.find(a =>
    typeof a?.filename === 'string'
    && a.filename.toLowerCase().endsWith('.asc')
    && String(a.type || '').toLowerCase() === 'application/octet-stream') || null;
}

// What decrypting this message needs. `none` when it is not recognized as encrypted.
export function detectPgpBody(body) {
  if (!body) return { kind: 'none' };
  const armored = inlinePgpBlock(body.text);
  if (armored) return { kind: 'inline', armored };
  const attachment = encryptedPgpAttachment(body.attachments);
  if (attachment) return { kind: 'mime', attachment };
  return { kind: 'none' };
}
