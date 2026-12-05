import { useSyncExternalStore } from 'react';
import { pgpSubscribe, pgpSnapshot } from '../utils/pgp.js';

// Re-renders a component when the PGP key is locked or unlocked (utils/pgp.js).
export function usePgpState() {
  return useSyncExternalStore(pgpSubscribe, pgpSnapshot);
}
