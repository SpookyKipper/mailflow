// The per-account Backfill button in Settings › Email accounts, and when it is there at all.
//
// It exists for DISABLE_AUTO_BACKFILL: with automatic backfill off, this button is the only way
// to ask for older mail to be filled in, so it has to appear per account, and it has to be absent
// on an install that backfills on its own (where it would only duplicate the re-index button).
//
// Same loader hooks as AdminPanel.render.test.js: node --test cannot parse JSX, and
// react-i18next is stubbed so t() returns its key.

import { test, describe, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('react-i18next/dist/es/index.js') || url.endsWith('/react-i18next')) {
      return { format: 'module', shortCircuit: true, source: [
        'export const useTranslation = () => ({ t: (k) => k, i18n: { language: "en", changeLanguage: () => {} } });',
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
    if (url.endsWith('.jsx')) {
      const out = transform(readFileSync(new URL(url), 'utf8'), { transforms: ['jsx'], jsxRuntime: 'automatic', filePath: url });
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
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
globalThis.__VITE_ENV__ = { MODE: 'test', DEV: false, PROD: true };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { useStore } = await import('../store/index.js');
const { api } = await import('../utils/api.js');
const AdminPanel = (await import('./AdminPanel.jsx')).default;

const ACCOUNT = (id, name) => ({
  id, name, email_address: `${id}@example.invalid`, color: '#6366f1',
  imap_host: 'imap.example.invalid', imap_port: 993, auth_user: `${id}@example.invalid`,
  smtp_host: 'smtp.example.invalid', smtp_port: 587, smtp_tls: 'STARTTLS',
});

describe('account list: the Backfill button', () => {
  let root;
  let policy;
  const asked = [];

  before(() => {
    api.admin.getSettings = async () => ({ settings: {} });
    api.getUnreadCounts = async () => ({});
    api.getBackfillPolicy = async () => policy;
    api.reindexAccount = async (id) => { asked.push(id); return { ok: true }; };
    api.getAccounts = async () => [ACCOUNT('work', 'Work'), ACCOUNT('home', 'Home')];
  });
  afterEach(() => React.act(async () => root.unmount()));

  const click = (el) => React.act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  // The tooltip names the window when BACKFILL_DAYS is set, so match either label.
  const backfillButtons = () => [...document.querySelectorAll(
    'button[title="admin.accounts.backfillNow"], button[title="admin.accounts.backfillWindow"]'
  )];

  async function openAccounts() {
    asked.length = 0;
    useStore.setState({ user: { id: 'u1' }, accounts: [ACCOUNT('work', 'Work'), ACCOUNT('home', 'Home')], adminTab: 'accounts' });
    root = createRoot(document.getElementById('root'));
    await React.act(async () => { root.render(React.createElement(AdminPanel)); });
  }

  test('is absent while MailFlow backfills on its own', async () => {
    policy = { automatic: true, days: null };
    await openAccounts();
    assert.equal(backfillButtons().length, 0, 'no Backfill button on an install that fills mail in itself');
  });

  test('is one button per account when automatic backfill is off', async () => {
    policy = { automatic: false, days: 30 };
    await openAccounts();
    assert.equal(backfillButtons().length, 2, 'each account has its own Backfill button');
    assert.equal(backfillButtons()[0].getAttribute('title'), 'admin.accounts.backfillWindow');
  });

  test('names no window when BACKFILL_DAYS is unset, so the whole mailbox is what it fetches', async () => {
    policy = { automatic: false, days: null };
    await openAccounts();
    assert.equal(backfillButtons().length, 2);
    assert.equal(backfillButtons()[0].getAttribute('title'), 'admin.accounts.backfillNow');
  });

  test('asks for the account whose button was pressed, and only that one', async () => {
    policy = { automatic: false, days: 30 };
    await openAccounts();
    await click(backfillButtons()[1]);
    assert.deepEqual(asked, ['home'], 'one account backfilled, not all of them');
  });
});
