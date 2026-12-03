// Render test for the native notification tap on a phone.
//
// Tapping a new-mail notification sends an `open-message` action through the native bridge. The
// bridge switches to the message's account and folder, which is what makes the message list
// reload (setSelectedAccount bumps messagesRefreshToken and empties `messages`), and that reload
// lands after the tap. The pane must still show the message it opened once the reload has
// replaced the list, or the reader sees the message for a split second and then
// "Select a message to read".

import { test, describe, before, after } from 'node:test';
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
    if (url.endsWith('/src/utils/pdfDocument.js')) {
      return { format: 'module', shortCircuit: true, source: [
        'export const openPdf = () => { throw new Error("pdf unsupported in tests"); };',
        'export const renderPage = () => ({ done: Promise.resolve(), cancel() {} });',
        'export const renderPagesForPrint = async () => [];',
      ].join('\n') };
    }
    if (url.endsWith('.json')) {
      return { format: 'module', shortCircuit: true, source: `export default ${readFileSync(new URL(url), 'utf8')}` };
    }
    const shimViteEnv = (code) => code.replaceAll('import.meta.env', 'globalThis.__VITE_ENV__');
    if (url.endsWith('.jsx')) {
      const code = readFileSync(new URL(url), 'utf8');
      const out = transform(code, { transforms: ['jsx'], jsxRuntime: 'automatic', filePath: url });
      return { format: 'module', shortCircuit: true, source: shimViteEnv(out.code) };
    }
    if (url.startsWith('file:') && url.endsWith('.js')) {
      const code = readFileSync(new URL(url), 'utf8');
      if (code.includes('import.meta.env')) {
        return { format: 'module', shortCircuit: true, source: shimViteEnv(code) };
      }
    }
    return nextLoad(url, context);
  },
});

const dom = new JSDOM('<div id="root"></div>', { url: 'https://mail.example.invalid', pretendToBeVisual: true });
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document,
  localStorage: dom.window.localStorage, CustomEvent: dom.window.CustomEvent,
  Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
  getComputedStyle: dom.window.getComputedStyle,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
});
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
dom.window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
globalThis.__VITE_ENV__ = { MODE: 'test', DEV: false, PROD: true };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });

// The bridge drains whatever the platform pushed while the web app was not listening.
const actionListeners = [];
const platform = {
  platform: 'android',
  actions: {
    onAction: (callback) => { actionListeners.push(callback); return () => {}; },
    getPending: async () => [],
    ack: async () => {},
  },
  notifications: { onPush: () => () => {} },
  badges: { setUnreadCount: async () => {} },
  updates: { onStatus: () => () => {}, check: async () => ({ status: 'current' }) },
};
dom.window.mailflowNative = platform;

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { useStore } = await import('../store/index.js');
const { api } = await import('../utils/api.js');
const ElectronNotificationBridge = (await import('./ElectronNotificationBridge.jsx')).default;
// The reading area MailApp mounts, which picks the pane the selection opens in.
const ReadingPane = (await import('./ReadingPane.jsx')).default;

const ACCOUNT = { id: 'acct', enabled: true, email_address: 'me@example.invalid', color: '#123456' };
const row = (id, overrides = {}) => ({
  id, account_id: 'acct', folder: 'INBOX', uid: 1, subject: `Subject ${id}`,
  from_email: 'sender@example.invalid', from_name: 'Sender',
  date: new Date('2024-05-01T10:00:00Z').toISOString(), is_read: true,
  to_addresses: [], cc_addresses: [], ...overrides,
});

// The message the notification names, as the push carried it.
const NOTIFIED = row('notified-1', { subject: 'The server is down', from_name: 'Ops', from_email: 'ops@example.invalid' });
// What the folder's first page holds once it reloads: the notification's message is not in it,
// because a rule filed it elsewhere, or it sits in another category of the inbox.
const PAGE_AFTER_RELOAD = [row('other-1'), row('other-2')];

let root;
let container;
const originalGetMessageBody = api.getMessageBody;

before(async () => {
  api.getMessageBody = async () => ({ text: 'body', trackersBlocked: 0 });

  container = document.getElementById('root');
  root = createRoot(container);
  await React.act(async () => {
    useStore.setState({
      accounts: [ACCOUNT], accountsReady: true,
      selectedAccountId: 'acct', selectedFolder: 'INBOX',
      messages: [row('other-1')], searchQuery: '', selectedMessageId: null,
      threadMessages: {}, selectedMessageSource: null,
    });
    root.render(React.createElement(React.Fragment, null,
      React.createElement(ElectronNotificationBridge),
      React.createElement(ReadingPane),
    ));
  });
  // Let the bridge install its listeners.
  await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
});

after(async () => {
  await React.act(async () => root.unmount());
  api.getMessageBody = originalGetMessageBody;
});

const tapNotification = async () => {
  assert.ok(actionListeners.length > 0, 'the bridge subscribed to native actions');
  await React.act(async () => {
    for (const listener of actionListeners) {
      listener({ id: 'action-1', action: 'open-message', messageId: NOTIFIED.id, accountId: 'acct', folder: 'INBOX', message: NOTIFIED });
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  });
};

const paneText = () => container.textContent || '';

describe('a notification tap on a phone', () => {
  test('keeps the opened message on screen when the list reloads under it', async () => {
    await tapNotification();

    assert.equal(useStore.getState().selectedMessageId, NOTIFIED.id, 'the tap opens the message');
    assert.ok(paneText().includes(NOTIFIED.subject), 'the pane shows the message the tap opened');

    // The account switch the tap made reloads the list: setSelectedAccount already emptied
    // `messages`, and the first page that lands replaces the array wholesale.
    await React.act(async () => { useStore.getState().setMessages(PAGE_AFTER_RELOAD); });

    assert.equal(useStore.getState().selectedMessageId, NOTIFIED.id, 'the reload leaves the open message alone');
    assert.ok(paneText().includes(NOTIFIED.subject), 'the pane still shows it after the reload');
    assert.ok(!paneText().includes('message.selectToRead'), 'and does not fall back to the empty-pane placeholder');
  });
});
