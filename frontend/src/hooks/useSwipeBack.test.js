// The back swipe's rules (#229). How it feels on a real email is checked in a browser.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { swipeAxis, startsBackSwipe, DECIDE, EDGE, useSwipeBack } from './useSwipeBack.js';

describe('swipeAxis', () => {
  test('undecided until the finger has moved', () => {
    assert.equal(swipeAxis(DECIDE - 1, 3), null);
  });
  test('across only when clearly more across than down', () => {
    assert.equal(swipeAxis(30, 5), 'h');
    assert.equal(swipeAxis(30, 20), 'v', 'a diagonal is a scroll');
    assert.equal(swipeAxis(3, 40), 'v');
  });
});

describe('startsBackSwipe', () => {
  const { document } = new JSDOM(`<div id="pane"><div id="bar"><button id="back">Back</button></div>
    <div data-swipe-pager><p id="body">text</p><input id="field"></div><div data-swipe-edge id="edge"></div></div>`).window;
  const $ = (id) => document.getElementById(id);
  test('from the edge strip, wherever it is', () => {
    assert.equal(startsBackSwipe($('edge'), 4), true);
  });
  test('from the first EDGE px outside the pager (the top bar)', () => {
    assert.equal(startsBackSwipe($('bar'), EDGE), true);
    assert.equal(startsBackSwipe($('bar'), EDGE + 1), false);
  });
  test('never from inside the pager, where swiping turns pages', () => {
    assert.equal(startsBackSwipe($('body'), 2), false);
  });
  test('never from a field', () => {
    assert.equal(startsBackSwipe($('field'), 2), false);
  });
});

const dom = new JSDOM('<div id="root"></div>', { url: 'https://mail.example.invalid' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });

const React = (await import('react')).default;
const { createRoot } = await import('react-dom/client');

// The slide element's transform and transition are React props (MailApp's list wrapper):
// the hook must never clear them, or the next transform change paints with no transition
// and every open/close snaps instead of sliding.
function Probe({ navKey }) {
  const ref = React.useRef(null);
  useSwipeBack({ enabled: true, rootRef: ref, navKey, onBack: () => {}, slideSelector: '[data-slide]' });
  return React.createElement('div', { ref },
    React.createElement('div', {
      'data-slide': '',
      style: { transition: 'transform 0.22s ease', transform: 'translateX(-100%)' },
    }));
}

describe('useSwipeBack with a slideSelector', () => {
  test('opening another message never wipes the slide element\'s styles', async () => {
    const container = document.getElementById('root');
    const root = createRoot(container);
    await React.act(async () => { root.render(React.createElement(Probe, { navKey: 'a' })); });
    const slide = container.querySelector('[data-slide]');
    assert.equal(slide.style.transition, 'transform 0.22s ease');
    assert.equal(slide.style.transform, 'translateX(-100%)');
    await React.act(async () => { root.render(React.createElement(Probe, { navKey: 'b' })); });
    assert.equal(slide.style.transition, 'transform 0.22s ease', 'transition survives a navKey change');
    assert.equal(slide.style.transform, 'translateX(-100%)', 'transform survives a navKey change');
    await React.act(async () => root.unmount());
  });
});
