-- F005a: Rollback-only RLS and Storage isolation proof.
-- Run the entire file as one batch in the Supabase SQL Editor (postgres role).
-- All writes occur between BEGIN and ROLLBACK; safe to run repeatedly.

BEGIN;

-- ============================================================================
-- Step 1: Editor-role prerequisite verification and synthetic subject setup
-- ============================================================================
DO $$
DECLARE
  v_rls boolean;
  v_force boolean;
  v_bucket_public boolean;
  v_pub_count integer;
  v_is_super boolean;
  v_bypass_rls boolean;
  v_table text;
  v_priv text;
  v_policy_count integer;
  v_unexpected_policies text;
  v_other_storage_list text;
  v_pol_summary text;
  v_pol record;
  v_user_a uuid;
  v_user_b uuid;
  v_run_id text;
BEGIN
  -- Verify RLS + FORCE RLS on public.projects and public.tasks
  FOREACH v_table IN ARRAY ARRAY['projects', 'tasks'] LOOP
    SELECT c.relrowsecurity, c.relforcerowsecurity
    INTO v_rls, v_force
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = v_table
      AND c.relkind = 'r';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'FAIL [prereq_tables_rls_and_force]: table public.% not found', v_table;
    END IF;
    IF NOT v_rls OR NOT v_force THEN
      RAISE EXCEPTION 'FAIL [prereq_tables_rls_and_force]: public.% requires ENABLE and FORCE RLS (rls=%, force=%)', v_table, v_rls, v_force;
    END IF;
  END LOOP;

  -- Verify RLS on storage.objects
  SELECT c.relrowsecurity
  INTO v_rls
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'storage'
    AND c.relname = 'objects'
    AND c.relkind = 'r';

  IF NOT FOUND OR NOT v_rls THEN
    RAISE EXCEPTION 'FAIL [prereq_tables_rls_and_force]: storage.objects must exist with RLS enabled';
  END IF;
  RAISE NOTICE 'PASS [prereq_tables_rls_and_force]: projects/tasks have ENABLE+FORCE RLS and storage.objects has RLS enabled';

  -- Policy inventory preflight (A-03): inspect pg_catalog.pg_policies as the editor role.
  -- Reject any extra policy on public.projects or public.tasks, and any storage.objects
  -- policy this migration did not create (R2-A-01: stop for review, no text parsing).
  SELECT pg_catalog.string_agg(p.policyname::text, ', ' ORDER BY p.policyname)
  INTO v_unexpected_policies
  FROM pg_catalog.pg_policies p
  WHERE p.schemaname = 'public'
    AND p.tablename = 'projects'
    AND p.policyname::text <> ALL (ARRAY[
      'projects_select_own',
      'projects_insert_own',
      'projects_update_own'
    ]);

  IF v_unexpected_policies IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [prereq_policy_inventory]: unexpected policy(ies) on public.projects: %', v_unexpected_policies;
  END IF;

  SELECT count(*)
  INTO v_policy_count
  FROM pg_catalog.pg_policies p
  WHERE p.schemaname = 'public'
    AND p.tablename = 'projects'
    AND p.policyname::text = ANY (ARRAY[
      'projects_select_own',
      'projects_insert_own',
      'projects_update_own'
    ]);

  IF v_policy_count <> 3 THEN
    RAISE EXCEPTION 'FAIL [prereq_policy_inventory]: expected 3 migration policies on public.projects, found %', v_policy_count;
  END IF;

  SELECT pg_catalog.string_agg(p.policyname::text, ', ' ORDER BY p.policyname)
  INTO v_unexpected_policies
  FROM pg_catalog.pg_policies p
  WHERE p.schemaname = 'public'
    AND p.tablename = 'tasks'
    AND p.policyname::text <> ALL (ARRAY[
      'tasks_select_own',
      'tasks_insert_own',
      'tasks_update_own'
    ]);

  IF v_unexpected_policies IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL [prereq_policy_inventory]: unexpected policy(ies) on public.tasks: %', v_unexpected_policies;
  END IF;

  SELECT count(*)
  INTO v_policy_count
  FROM pg_catalog.pg_policies p
  WHERE p.schemaname = 'public'
    AND p.tablename = 'tasks'
    AND p.policyname::text = ANY (ARRAY[
      'tasks_select_own',
      'tasks_insert_own',
      'tasks_update_own'
    ]);

  IF v_policy_count <> 3 THEN
    RAISE EXCEPTION 'FAIL [prereq_policy_inventory]: expected 3 migration policies on public.tasks, found %', v_policy_count;
  END IF;

  SELECT count(*)
  INTO v_policy_count
  FROM pg_catalog.pg_policies p
  WHERE p.schemaname = 'storage'
    AND p.tablename = 'objects'
    AND p.policyname::text = ANY (ARRAY[
      'attachments_objects_select_own',
      'attachments_objects_insert_own',
      'attachments_objects_update_own',
      'attachments_objects_delete_own'
    ]);

  IF v_policy_count <> 4 THEN
    RAISE EXCEPTION 'FAIL [prereq_policy_inventory]: expected 4 migration policies on storage.objects, found %', v_policy_count;
  END IF;

  -- R2-A-01: guessing from policy text whether another storage policy could reach
  -- 'attachments' is unreliable (an OR branch can widen it). Ledger expects a
  -- fresh project, so ANY storage.objects policy outside this migration stops the
  -- check for a human review instead of being parsed.
  v_other_storage_list := '';
  FOR v_pol IN
    SELECT p.policyname, p.permissive, p.roles, p.cmd, p.qual, p.with_check
    FROM pg_catalog.pg_policies p
    WHERE p.schemaname = 'storage'
      AND p.tablename = 'objects'
      AND p.policyname::text <> ALL (ARRAY[
        'attachments_objects_select_own',
        'attachments_objects_insert_own',
        'attachments_objects_update_own',
        'attachments_objects_delete_own'
      ])
    ORDER BY p.policyname
  LOOP
    v_pol_summary := v_pol.policyname::text
      || ' (cmd=' || v_pol.cmd
      || ', permissive=' || v_pol.permissive
      || ', roles=' || v_pol.roles::text
      || ', qual=' || COALESCE(v_pol.qual, 'NULL')
      || ', with_check=' || COALESCE(v_pol.with_check, 'NULL')
      || ')';
    IF v_other_storage_list = '' THEN
      v_other_storage_list := v_pol_summary;
    ELSE
      v_other_storage_list := v_other_storage_list || '; ' || v_pol_summary;
    END IF;
  END LOOP;

  IF v_other_storage_list <> '' THEN
    RAISE EXCEPTION 'FAIL [prereq_policy_inventory]: storage.objects has policies this migration did not create; review them with the Chief before trusting isolation: %', v_other_storage_list;
  END IF;
  RAISE NOTICE 'PASS [prereq_policy_inventory]: pg_policies inventory matches the migration exactly on projects, tasks and storage.objects';

  -- Verify private attachments bucket
  SELECT b.public
  INTO v_bucket_public
  FROM storage.buckets b
  WHERE b.id = 'attachments';

  IF NOT FOUND OR v_bucket_public IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL [prereq_private_bucket]: storage bucket "attachments" must exist with public = false';
  END IF;
  RAISE NOTICE 'PASS [prereq_private_bucket]: attachments bucket exists and is private';

  -- Verify Realtime publication and exact table memberships
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_publication
    WHERE pubname = 'supabase_realtime'
  ) THEN
    RAISE EXCEPTION 'FAIL [prereq_realtime_publication]: publication "supabase_realtime" not found';
  END IF;

  FOREACH v_table IN ARRAY ARRAY['projects', 'tasks'] LOOP
    SELECT count(*)
    INTO v_pub_count
    FROM pg_catalog.pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = v_table;

    IF v_pub_count <> 1 THEN
      RAISE EXCEPTION 'FAIL [prereq_realtime_publication]: expected 1 membership for public.% in supabase_realtime, got %', v_table, v_pub_count;
    END IF;
  END LOOP;
  -- R2-A-03: Storage keeps a DELETE policy only because storage.objects is not
  -- published; a publication that includes it (or FOR ALL TABLES) stops for review.
  SELECT count(*)
  INTO v_pub_count
  FROM pg_catalog.pg_publication_tables
  WHERE pubname = 'supabase_realtime'
    AND schemaname = 'storage';
  IF v_pub_count <> 0 THEN
    RAISE EXCEPTION 'FAIL [prereq_realtime_publication]: supabase_realtime also publishes % storage table(s); review with the Chief before keeping Storage DELETE', v_pub_count;
  END IF;
  RAISE NOTICE 'PASS [prereq_realtime_publication]: supabase_realtime publishes public.projects and public.tasks and no storage tables';

  -- Verify client table privileges (A-02: no DELETE on projects/tasks; A-03: no anon/PUBLIC privilege)
  FOREACH v_table IN ARRAY ARRAY['public.projects', 'public.tasks'] LOOP
    FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
      IF NOT pg_catalog.has_table_privilege('authenticated', v_table, v_priv) THEN
        RAISE EXCEPTION 'FAIL [prereq_table_privileges]: authenticated lacks % on %', v_priv, v_table;
      END IF;
      IF pg_catalog.has_table_privilege('anon', v_table, v_priv) THEN
        RAISE EXCEPTION 'FAIL [prereq_table_privileges]: anon unexpectedly has % on %', v_priv, v_table;
      END IF;
      IF pg_catalog.has_table_privilege('public', v_table, v_priv) THEN
        RAISE EXCEPTION 'FAIL [prereq_table_privileges]: PUBLIC unexpectedly has % on %', v_priv, v_table;
      END IF;
    END LOOP;

    FOREACH v_priv IN ARRAY ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF pg_catalog.has_table_privilege('authenticated', v_table, v_priv) THEN
        RAISE EXCEPTION 'FAIL [prereq_table_privileges]: authenticated unexpectedly has % on %', v_priv, v_table;
      END IF;
      IF pg_catalog.has_table_privilege('anon', v_table, v_priv) THEN
        RAISE EXCEPTION 'FAIL [prereq_table_privileges]: anon unexpectedly has % on %', v_priv, v_table;
      END IF;
      IF pg_catalog.has_table_privilege('public', v_table, v_priv) THEN
        RAISE EXCEPTION 'FAIL [prereq_table_privileges]: PUBLIC unexpectedly has % on %', v_priv, v_table;
      END IF;
    END LOOP;

    IF pg_catalog.current_setting('server_version_num')::integer >= 170000 THEN
      IF pg_catalog.has_table_privilege('authenticated', v_table, 'MAINTAIN') THEN
        RAISE EXCEPTION 'FAIL [prereq_table_privileges]: authenticated unexpectedly has MAINTAIN on %', v_table;
      END IF;
      IF pg_catalog.has_table_privilege('anon', v_table, 'MAINTAIN') THEN
        RAISE EXCEPTION 'FAIL [prereq_table_privileges]: anon unexpectedly has MAINTAIN on %', v_table;
      END IF;
      IF pg_catalog.has_table_privilege('public', v_table, 'MAINTAIN') THEN
        RAISE EXCEPTION 'FAIL [prereq_table_privileges]: PUBLIC unexpectedly has MAINTAIN on %', v_table;
      END IF;
    END IF;

    IF pg_catalog.has_any_column_privilege('anon', v_table, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
      RAISE EXCEPTION 'FAIL [prereq_table_privileges]: anon unexpectedly has column privilege(s) on %', v_table;
    END IF;
    IF pg_catalog.has_any_column_privilege('public', v_table, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
      RAISE EXCEPTION 'FAIL [prereq_table_privileges]: PUBLIC unexpectedly has column privilege(s) on %', v_table;
    END IF;
  END LOOP;

  FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
    IF NOT pg_catalog.has_table_privilege('authenticated', 'storage.objects', v_priv) THEN
      RAISE EXCEPTION 'FAIL [prereq_table_privileges]: authenticated lacks % on storage.objects', v_priv;
    END IF;
  END LOOP;
  RAISE NOTICE 'PASS [prereq_table_privileges]: grants match least-privilege contract (no table DELETE; no anon/PUBLIC table privileges; Storage CRUD intact)';

  -- Verify authenticated role is neither superuser nor BYPASSRLS
  SELECT r.rolsuper, r.rolbypassrls
  INTO v_is_super, v_bypass_rls
  FROM pg_catalog.pg_roles r
  WHERE r.rolname = 'authenticated';

  IF NOT FOUND OR v_is_super OR v_bypass_rls THEN
    RAISE EXCEPTION 'FAIL [prereq_authenticated_role_unprivileged]: role authenticated must exist without superuser/BYPASSRLS';
  END IF;
  RAISE NOTICE 'PASS [prereq_authenticated_role_unprivileged]: authenticated lacks superuser and BYPASSRLS';

  -- Generate fresh, distinct synthetic A and B UUIDs and unique fixture IDs
  v_user_a := pg_catalog.gen_random_uuid();
  v_user_b := pg_catalog.gen_random_uuid();
  WHILE v_user_b = v_user_a LOOP
    v_user_b := pg_catalog.gen_random_uuid();
  END LOOP;
  v_run_id := pg_catalog.gen_random_uuid()::text;

  PERFORM pg_catalog.set_config('ledger_test.user_a', v_user_a::text, true);
  PERFORM pg_catalog.set_config('ledger_test.user_b', v_user_b::text, true);
  PERFORM pg_catalog.set_config('ledger_test.run_id', v_run_id, true);
  PERFORM pg_catalog.set_config('ledger_test.shared_proj_id', 'rls-proj-' || v_run_id, true);
  PERFORM pg_catalog.set_config('ledger_test.shared_task_id', 'rls-task-' || v_run_id, true);
END;
$$;

-- ============================================================================
-- Step 2: Switch to User A and verify own CRUD, server clock, tombstones, Storage
-- ============================================================================
SET LOCAL ROLE authenticated;
SELECT set_config(
  'request.jwt.claims',
  jsonb_build_object('sub', current_setting('ledger_test.user_a')::uuid::text, 'role', 'authenticated')::text,
  true
);

DO $$
DECLARE
  v_user_a uuid := pg_catalog.current_setting('ledger_test.user_a')::uuid;
  v_run_id text := pg_catalog.current_setting('ledger_test.run_id');
  v_shared_proj_id text := pg_catalog.current_setting('ledger_test.shared_proj_id');
  v_shared_task_id text := pg_catalog.current_setting('ledger_test.shared_task_id');
  v_obj_a text := v_user_a::text || '/rls-a-' || v_run_id || '.webp';
  v_bogus_insert timestamptz := '2000-01-01T00:00:00Z'::timestamptz;
  v_bogus_update timestamptz := '2001-02-03T04:05:06Z'::timestamptz;
  v_bogus_tombstone timestamptz := '2002-03-04T05:06:07Z'::timestamptz;
  v_is_super boolean;
  v_bypass_rls boolean;
  v_rows integer;
  v_count integer;
  v_owner uuid;
  v_proj_name text;
  v_position integer;
  v_deleted boolean;
  v_updated_at timestamptz;
  v_task_title text;
  v_priority text;
  v_completed boolean;
  v_attachments jsonb;
  v_metadata jsonb;
BEGIN
  -- Assert active role and subject A
  SELECT r.rolsuper, r.rolbypassrls
  INTO v_is_super, v_bypass_rls
  FROM pg_catalog.pg_roles r
  WHERE r.rolname = current_user;

  IF current_user IS DISTINCT FROM 'authenticated'
     OR NOT FOUND
     OR v_is_super
     OR v_bypass_rls
     OR auth.uid() IS DISTINCT FROM v_user_a THEN
    RAISE EXCEPTION 'FAIL [switch_to_a_initial]: expected unprivileged authenticated with auth.uid()=%, got user=%, uid=%', v_user_a, current_user, auth.uid();
  END IF;
  RAISE NOTICE 'PASS [switch_to_a_initial]: active role authenticated with user A subject';

  -- A: project insert (default owner + bogus timestamp), read, edit, soft-delete, read tombstone
  INSERT INTO public.projects (id, name, position, updated_at)
  VALUES (v_shared_proj_id, 'A Project Initial', 1, v_bogus_insert);

  SELECT user_id, name, position, deleted, updated_at
  INTO STRICT v_owner, v_proj_name, v_position, v_deleted, v_updated_at
  FROM public.projects
  WHERE id = v_shared_proj_id;

  IF v_owner IS DISTINCT FROM v_user_a
     OR v_proj_name IS DISTINCT FROM 'A Project Initial'
     OR v_position IS DISTINCT FROM 1
     OR v_deleted IS DISTINCT FROM false
     OR v_updated_at IS DISTINCT FROM pg_catalog.now()
     OR v_updated_at = v_bogus_insert THEN
    RAISE EXCEPTION 'FAIL [a_projects_crud_and_tombstone]: unexpected project state after insert';
  END IF;

  UPDATE public.projects
  SET name = 'A Project Edited', position = 2, updated_at = v_bogus_update
  WHERE id = v_shared_proj_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;

  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'FAIL [a_projects_crud_and_tombstone]: expected 1 updated project row, got %', v_rows;
  END IF;

  SELECT user_id, name, position, deleted, updated_at
  INTO STRICT v_owner, v_proj_name, v_position, v_deleted, v_updated_at
  FROM public.projects
  WHERE id = v_shared_proj_id;

  IF v_owner IS DISTINCT FROM v_user_a
     OR v_proj_name IS DISTINCT FROM 'A Project Edited'
     OR v_position IS DISTINCT FROM 2
     OR v_deleted IS DISTINCT FROM false
     OR v_updated_at IS DISTINCT FROM pg_catalog.now() + interval '1 microsecond'
     OR v_updated_at = v_bogus_update THEN
    RAISE EXCEPTION 'FAIL [a_projects_crud_and_tombstone]: unexpected project state after update';
  END IF;

  UPDATE public.projects
  SET deleted = true, updated_at = v_bogus_tombstone
  WHERE id = v_shared_proj_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;

  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'FAIL [a_projects_crud_and_tombstone]: expected 1 soft-deleted project row, got %', v_rows;
  END IF;

  SELECT user_id, name, deleted, updated_at
  INTO STRICT v_owner, v_proj_name, v_deleted, v_updated_at
  FROM public.projects
  WHERE id = v_shared_proj_id;

  IF v_owner IS DISTINCT FROM v_user_a
     OR v_proj_name IS DISTINCT FROM 'A Project Edited'
     OR v_deleted IS DISTINCT FROM true
     OR v_updated_at IS DISTINCT FROM pg_catalog.now() + interval '2 microsecond' THEN
    RAISE EXCEPTION 'FAIL [a_projects_crud_and_tombstone]: tombstone readback mismatch for project';
  END IF;
  RAISE NOTICE 'PASS [a_projects_crud_and_tombstone]: A project CRUD, server clock overwrite, and readable tombstone verified';

  -- A: task insert (default owner + bogus timestamp), read, edit, soft-delete, read tombstone
  INSERT INTO public.tasks (
    id, project_id, title, description, due_date, priority,
    completed, created_at, attachments, position, updated_at
  )
  VALUES (
    v_shared_task_id, v_shared_proj_id, 'A Task Initial', 'A initial notes',
    '2026-11-26', 'high', false, '2026-11-26T10:00:00.000Z',
    '[{"id":"att-a-1","name":"clip.webp"}]'::jsonb, 1, v_bogus_insert
  );

  SELECT user_id, title, priority, completed, attachments, deleted, updated_at
  INTO STRICT v_owner, v_task_title, v_priority, v_completed, v_attachments, v_deleted, v_updated_at
  FROM public.tasks
  WHERE id = v_shared_task_id;

  IF v_owner IS DISTINCT FROM v_user_a
     OR v_task_title IS DISTINCT FROM 'A Task Initial'
     OR v_priority IS DISTINCT FROM 'high'
     OR v_completed IS DISTINCT FROM false
     OR v_attachments IS DISTINCT FROM '[{"id":"att-a-1","name":"clip.webp"}]'::jsonb
     OR v_deleted IS DISTINCT FROM false
     OR v_updated_at IS DISTINCT FROM pg_catalog.now()
     OR v_updated_at = v_bogus_insert THEN
    RAISE EXCEPTION 'FAIL [a_tasks_crud_and_tombstone]: unexpected task state after insert';
  END IF;

  UPDATE public.tasks
  SET title = 'A Task Edited', priority = 'low', completed = true, updated_at = v_bogus_update
  WHERE id = v_shared_task_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;

  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'FAIL [a_tasks_crud_and_tombstone]: expected 1 updated task row, got %', v_rows;
  END IF;

  SELECT user_id, title, priority, completed, deleted, updated_at
  INTO STRICT v_owner, v_task_title, v_priority, v_completed, v_deleted, v_updated_at
  FROM public.tasks
  WHERE id = v_shared_task_id;

  IF v_owner IS DISTINCT FROM v_user_a
     OR v_task_title IS DISTINCT FROM 'A Task Edited'
     OR v_priority IS DISTINCT FROM 'low'
     OR v_completed IS DISTINCT FROM true
     OR v_deleted IS DISTINCT FROM false
     OR v_updated_at IS DISTINCT FROM pg_catalog.now() + interval '1 microsecond'
     OR v_updated_at = v_bogus_update THEN
    RAISE EXCEPTION 'FAIL [a_tasks_crud_and_tombstone]: unexpected task state after update';
  END IF;

  UPDATE public.tasks
  SET deleted = true, updated_at = v_bogus_tombstone
  WHERE id = v_shared_task_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;

  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'FAIL [a_tasks_crud_and_tombstone]: expected 1 soft-deleted task row, got %', v_rows;
  END IF;

  SELECT user_id, title, deleted, updated_at
  INTO STRICT v_owner, v_task_title, v_deleted, v_updated_at
  FROM public.tasks
  WHERE id = v_shared_task_id;

  IF v_owner IS DISTINCT FROM v_user_a
     OR v_task_title IS DISTINCT FROM 'A Task Edited'
     OR v_deleted IS DISTINCT FROM true
     OR v_updated_at IS DISTINCT FROM pg_catalog.now() + interval '2 microsecond' THEN
    RAISE EXCEPTION 'FAIL [a_tasks_crud_and_tombstone]: tombstone readback mismatch for task';
  END IF;
  RAISE NOTICE 'PASS [a_tasks_crud_and_tombstone]: A task CRUD, server clock overwrite, and readable tombstone verified';

  -- A: seed Storage metadata row under A's prefix, select it, update metadata
  INSERT INTO storage.objects (bucket_id, name)
  VALUES ('attachments', v_obj_a);

  SELECT count(*)
  INTO v_count
  FROM storage.objects
  WHERE bucket_id = 'attachments'
    AND name = v_obj_a;

  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL [a_storage_seed_select_update]: expected 1 seeded object for A, got %', v_count;
  END IF;

  UPDATE storage.objects
  SET metadata = pg_catalog.jsonb_build_object('ledger_rls_test', 'a-updated')
  WHERE bucket_id = 'attachments'
    AND name = v_obj_a;
  GET DIAGNOSTICS v_rows = ROW_COUNT;

  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'FAIL [a_storage_seed_select_update]: expected 1 updated object row for A, got %', v_rows;
  END IF;

  SELECT metadata
  INTO STRICT v_metadata
  FROM storage.objects
  WHERE bucket_id = 'attachments'
    AND name = v_obj_a;

  IF v_metadata ->> 'ledger_rls_test' IS DISTINCT FROM 'a-updated' THEN
    RAISE EXCEPTION 'FAIL [a_storage_seed_select_update]: expected updated metadata "a-updated", got %', v_metadata;
  END IF;
  RAISE NOTICE 'PASS [a_storage_seed_select_update]: A created, read, and updated own Storage object metadata';
END;
$$;

-- ============================================================================
-- Step 3: Switch to User B, verify own shared-ID rows and full cross-account matrix
-- ============================================================================
SET LOCAL ROLE authenticated;
SELECT set_config(
  'request.jwt.claims',
  jsonb_build_object('sub', current_setting('ledger_test.user_b')::uuid::text, 'role', 'authenticated')::text,
  true
);
-- Allow disposable SQL metadata DELETE checks on Storage releases with the delete guard trigger.
-- Live fix (Hans, 2026-11-26): storage.protect_delete() checks storage.allow_delete_query.
SET LOCAL storage.allow_delete_query = 'true';

DO $$
DECLARE
  v_user_a uuid := pg_catalog.current_setting('ledger_test.user_a')::uuid;
  v_user_b uuid := pg_catalog.current_setting('ledger_test.user_b')::uuid;
  v_run_id text := pg_catalog.current_setting('ledger_test.run_id');
  v_shared_proj_id text := pg_catalog.current_setting('ledger_test.shared_proj_id');
  v_shared_task_id text := pg_catalog.current_setting('ledger_test.shared_task_id');
  v_forged_proj_id text := 'rls-proj-forged-' || v_run_id;
  v_moved_proj_id text := 'rls-proj-moved-' || v_run_id;
  v_forged_task_id text := 'rls-task-forged-' || v_run_id;
  v_moved_task_id text := 'rls-task-moved-' || v_run_id;
  v_obj_a text := v_user_a::text || '/rls-a-' || v_run_id || '.webp';
  v_obj_b text := v_user_b::text || '/rls-b-' || v_run_id || '.webp';
  v_obj_a_forged text := v_user_a::text || '/rls-forged-' || v_run_id || '.webp';
  v_obj_a_moved text := v_user_a::text || '/rls-moved-' || v_run_id || '.webp';
  v_is_super boolean;
  v_bypass_rls boolean;
  v_table text;
  v_priv text;
  v_count integer;
  v_rows integer;
  v_owner uuid;
  v_label text;
  v_updated_at timestamptz;
  v_rejected boolean;
  v_err_state text;
  v_err_msg text;
BEGIN
  -- Assert active role, subject B, and table privileges before accepting any denial
  SELECT r.rolsuper, r.rolbypassrls
  INTO v_is_super, v_bypass_rls
  FROM pg_catalog.pg_roles r
  WHERE r.rolname = current_user;

  IF current_user IS DISTINCT FROM 'authenticated'
     OR NOT FOUND
     OR v_is_super
     OR v_bypass_rls
     OR auth.uid() IS DISTINCT FROM v_user_b THEN
    RAISE EXCEPTION 'FAIL [switch_to_b]: expected unprivileged authenticated with auth.uid()=%, got user=%, uid=%', v_user_b, current_user, auth.uid();
  END IF;

  FOREACH v_table IN ARRAY ARRAY['public.projects', 'public.tasks'] LOOP
    FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
      IF NOT pg_catalog.has_table_privilege(current_user, v_table, v_priv) THEN
        RAISE EXCEPTION 'FAIL [switch_to_b]: current_user (%) lacks % on %', current_user, v_priv, v_table;
      END IF;
    END LOOP;
    IF pg_catalog.has_table_privilege(current_user, v_table, 'DELETE') THEN
      RAISE EXCEPTION 'FAIL [switch_to_b]: current_user (%) unexpectedly has DELETE on %', current_user, v_table;
    END IF;
  END LOOP;

  FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
    IF NOT pg_catalog.has_table_privilege(current_user, 'storage.objects', v_priv) THEN
      RAISE EXCEPTION 'FAIL [switch_to_b]: current_user (%) lacks % on storage.objects', current_user, v_priv;
    END IF;
  END LOOP;
  RAISE NOTICE 'PASS [switch_to_b]: active role authenticated with user B subject and verified DML privileges (no table DELETE)';

  -- B: insert project & task with the SAME local IDs as A and default owner
  INSERT INTO public.projects (id, name, position, updated_at)
  VALUES (v_shared_proj_id, 'B Project Own', 1, '2003-01-01T00:00:00Z'::timestamptz);

  SELECT count(*) INTO v_count FROM public.projects WHERE id = v_shared_proj_id;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL [b_own_shared_ids]: expected 1 visible project for shared local id, got %', v_count;
  END IF;

  SELECT user_id, name, updated_at
  INTO STRICT v_owner, v_label, v_updated_at
  FROM public.projects
  WHERE id = v_shared_proj_id;

  IF v_owner IS DISTINCT FROM v_user_b
     OR v_label IS DISTINCT FROM 'B Project Own'
     OR v_updated_at IS DISTINCT FROM pg_catalog.now() THEN
    RAISE EXCEPTION 'FAIL [b_own_shared_ids]: B project lookup returned wrong owner/data';
  END IF;

  INSERT INTO public.tasks (
    id, project_id, title, description, due_date, priority,
    completed, created_at, position, updated_at
  )
  VALUES (
    v_shared_task_id, v_shared_proj_id, 'B Task Own', 'B own notes',
    '2026-11-27', 'medium', false, '2026-11-27T10:00:00.000Z', 1,
    '2003-01-01T00:00:00Z'::timestamptz
  );

  SELECT count(*) INTO v_count FROM public.tasks WHERE id = v_shared_task_id;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL [b_own_shared_ids]: expected 1 visible task for shared local id, got %', v_count;
  END IF;

  SELECT user_id, title, updated_at
  INTO STRICT v_owner, v_label, v_updated_at
  FROM public.tasks
  WHERE id = v_shared_task_id;

  IF v_owner IS DISTINCT FROM v_user_b
     OR v_label IS DISTINCT FROM 'B Task Own'
     OR v_updated_at IS DISTINCT FROM pg_catalog.now() THEN
    RAISE EXCEPTION 'FAIL [b_own_shared_ids]: B task lookup returned wrong owner/data';
  END IF;
  RAISE NOTICE 'PASS [b_own_shared_ids]: B owns same local project/task IDs and sees only B rows';

  -- ---- Projects cross-account matrix (B against A) ----

  SELECT count(*) INTO v_count
  FROM public.projects
  WHERE user_id = v_user_a AND id = v_shared_proj_id;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL [b_projects_read_a_zero]: B saw % rows for A project key', v_count;
  END IF;
  RAISE NOTICE 'PASS [b_projects_read_a_zero]: B sees 0 rows for A project key';

  UPDATE public.projects
  SET name = 'B Hijack Project'
  WHERE user_id = v_user_a AND id = v_shared_proj_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN
    RAISE EXCEPTION 'FAIL [b_projects_update_a_zero]: B updated % rows for A project key', v_rows;
  END IF;
  RAISE NOTICE 'PASS [b_projects_update_a_zero]: B affects 0 rows updating A project key';

  v_rejected := false;
  BEGIN
    DELETE FROM public.projects
    WHERE user_id = v_user_a AND id = v_shared_proj_id;
  EXCEPTION
    WHEN SQLSTATE '42501' THEN
      GET STACKED DIAGNOSTICS v_err_msg = MESSAGE_TEXT;
      IF v_err_msg NOT ILIKE '%permission denied%'
         OR v_err_msg ILIKE '%row-level security%'
         OR v_err_msg !~* '(table|relation)[[:space:]]+"?projects"?($|[^a-z0-9_])' THEN
        RAISE EXCEPTION 'FAIL [b_projects_delete_a_denied]: expected table privilege error on projects, got 42501: %', v_err_msg;
      END IF;
      v_rejected := true;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
      RAISE EXCEPTION 'FAIL [b_projects_delete_a_denied]: unexpected SQLSTATE %: %', v_err_state, v_err_msg;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL [b_projects_delete_a_denied]: B DELETE on projects unexpectedly succeeded';
  END IF;
  SELECT count(*) INTO v_count
  FROM public.projects
  WHERE user_id = v_user_b AND id = v_shared_proj_id;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL [b_projects_delete_a_denied]: expected B own project row to remain after rejected DELETE, got %', v_count;
  END IF;
  RAISE NOTICE 'PASS [b_projects_delete_a_denied]: table privilege check rejected B deleting A project (42501 on projects)';

  v_rejected := false;
  BEGIN
    INSERT INTO public.projects (user_id, id, name, position)
    VALUES (v_user_a, v_forged_proj_id, 'Forged Project', 0);
  EXCEPTION
    WHEN SQLSTATE '42501' THEN
      GET STACKED DIAGNOSTICS v_err_msg = MESSAGE_TEXT;
      IF v_err_msg NOT ILIKE '%row-level security policy%'
         OR v_err_msg NOT LIKE '%"projects"%' THEN
        RAISE EXCEPTION 'FAIL [b_projects_insert_as_a_denied]: expected RLS error on projects, got 42501: %', v_err_msg;
      END IF;
      v_rejected := true;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
      RAISE EXCEPTION 'FAIL [b_projects_insert_as_a_denied]: unexpected SQLSTATE %: %', v_err_state, v_err_msg;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL [b_projects_insert_as_a_denied]: insert claiming user A unexpectedly succeeded';
  END IF;
  RAISE NOTICE 'PASS [b_projects_insert_as_a_denied]: RLS rejected B inserting project claiming A';

  v_rejected := false;
  BEGIN
    UPDATE public.projects
    SET user_id = v_user_a, id = v_moved_proj_id
    WHERE user_id = v_user_b AND id = v_shared_proj_id;
  EXCEPTION
    WHEN SQLSTATE '42501' THEN
      GET STACKED DIAGNOSTICS v_err_msg = MESSAGE_TEXT;
      IF v_err_msg NOT ILIKE '%row-level security policy%'
         OR v_err_msg NOT LIKE '%"projects"%' THEN
        RAISE EXCEPTION 'FAIL [b_projects_reassign_to_a_denied]: expected RLS error on projects, got 42501: %', v_err_msg;
      END IF;
      v_rejected := true;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
      RAISE EXCEPTION 'FAIL [b_projects_reassign_to_a_denied]: unexpected SQLSTATE %: %', v_err_state, v_err_msg;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL [b_projects_reassign_to_a_denied]: moving B project to A unexpectedly succeeded';
  END IF;
  RAISE NOTICE 'PASS [b_projects_reassign_to_a_denied]: RLS rejected moving B project to A';

  -- ---- Tasks cross-account matrix (B against A) ----

  SELECT count(*) INTO v_count
  FROM public.tasks
  WHERE user_id = v_user_a AND id = v_shared_task_id;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL [b_tasks_read_a_zero]: B saw % rows for A task key', v_count;
  END IF;
  RAISE NOTICE 'PASS [b_tasks_read_a_zero]: B sees 0 rows for A task key';

  UPDATE public.tasks
  SET title = 'B Hijack Task'
  WHERE user_id = v_user_a AND id = v_shared_task_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN
    RAISE EXCEPTION 'FAIL [b_tasks_update_a_zero]: B updated % rows for A task key', v_rows;
  END IF;
  RAISE NOTICE 'PASS [b_tasks_update_a_zero]: B affects 0 rows updating A task key';

  v_rejected := false;
  BEGIN
    DELETE FROM public.tasks
    WHERE user_id = v_user_a AND id = v_shared_task_id;
  EXCEPTION
    WHEN SQLSTATE '42501' THEN
      GET STACKED DIAGNOSTICS v_err_msg = MESSAGE_TEXT;
      IF v_err_msg NOT ILIKE '%permission denied%'
         OR v_err_msg ILIKE '%row-level security%'
         OR v_err_msg !~* '(table|relation)[[:space:]]+"?tasks"?($|[^a-z0-9_])' THEN
        RAISE EXCEPTION 'FAIL [b_tasks_delete_a_denied]: expected table privilege error on tasks, got 42501: %', v_err_msg;
      END IF;
      v_rejected := true;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
      RAISE EXCEPTION 'FAIL [b_tasks_delete_a_denied]: unexpected SQLSTATE %: %', v_err_state, v_err_msg;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL [b_tasks_delete_a_denied]: B DELETE on tasks unexpectedly succeeded';
  END IF;
  SELECT count(*) INTO v_count
  FROM public.tasks
  WHERE user_id = v_user_b AND id = v_shared_task_id;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL [b_tasks_delete_a_denied]: expected B own task row to remain after rejected DELETE, got %', v_count;
  END IF;
  RAISE NOTICE 'PASS [b_tasks_delete_a_denied]: table privilege check rejected B deleting A task (42501 on tasks)';

  v_rejected := false;
  BEGIN
    INSERT INTO public.tasks (user_id, id, project_id, title, priority, completed)
    VALUES (v_user_a, v_forged_task_id, v_shared_proj_id, 'Forged Task', 'low', false);
  EXCEPTION
    WHEN SQLSTATE '42501' THEN
      GET STACKED DIAGNOSTICS v_err_msg = MESSAGE_TEXT;
      IF v_err_msg NOT ILIKE '%row-level security policy%'
         OR v_err_msg NOT LIKE '%"tasks"%' THEN
        RAISE EXCEPTION 'FAIL [b_tasks_insert_as_a_denied]: expected RLS error on tasks, got 42501: %', v_err_msg;
      END IF;
      v_rejected := true;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
      RAISE EXCEPTION 'FAIL [b_tasks_insert_as_a_denied]: unexpected SQLSTATE %: %', v_err_state, v_err_msg;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL [b_tasks_insert_as_a_denied]: insert claiming user A unexpectedly succeeded';
  END IF;
  RAISE NOTICE 'PASS [b_tasks_insert_as_a_denied]: RLS rejected B inserting task claiming A';

  v_rejected := false;
  BEGIN
    UPDATE public.tasks
    SET user_id = v_user_a, id = v_moved_task_id
    WHERE user_id = v_user_b AND id = v_shared_task_id;
  EXCEPTION
    WHEN SQLSTATE '42501' THEN
      GET STACKED DIAGNOSTICS v_err_msg = MESSAGE_TEXT;
      IF v_err_msg NOT ILIKE '%row-level security policy%'
         OR v_err_msg NOT LIKE '%"tasks"%' THEN
        RAISE EXCEPTION 'FAIL [b_tasks_reassign_to_a_denied]: expected RLS error on tasks, got 42501: %', v_err_msg;
      END IF;
      v_rejected := true;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
      RAISE EXCEPTION 'FAIL [b_tasks_reassign_to_a_denied]: unexpected SQLSTATE %: %', v_err_state, v_err_msg;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL [b_tasks_reassign_to_a_denied]: moving B task to A unexpectedly succeeded';
  END IF;
  RAISE NOTICE 'PASS [b_tasks_reassign_to_a_denied]: RLS rejected moving B task to A';

  -- ---- Storage own-prefix control and cross-account matrix (B against A) ----

  INSERT INTO storage.objects (bucket_id, name)
  VALUES ('attachments', v_obj_b);

  SELECT count(*) INTO v_count
  FROM storage.objects
  WHERE bucket_id = 'attachments' AND name = v_obj_b;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL [b_storage_own_prefix]: expected 1 object under B prefix, got %', v_count;
  END IF;

  UPDATE storage.objects
  SET metadata = pg_catalog.jsonb_build_object('ledger_rls_test', 'b-own')
  WHERE bucket_id = 'attachments' AND name = v_obj_b;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'FAIL [b_storage_own_prefix]: expected 1 updated object under B prefix, got %', v_rows;
  END IF;
  RAISE NOTICE 'PASS [b_storage_own_prefix]: B created, read, and updated own Storage object';

  SELECT count(*) INTO v_count
  FROM storage.objects
  WHERE bucket_id = 'attachments' AND name = v_obj_a;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL [b_storage_read_a_zero]: B saw % rows for A object path', v_count;
  END IF;
  RAISE NOTICE 'PASS [b_storage_read_a_zero]: B sees 0 rows for A Storage object path';

  UPDATE storage.objects
  SET metadata = pg_catalog.jsonb_build_object('ledger_rls_test', 'b-hijack')
  WHERE bucket_id = 'attachments' AND name = v_obj_a;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN
    RAISE EXCEPTION 'FAIL [b_storage_update_a_zero]: B updated % rows for A object path', v_rows;
  END IF;
  RAISE NOTICE 'PASS [b_storage_update_a_zero]: B affects 0 rows updating A Storage object path';

  DELETE FROM storage.objects
  WHERE bucket_id = 'attachments' AND name = v_obj_a;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN
    RAISE EXCEPTION 'FAIL [b_storage_delete_a_zero]: B deleted % rows for A object path', v_rows;
  END IF;
  RAISE NOTICE 'PASS [b_storage_delete_a_zero]: B affects 0 rows deleting A Storage object path';

  v_rejected := false;
  BEGIN
    INSERT INTO storage.objects (bucket_id, name)
    VALUES ('attachments', v_obj_a_forged);
  EXCEPTION
    WHEN SQLSTATE '42501' THEN
      GET STACKED DIAGNOSTICS v_err_msg = MESSAGE_TEXT;
      IF v_err_msg NOT ILIKE '%row-level security policy%'
         OR v_err_msg NOT LIKE '%"objects"%' THEN
        RAISE EXCEPTION 'FAIL [b_storage_insert_as_a_denied]: expected RLS error on objects, got 42501: %', v_err_msg;
      END IF;
      v_rejected := true;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
      RAISE EXCEPTION 'FAIL [b_storage_insert_as_a_denied]: unexpected SQLSTATE %: %', v_err_state, v_err_msg;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL [b_storage_insert_as_a_denied]: B insert into A prefix unexpectedly succeeded';
  END IF;
  RAISE NOTICE 'PASS [b_storage_insert_as_a_denied]: RLS rejected B inserting object under A prefix';

  v_rejected := false;
  BEGIN
    UPDATE storage.objects
    SET name = v_obj_a_moved
    WHERE bucket_id = 'attachments' AND name = v_obj_b;
  EXCEPTION
    WHEN SQLSTATE '42501' THEN
      GET STACKED DIAGNOSTICS v_err_msg = MESSAGE_TEXT;
      IF v_err_msg NOT ILIKE '%row-level security policy%'
         OR v_err_msg NOT LIKE '%"objects"%' THEN
        RAISE EXCEPTION 'FAIL [b_storage_move_to_a_denied]: expected RLS error on objects, got 42501: %', v_err_msg;
      END IF;
      v_rejected := true;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
      RAISE EXCEPTION 'FAIL [b_storage_move_to_a_denied]: unexpected SQLSTATE %: %', v_err_state, v_err_msg;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL [b_storage_move_to_a_denied]: renaming B object into A prefix unexpectedly succeeded';
  END IF;
  RAISE NOTICE 'PASS [b_storage_move_to_a_denied]: RLS rejected renaming B object into A prefix';
END;
$$;

-- ============================================================================
-- Step 4: Switch back to User A, confirm integrity, verify own table DELETEs are denied, and exercise own Storage delete
-- (storage.allow_delete_query set in Step 3 is transaction-local and still applies here; O-03.)
-- ============================================================================
SET LOCAL ROLE authenticated;
SELECT set_config(
  'request.jwt.claims',
  jsonb_build_object('sub', current_setting('ledger_test.user_a')::uuid::text, 'role', 'authenticated')::text,
  true
);

DO $$
DECLARE
  v_user_a uuid := pg_catalog.current_setting('ledger_test.user_a')::uuid;
  v_user_b uuid := pg_catalog.current_setting('ledger_test.user_b')::uuid;
  v_run_id text := pg_catalog.current_setting('ledger_test.run_id');
  v_shared_proj_id text := pg_catalog.current_setting('ledger_test.shared_proj_id');
  v_shared_task_id text := pg_catalog.current_setting('ledger_test.shared_task_id');
  v_obj_a text := v_user_a::text || '/rls-a-' || v_run_id || '.webp';
  v_obj_b text := v_user_b::text || '/rls-b-' || v_run_id || '.webp';
  v_is_super boolean;
  v_bypass_rls boolean;
  v_count integer;
  v_rows integer;
  v_owner uuid;
  v_proj_name text;
  v_position integer;
  v_deleted boolean;
  v_task_title text;
  v_priority text;
  v_completed boolean;
  v_metadata jsonb;
  v_rejected boolean;
  v_err_state text;
  v_err_msg text;
BEGIN
  -- Assert active role and subject A again
  SELECT r.rolsuper, r.rolbypassrls
  INTO v_is_super, v_bypass_rls
  FROM pg_catalog.pg_roles r
  WHERE r.rolname = current_user;

  IF current_user IS DISTINCT FROM 'authenticated'
     OR NOT FOUND
     OR v_is_super
     OR v_bypass_rls
     OR auth.uid() IS DISTINCT FROM v_user_a THEN
    RAISE EXCEPTION 'FAIL [switch_back_to_a]: expected unprivileged authenticated with auth.uid()=%, got user=%, uid=%', v_user_a, current_user, auth.uid();
  END IF;
  RAISE NOTICE 'PASS [switch_back_to_a]: restored role authenticated with user A subject';

  -- Confirm A's rows, counts, and Storage object remain untouched by B
  SELECT count(*) INTO v_count FROM public.projects;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL [a_integrity_preserved]: expected 1 visible project for A, got %', v_count;
  END IF;

  SELECT user_id, name, position, deleted
  INTO STRICT v_owner, v_proj_name, v_position, v_deleted
  FROM public.projects
  WHERE id = v_shared_proj_id;

  IF v_owner IS DISTINCT FROM v_user_a
     OR v_proj_name IS DISTINCT FROM 'A Project Edited'
     OR v_position IS DISTINCT FROM 2
     OR v_deleted IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL [a_integrity_preserved]: A project fields changed unexpectedly';
  END IF;

  SELECT count(*) INTO v_count FROM public.tasks;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL [a_integrity_preserved]: expected 1 visible task for A, got %', v_count;
  END IF;

  SELECT user_id, title, priority, completed, deleted
  INTO STRICT v_owner, v_task_title, v_priority, v_completed, v_deleted
  FROM public.tasks
  WHERE id = v_shared_task_id;

  IF v_owner IS DISTINCT FROM v_user_a
     OR v_task_title IS DISTINCT FROM 'A Task Edited'
     OR v_priority IS DISTINCT FROM 'low'
     OR v_completed IS DISTINCT FROM true
     OR v_deleted IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL [a_integrity_preserved]: A task fields changed unexpectedly';
  END IF;

  SELECT count(*) INTO v_count
  FROM storage.objects
  WHERE bucket_id = 'attachments';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL [a_integrity_preserved]: expected 1 visible attachments object for A, got %', v_count;
  END IF;

  SELECT count(*) INTO v_count
  FROM storage.objects
  WHERE bucket_id = 'attachments' AND name = v_obj_b;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL [a_integrity_preserved]: A unexpectedly saw B Storage object';
  END IF;

  SELECT metadata
  INTO STRICT v_metadata
  FROM storage.objects
  WHERE bucket_id = 'attachments' AND name = v_obj_a;

  IF v_metadata ->> 'ledger_rls_test' IS DISTINCT FROM 'a-updated' THEN
    RAISE EXCEPTION 'FAIL [a_integrity_preserved]: A Storage metadata changed unexpectedly: %', v_metadata;
  END IF;
  RAISE NOTICE 'PASS [a_integrity_preserved]: A project, task, counts, and Storage object remain intact';

  -- A-02: A's own hard DELETE on public.projects and public.tasks must be rejected
  -- for lack of table privilege (42501), and the rows must still exist.
  v_rejected := false;
  BEGIN
    DELETE FROM public.projects WHERE id = v_shared_proj_id;
  EXCEPTION
    WHEN SQLSTATE '42501' THEN
      GET STACKED DIAGNOSTICS v_err_msg = MESSAGE_TEXT;
      IF v_err_msg NOT ILIKE '%permission denied%'
         OR v_err_msg ILIKE '%row-level security%'
         OR v_err_msg !~* '(table|relation)[[:space:]]+"?projects"?($|[^a-z0-9_])' THEN
        RAISE EXCEPTION 'FAIL [a_projects_delete_denied]: expected table privilege error on projects, got 42501: %', v_err_msg;
      END IF;
      v_rejected := true;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
      RAISE EXCEPTION 'FAIL [a_projects_delete_denied]: unexpected SQLSTATE %: %', v_err_state, v_err_msg;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL [a_projects_delete_denied]: A own DELETE on projects unexpectedly succeeded';
  END IF;
  SELECT count(*) INTO v_count
  FROM public.projects
  WHERE user_id = v_user_a AND id = v_shared_proj_id;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL [a_projects_delete_denied]: A project row missing after rejected DELETE (count=%)', v_count;
  END IF;
  RAISE NOTICE 'PASS [a_projects_delete_denied]: table privilege check rejected A deleting own project (42501 on projects) and row still exists';

  v_rejected := false;
  BEGIN
    DELETE FROM public.tasks WHERE id = v_shared_task_id;
  EXCEPTION
    WHEN SQLSTATE '42501' THEN
      GET STACKED DIAGNOSTICS v_err_msg = MESSAGE_TEXT;
      IF v_err_msg NOT ILIKE '%permission denied%'
         OR v_err_msg ILIKE '%row-level security%'
         OR v_err_msg !~* '(table|relation)[[:space:]]+"?tasks"?($|[^a-z0-9_])' THEN
        RAISE EXCEPTION 'FAIL [a_tasks_delete_denied]: expected table privilege error on tasks, got 42501: %', v_err_msg;
      END IF;
      v_rejected := true;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
      RAISE EXCEPTION 'FAIL [a_tasks_delete_denied]: unexpected SQLSTATE %: %', v_err_state, v_err_msg;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL [a_tasks_delete_denied]: A own DELETE on tasks unexpectedly succeeded';
  END IF;
  SELECT count(*) INTO v_count
  FROM public.tasks
  WHERE user_id = v_user_a AND id = v_shared_task_id;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL [a_tasks_delete_denied]: A task row missing after rejected DELETE (count=%)', v_count;
  END IF;
  RAISE NOTICE 'PASS [a_tasks_delete_denied]: table privilege check rejected A deleting own task (42501 on tasks) and row still exists';

  -- Own delete on disposable Storage object still succeeds (image removal needs DELETE).
  DELETE FROM storage.objects
  WHERE bucket_id = 'attachments' AND name = v_obj_a;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  SELECT count(*) INTO v_count
  FROM storage.objects
  WHERE bucket_id = 'attachments' AND name = v_obj_a;
  IF v_rows <> 1 OR v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL [a_storage_own_delete]: storage object delete expected 1 affected / 0 remaining, got % / %', v_rows, v_count;
  END IF;
  RAISE NOTICE 'PASS [a_storage_own_delete]: A hard-deleted own disposable Storage object';
END;
$$;

ROLLBACK;

-- Final read-only result set for editors displaying only the last statement.
-- Reached only if every assertion above passed and the transaction rolled back.
SELECT result_line
FROM (
  VALUES
    ( 1, 'PASS [prereq_tables_rls_and_force]'),
    ( 2, 'PASS [prereq_policy_inventory]'),
    ( 3, 'PASS [prereq_private_bucket]'),
    ( 4, 'PASS [prereq_realtime_publication]'),
    ( 5, 'PASS [prereq_table_privileges]'),
    ( 6, 'PASS [prereq_authenticated_role_unprivileged]'),
    ( 7, 'PASS [switch_to_a_initial]'),
    ( 8, 'PASS [a_projects_crud_and_tombstone]'),
    ( 9, 'PASS [a_tasks_crud_and_tombstone]'),
    (10, 'PASS [a_storage_seed_select_update]'),
    (11, 'PASS [switch_to_b]'),
    (12, 'PASS [b_own_shared_ids]'),
    (13, 'PASS [b_projects_read_a_zero]'),
    (14, 'PASS [b_projects_update_a_zero]'),
    (15, 'PASS [b_projects_delete_a_denied]'),
    (16, 'PASS [b_projects_insert_as_a_denied]'),
    (17, 'PASS [b_projects_reassign_to_a_denied]'),
    (18, 'PASS [b_tasks_read_a_zero]'),
    (19, 'PASS [b_tasks_update_a_zero]'),
    (20, 'PASS [b_tasks_delete_a_denied]'),
    (21, 'PASS [b_tasks_insert_as_a_denied]'),
    (22, 'PASS [b_tasks_reassign_to_a_denied]'),
    (23, 'PASS [b_storage_own_prefix]'),
    (24, 'PASS [b_storage_read_a_zero]'),
    (25, 'PASS [b_storage_update_a_zero]'),
    (26, 'PASS [b_storage_delete_a_zero]'),
    (27, 'PASS [b_storage_insert_as_a_denied]'),
    (28, 'PASS [b_storage_move_to_a_denied]'),
    (29, 'PASS [switch_back_to_a]'),
    (30, 'PASS [a_integrity_preserved]'),
    (31, 'PASS [a_projects_delete_denied]'),
    (32, 'PASS [a_tasks_delete_denied]'),
    (33, 'PASS [a_storage_own_delete]')
) AS summary(ord, result_line)
ORDER BY ord;
