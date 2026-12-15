-- Repair columns omitted when the legacy bootstrap schema already existed.
-- Safe for both fresh installs and databases where these columns already exist.
ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS model_id text;

-- UPDATE must have both a matching SELECT policy and its own ownership policy.
-- The existing "Users can read own messages" policy remains the row visibility gate.
DROP POLICY IF EXISTS "Users can update own messages" ON public.messages;
CREATE POLICY "Users can update own messages"
  ON public.messages
  FOR UPDATE
  TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);
