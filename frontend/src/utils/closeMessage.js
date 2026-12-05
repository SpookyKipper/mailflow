import { useStore } from '../store/index.js';

// Back from an open message to the list, on a phone and in List first (#596). Opening a message
// there pushes a history entry, so Back pops it and popstate closes the message. A message can be
// open without that entry: opened before switching to List first, or restored after unlocking.
// history.back() would then leave MailFlow, so the message is closed directly instead.
export function closeOpenMessage() {
  // The list beneath starts sliding back now, not when the selection actually clears
  // (history.back() answers a popstate later) — a swipe-back's pane is already gone.
  useStore.getState().setMessagePresented(false);
  if (typeof history !== 'undefined' && history.state?.mailflow === 'message') history.back();
  else useStore.getState().setSelectedMessage(null);
}
