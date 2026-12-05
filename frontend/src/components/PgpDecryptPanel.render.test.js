// Render test for the encrypted-message decrypt panel: no key imported points to settings,
// a stored-but-locked key asks for the passphrase, and unlocking with the right one
// decrypts an inline PGP body on its own.

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('react-i18next/dist/es/index.js') || url.endsWith('/react-i18next')) {
      return { format: 'module', shortCircuit: true, source: [
        'export const useTranslation = () => ({ t: (k, o) => (o ? k + " " + JSON.stringify(o) : k), i18n: { language: "en", changeLanguage: () => {} } });',
        'export const initReactI18next = { type: "3rdParty", init: () => {} };',
        'export const Trans = ({ children }) => children ?? null;',
        'export const I18nextProvider = ({ children }) => children ?? null;',
        'export default { useTranslation, initReactI18next };',
      ].join('\n') };
    }
    if (url.endsWith('.json')) {
      return { format: 'module', shortCircuit: true, source: `export default ${readFileSync(new URL(url), 'utf8')}` };
    }
    const shimViteEnv = (code) => code.replaceAll('import.meta.env', 'globalThis.__VITE_ENV__');
    const path = url.split('?')[0];
    if (path.endsWith('.jsx')) {
      const out = transform(readFileSync(new URL(path), 'utf8'), { transforms: ['jsx'], jsxRuntime: 'automatic', filePath: path });
      return { format: 'module', shortCircuit: true, source: shimViteEnv(out.code) };
    }
    if (url.startsWith('file:') && url.endsWith('.js')) {
      const code = readFileSync(new URL(url), 'utf8');
      if (code.includes('import.meta.env')) return { format: 'module', shortCircuit: true, source: shimViteEnv(code) };
    }
    return nextLoad(url, context);
  },
});

const dom = new JSDOM('<div id="root"></div>', { url: 'https://mail.example.invalid', pretendToBeVisual: true });
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage,
  CustomEvent: dom.window.CustomEvent, Node: dom.window.Node, Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement, getComputedStyle: dom.window.getComputedStyle,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
globalThis.requestAnimationFrame ??= cb => setTimeout(() => cb(Date.now()), 0);
globalThis.cancelAnimationFrame ??= id => clearTimeout(id);
globalThis.__VITE_ENV__ = { MODE: 'test', DEV: false, PROD: true };

const { default: React } = await import('react');
const { createRoot } = await import('react-dom/client');
const { act } = await import('react');
const { useStore } = await import('../store/index.js');
const { setPgpKeysBackendForTest } = await import('../utils/pgpKeys.js');
const { importPrivateKey } = await import('../utils/pgp.js');
const openpgp = await import('openpgp');

const host = document.getElementById('root');
let root;
const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
const until = async (check, what) => {
  for (let i = 0; i < 60; i++) { if (check()) return; await flush(); }
  assert.fail(`timed out waiting for ${what}; page shows: ${host.textContent}`);
};
const input = () => host.querySelector('input[type="password"]');
const buttonByText = text => [...host.querySelectorAll('button')].find(b => b.textContent === text);
const type = async (el, value) => {
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(el, value);
  await act(async () => { el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); });
};

let PgpDecryptPanel;
async function mountPanel({ detection, onDecrypted }) {
  const mod = await import('./PgpDecryptPanel.jsx');
  PgpDecryptPanel = mod.default;
  if (!root) root = createRoot(host);
  await act(async () => {
    root.render(React.createElement(PgpDecryptPanel, {
      messageId: 'm1', detection, onDecrypted,
    }));
  });
  await flush();
}

const PASSPHRASE = 'test passphrase';
const unmount = () => act(async () => { root?.unmount(); root = null; });
let keyArmored;
let armoredForSelf;

beforeEach(async () => {
  // A fresh module copy per test would be ideal (the unlocked key is module state); the
  // suite order below keeps the cases independent instead: the no-key case runs on a
  // clean backend, the unlock cases import what they need.
  setPgpKeysBackendForTest((() => {
    const map = new Map();
    return {
      get: async id => map.get(id),
      put: async (id, value) => { map.set(id, value); },
      delete: async id => { map.delete(id); },
      scan: async prefix => [...map.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v),
    };
  })());
  await unmount();
  host.innerHTML = '';
  useStore.setState({ showAdmin: false, adminTab: 'accounts' });
  if (!keyArmored) {
    keyArmored = (await openpgp.generateKey({
      type: 'ecc', curve: 'curve25519', userIDs: [{ email: 'me@example.com', name: 'Me' }], format: 'armored',
    })).privateKey;
    const pub = (await openpgp.readKey({ armoredKey: keyArmored })).toPublic();
    armoredForSelf = await openpgp.encrypt({
      message: await openpgp.createMessage({ text: 'secret words' }),
      encryptionKeys: pub,
      format: 'armored',
    });
  }
});

describe('PgpDecryptPanel', () => {
  test('with no key stored, it points at the settings', async () => {
    const decrypted = [];
    await mountPanel({ detection: { kind: 'inline', armored: armoredForSelf }, onDecrypted: b => decrypted.push(b) });
    await until(() => host.textContent.includes('message.pgp.noKey'), 'the no-key message');
    await act(async () => { buttonByText('message.pgp.openSettings').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    const state = useStore.getState();
    assert.equal(state.showAdmin, true);
    assert.equal(state.adminTab, 'security');
    assert.deepEqual(decrypted, []);
  });

  test('a locked key asks for the passphrase; the wrong one errors, the right one decrypts', async () => {
    await importPrivateKey(keyArmored, PASSPHRASE);
    const decrypted = [];
    await mountPanel({ detection: { kind: 'inline', armored: armoredForSelf }, onDecrypted: b => decrypted.push(b) });
    await until(() => input(), 'the passphrase field');

    await type(input(), 'not the passphrase');
    await act(async () => { input().form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
    await until(() => host.textContent.includes('message.pgp.wrongPassphrase'), 'the wrong-passphrase error');
    assert.deepEqual(decrypted, []);

    await type(input(), PASSPHRASE);
    await act(async () => { input().form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
    await until(() => decrypted.length === 1, 'the decryption');
    assert.deepEqual(decrypted[0], { html: null, text: 'secret words', attachments: [] });
  });
});
