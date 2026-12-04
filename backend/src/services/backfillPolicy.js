// When MailFlow may backfill, and how far back it reaches.
//
// Backfill is the work that fills in mail the ordinary sync never sees: the history of a new
// account, a gap the integrity check found, a folder rebuilt with a new UIDVALIDITY. It is also
// the heaviest IMAP work MailFlow does, so two settings let an operator keep it under control.
//
// DISABLE_AUTO_BACKFILL=true stops it happening on its own — at connect, on the periodic folder
// integrity check, after a UIDVALIDITY change. Backfill then happens only when someone asks for
// it, from the per-account button in Settings › Email accounts.
//
// BACKFILL_DAYS=N keeps a backfill, automatic or asked for, to the last N days. Unset means the
// whole mailbox, which is the behaviour every install had before these settings existed.

const DAY_MS = 24 * 60 * 60 * 1000;

// Only an explicit yes disables it: an empty or misspelt value leaves the default behaviour,
// because a typo must not quietly stop mail from arriving.
export function autoBackfillDisabled(env = process.env) {
  return /^(1|true|yes|on)$/i.test(String(env.DISABLE_AUTO_BACKFILL ?? '').trim());
}

// Days to reach back, or null for the whole mailbox. A zero, a negative or a non-number is not a
// window: it falls back to the whole mailbox rather than silently fetching nothing.
export function backfillDays(env = process.env) {
  const raw = String(env.BACKFILL_DAYS ?? '').trim();
  if (!/^\d+$/.test(raw)) return null;
  const days = Number.parseInt(raw, 10);
  return days > 0 ? days : null;
}

// The oldest date a backfill covers, or null when it covers everything.
export function backfillSince({ env = process.env, now = Date.now() } = {}) {
  const days = backfillDays(env);
  return days === null ? null : new Date(now - days * DAY_MS);
}

// The IMAP search a backfill runs, in the shape ImapFlow's search() takes. SINCE is
// INTERNALDATE, which is the server's own idea of when a message arrived — the same clock the
// UIDs are ordered by, so a window always names a contiguous tail of the mailbox.
export function backfillSearch(options = {}) {
  const since = backfillSince(options);
  return since === null ? { all: true } : { since };
}
