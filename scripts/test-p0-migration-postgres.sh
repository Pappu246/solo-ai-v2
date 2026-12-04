#!/usr/bin/env bash
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL must point to a disposable PostgreSQL database}"

# Recreate the relevant chat schema from the repository's original migrations.
# PostgreSQL runs in an isolated GitHub Actions service container; this script
# never connects to the production Supabase project.
psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
END
$$;

CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY);

CREATE OR REPLACE FUNCTION auth.uid()
RETURNS uuid
LANGUAGE sql
STABLE
AS $function$
  SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
$function$;

GRANT USAGE ON SCHEMA auth TO authenticated;
GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated;
SQL

psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -f supabase/migrations/20260515085113_create_chat_tables.sql
psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -f supabase/migrations/20260515092533_fix_rls_policies_add_user_ownership.sql
psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -f supabase/migrations/20260515112453_add_model_columns_to_messages.sql
psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -f supabase/migrations/20260829000100_harden_ownership.sql

# The later RLS optimization migration removes this broad FOR ALL policy and
# keeps the per-command SELECT/INSERT/DELETE policies. Reproduce that final
# relevant state without needing Supabase Storage/Vector service schemas.
psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 <<'SQL'
DROP POLICY IF EXISTS "Users own messages" ON public.messages;
GRANT SELECT, UPDATE ON public.messages TO authenticated;
SQL

# Apply the exact PR migration twice to prove both first-run and rerun safety.
psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -f supabase/migrations/20261203133600_p0_repair_chat_columns_and_message_update_policy.sql
psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -f supabase/migrations/20261203133600_p0_repair_chat_columns_and_message_update_policy.sql

psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 <<'SQL'
DO $$
DECLARE
  policy_count integer;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'conversations'
      AND column_name = 'pinned' AND data_type = 'boolean'
      AND is_nullable = 'NO' AND column_default = 'false'
  ) THEN
    RAISE EXCEPTION 'conversations.pinned is missing or has the wrong definition';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'conversations'
      AND column_name = 'model_id' AND data_type = 'text'
      AND is_nullable = 'YES'
  ) THEN
    RAISE EXCEPTION 'conversations.model_id is missing or has the wrong definition';
  END IF;

  SELECT count(*) INTO policy_count
  FROM pg_policy p
  JOIN pg_roles r ON r.oid = ANY (p.polroles)
  WHERE p.polrelid = 'public.messages'::regclass
    AND p.polname = 'Users can update own messages'
    AND p.polcmd = 'w'
    AND r.rolname = 'authenticated'
    AND p.polqual IS NOT NULL
    AND p.polwithcheck IS NOT NULL;

  IF policy_count <> 1 THEN
    RAISE EXCEPTION 'expected one authenticated UPDATE policy with USING and WITH CHECK; got %', policy_count;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policy
    WHERE polrelid = 'public.messages'::regclass
      AND polname = 'Users can read own messages'
      AND polcmd = 'r'
  ) THEN
    RAISE EXCEPTION 'the per-user SELECT policy must remain in place';
  END IF;
END
$$;

INSERT INTO auth.users (id) VALUES
  ('11111111-1111-4111-8111-111111111111'),
  ('22222222-2222-4222-8222-222222222222');

INSERT INTO public.conversations (id, title, user_id) VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'User A', '11111111-1111-4111-8111-111111111111'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'User B', '22222222-2222-4222-8222-222222222222');

INSERT INTO public.messages (id, conversation_id, role, content, user_id) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'user', 'before-a', '11111111-1111-4111-8111-111111111111'),
  ('bbbbbbbb-0000-4000-8000-000000000002', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'user', 'before-b', '22222222-2222-4222-8222-222222222222');

BEGIN;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
DO $$
DECLARE
  affected integer;
BEGIN
  UPDATE public.messages
  SET content = 'after-a'
  WHERE id = 'aaaaaaaa-0000-4000-8000-000000000001';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN
    RAISE EXCEPTION 'owner must be able to update their own message; updated % rows', affected;
  END IF;

  UPDATE public.messages
  SET content = 'tampered-b'
  WHERE id = 'bbbbbbbb-0000-4000-8000-000000000002';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN
    RAISE EXCEPTION 'owner must not update another account''s message';
  END IF;

  BEGIN
    UPDATE public.messages
    SET user_id = '22222222-2222-4222-8222-222222222222'
    WHERE id = 'aaaaaaaa-0000-4000-8000-000000000001';
    RAISE EXCEPTION 'WITH CHECK must reject changing message ownership';
  EXCEPTION
    WHEN insufficient_privilege THEN
      NULL;
  END;
END
$$;
COMMIT;

DO $$
BEGIN
  IF (SELECT content FROM public.messages WHERE id = 'aaaaaaaa-0000-4000-8000-000000000001') <> 'after-a' THEN
    RAISE EXCEPTION 'owner update did not persist';
  END IF;
  IF (SELECT content FROM public.messages WHERE id = 'bbbbbbbb-0000-4000-8000-000000000002') <> 'before-b' THEN
    RAISE EXCEPTION 'cross-account update changed another user''s message';
  END IF;
  IF (SELECT user_id FROM public.messages WHERE id = 'aaaaaaaa-0000-4000-8000-000000000001')
       <> '11111111-1111-4111-8111-111111111111'::uuid THEN
    RAISE EXCEPTION 'message ownership was changed';
  END IF;
END
$$;

\echo 'PASS: P0 chat migration replay, idempotency, schema and RLS ownership checks'
SQL
