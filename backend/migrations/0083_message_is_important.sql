-- Gmail's own "Important" marker. Gmail decides it from the reader's history (who they write to,
-- what they open and star) and exposes it as the \Important system label in X-GM-LABELS; it is not
-- an IMAP flag and no other provider has it. Sync records it here so the list and the reading pane
-- can show it beside the spam verdict and the user's tags.
--
-- Rows are false until a sync fetches their labels, and stay false for every non-Gmail account.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS is_important BOOLEAN NOT NULL DEFAULT false;
