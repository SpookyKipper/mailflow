// The animated close's decision: when it waits for the exit animation and when it closes
// at once. How the exit feels on a real phone is checked in a browser.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<div id="root"></div>', { url: 'https://mail.example.invalid' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });

const React = (await import('react')).default;
const { createRoot } = await import('react-dom/client');
const { useExitClose } = await import('./useExitClose.js');

// jsdom implements no CSS animations, so getComputedStyle().animationDuration is '' —
// the tests where an exit should play stub it instead.
let reportedDuration = '';
dom.window.getComputedStyle = () => ({ animationDuration: reportedDuration });

async function mount({ enabled = true, animationName = 'pane-exit' }) {
  let hook;
  let closed = 0;
  const elRef = React.createRef();
  function Probe() {
    hook = useExitClose({ onClose: () => { closed += 1; }, animationName, elementRef: elRef, enabled });
    return React.createElement('div', { ref: elRef, onAnimationEnd: hook?.handleAnimationEnd, 'data-pane': '' });
  }
  const root = createRoot(document.getElementById('root'));
  await React.act(async () => { root.render(React.createElement(Probe)); });
  const endAnimation = (name = animationName) => React.act(async () => {
    hook.handleAnimationEnd({ animationName: name });
  });
  return {
    closed: () => closed,
    closing: () => hook.closing,
    requestClose: () => React.act(async () => { hook.requestClose(); }),
    endAnimation,
    unmount: () => React.act(async () => root.unmount()),
  };
}

describe('useExitClose', () => {
  test('no animation support (tests): closes at once', async () => {
    reportedDuration = '';
    const h = await mount({});
    await h.requestClose();
    assert.equal(h.closing(), false);
    assert.equal(h.closed(), 1);
    await h.unmount();
  });

  test('disabled: closes at once even where animations run', async () => {
    reportedDuration = '0.22s';
    const h = await mount({ enabled: false });
    await h.requestClose();
    assert.equal(h.closing(), false);
    assert.equal(h.closed(), 1);
    await h.unmount();
  });

  test('a running animation: closing waits for its animationend', async () => {
    reportedDuration = '0.22s';
    const h = await mount({});
    await h.requestClose();
    assert.equal(h.closing(), true);
    assert.equal(h.closed(), 0, 'not closed while the exit plays');
    await h.endAnimation('something-else');
    assert.equal(h.closed(), 0, 'a child animation ending is not the exit');
    await h.endAnimation();
    assert.equal(h.closing(), false);
    assert.equal(h.closed(), 1);
    await h.unmount();
  });

  test('a standing animation of 0s (the conversation pane): still waits for the exit', async () => {
    reportedDuration = '0s';
    const h = await mount({});
    await h.requestClose();
    assert.equal(h.closing(), true, '0s is a real browser answering for an unanimated element');
    assert.equal(h.closed(), 0);
    await h.endAnimation();
    assert.equal(h.closed(), 1);
    await h.unmount();
  });

  test('an animation that never ends: the fallback timer closes', async (t) => {
    reportedDuration = '0.22s';
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const h = await mount({});
      await h.requestClose();
      assert.equal(h.closed(), 0);
      t.mock.timers.tick(300);
      assert.equal(h.closed(), 1);
      await h.unmount();
    } finally {
      t.mock.timers.reset();
    }
  });
});
