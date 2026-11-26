-- F005a: Initial Ledger sync schema, RLS policies, private Storage bucket,
-- and Realtime publication membership.
-- Designed as one repeatable SQL-editor batch for Supabase Postgres 15+/17.

BEGIN;

-- 1. Tables and indexes

CREATE TABLE IF NOT EXISTS public.projects (
  user_id uuid DEFAULT auth.uid(),
  id text,
  name text,
  position integer,
  updated_at timestamptz NOT NULL,
  deleted boolean NOT NULL DEFAULT false,
  PRIMARY KEY (user_id, id)
);

CREATE TABLE IF NOT EXISTS public.tasks (
  user_id uuid DEFAULT auth.uid(),
  id text,
  project_id text,
  title text,
  description text,
  due_date text,
  priority text CHECK (priority IN ('low', 'medium', 'high')),
  completed boolean,
  created_at text,
  attachments jsonb DEFAULT '[]'::jsonb,
  position integer,
  updated_at timestamptz NOT NULL,
  deleted boolean NOT NULL DEFAULT false,
  PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS projects_user_id_updated_at_idx
  ON public.projects USING btree (user_id, updated_at);

CREATE INDEX IF NOT EXISTS tasks_user_id_updated_at_idx
  ON public.tasks USING btree (user_id, updated_at);

-- 2. Server clock function and triggers

CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  -- Server clock decides order. On update, never move a row's stamp backward
  -- (F005b decision 3). GREATEST is SQL syntax, not a
  -- pg_catalog function, so it stays unqualified. An older transaction committing late still lands after
  -- the row's previous version, so last-writer-wins stays well defined per row.
  IF TG_OP = 'UPDATE' AND OLD.updated_at IS NOT NULL THEN
    NEW.updated_at := GREATEST(
      pg_catalog.now(),
      OLD.updated_at + interval '1 microsecond'
    );
  ELSE
    NEW.updated_at := pg_catalog.now();
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS projects_set_updated_at ON public.projects;
CREATE TRIGGER projects_set_updated_at
  BEFORE INSERT OR UPDATE ON public.projects
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS tasks_set_updated_at ON public.tasks;
CREATE TRIGGER tasks_set_updated_at
  BEFORE INSERT OR UPDATE ON public.tasks
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

-- 3. Ownership, RLS enforcement, grants, and per-command table policies

ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.projects FORCE ROW LEVEL SECURITY;

ALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tasks FORCE ROW LEVEL SECURITY;

-- Client hard deletes are disabled on public.projects and public.tasks (A-02).
-- The app only soft-deletes rows (deleted = true). Physical DELETE on a table in
-- the supabase_realtime publication can leak the deleted row's primary key to
-- other subscribers, so authenticated receives only SELECT, INSERT, UPDATE and
-- no table DELETE policy. Keep DROP POLICY IF EXISTS for the old delete policy
-- names so rerunning 001 over an earlier revision cleans them up.
-- storage.objects keeps all four policies (including DELETE) because image
-- removal needs object deletion and storage.objects is not in the publication.

REVOKE ALL ON TABLE public.projects FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.projects TO authenticated;

REVOKE ALL ON TABLE public.tasks FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.tasks TO authenticated;

DROP POLICY IF EXISTS projects_select_own ON public.projects;
CREATE POLICY projects_select_own
  ON public.projects
  FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS projects_insert_own ON public.projects;
CREATE POLICY projects_insert_own
  ON public.projects
  FOR INSERT
  TO authenticated
  WITH CHECK (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS projects_update_own ON public.projects;
CREATE POLICY projects_update_own
  ON public.projects
  FOR UPDATE
  TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS projects_delete_own ON public.projects;

DROP POLICY IF EXISTS tasks_select_own ON public.tasks;
CREATE POLICY tasks_select_own
  ON public.tasks
  FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS tasks_insert_own ON public.tasks;
CREATE POLICY tasks_insert_own
  ON public.tasks
  FOR INSERT
  TO authenticated
  WITH CHECK (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS tasks_update_own ON public.tasks;
CREATE POLICY tasks_update_own
  ON public.tasks
  FOR UPDATE
  TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS tasks_delete_own ON public.tasks;

-- 4. Private Storage bucket and storage.objects policies
-- Storage keeps SELECT, INSERT, UPDATE, and DELETE policies: image removal
-- requires object deletion, and storage.objects is not in supabase_realtime.

INSERT INTO storage.buckets (id, name, public)
VALUES ('attachments', 'attachments', false)
ON CONFLICT (id) DO UPDATE SET public = false;

DROP POLICY IF EXISTS attachments_objects_select_own ON storage.objects;
CREATE POLICY attachments_objects_select_own
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'attachments'
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  );

DROP POLICY IF EXISTS attachments_objects_insert_own ON storage.objects;
CREATE POLICY attachments_objects_insert_own
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'attachments'
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  );

DROP POLICY IF EXISTS attachments_objects_update_own ON storage.objects;
CREATE POLICY attachments_objects_update_own
  ON storage.objects
  FOR UPDATE
  TO authenticated
  USING (
    bucket_id = 'attachments'
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  )
  WITH CHECK (
    bucket_id = 'attachments'
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  );

DROP POLICY IF EXISTS attachments_objects_delete_own ON storage.objects;
CREATE POLICY attachments_objects_delete_own
  ON storage.objects
  FOR DELETE
  TO authenticated
  USING (
    bucket_id = 'attachments'
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  );

-- 5. Realtime publication membership

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_publication
    WHERE pubname = 'supabase_realtime'
  ) THEN
    RAISE EXCEPTION 'Required publication "supabase_realtime" does not exist; initialize Supabase Realtime before running 001_init.sql.';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'projects'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.projects;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'tasks'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.tasks;
  END IF;
END;
$$;

COMMIT;
