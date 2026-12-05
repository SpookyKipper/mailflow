// Detection of encrypted mail: inline armor in the text body, and the PGP/MIME payload as
// it arrives through the attachment list. Pure functions, no crypto, no DOM.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { inlinePgpBlock, encryptedPgpAttachment, detectPgpBody } from './pgpDetection.js';

const ARMORED = [
  '-----BEGIN PGP MESSAGE-----',
  'hQEMA1',
  '=abcd',
  '-----END PGP MESSAGE-----',
].join('\n');

describe('inlinePgpBlock', () => {
  test('finds a block inside surrounding text', () => {
    const text = `Hello!\n\n${ARMORED}\n\nBye`;
    assert.equal(inlinePgpBlock(text), ARMORED);
  });

  test('returns null without armor, or with a truncated block', () => {
    assert.equal(inlinePgpBlock('just text'), null);
    assert.equal(inlinePgpBlock(null), null);
    assert.equal(inlinePgpBlock('-----BEGIN PGP MESSAGE-----\nno end'), null);
  });
});

describe('encryptedPgpAttachment', () => {
  test('picks the octet-stream .asc payload', () => {
    const att = { filename: 'encrypted.asc', type: 'application/octet-stream', part: '2' };
    assert.equal(encryptedPgpAttachment([att]), att);
  });

  test('skips signatures, keys and non-armor files', () => {
    const list = [
      { filename: 'signature.asc', type: 'application/pgp-signature' },
      { filename: 'keys.asc', type: 'application/pgp-keys' },
      { filename: 'photo.png', type: 'image/png' },
    ];
    assert.equal(encryptedPgpAttachment(list), null);
    assert.equal(encryptedPgpAttachment(null), null);
  });
});

describe('detectPgpBody', () => {
  test('inline: armor in the text body wins', () => {
    assert.deepEqual(detectPgpBody({ text: ARMORED }), { kind: 'inline', armored: ARMORED });
  });

  test('mime: the encrypted part as attachment', () => {
    const attachment = { filename: 'encrypted.asc', type: 'application/octet-stream', part: '3' };
    assert.deepEqual(detectPgpBody({ attachments: [attachment] }), { kind: 'mime', attachment });
  });

  test('none for plain bodies and missing bodies', () => {
    assert.deepEqual(detectPgpBody({ text: 'hello', html: '<p>hello</p>' }).kind, 'none');
    assert.deepEqual(detectPgpBody(null).kind, 'none');
  });
});
