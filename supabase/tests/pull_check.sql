-- F005c: Rollback-only live check for ledger_pull_projects and ledger_pull_tasks.
-- Run the entire file as one batch in the Supabase SQL Editor (postgres role).
-- All writes occur between BEGIN and ROLLBACK; safe to run repeatedly.

BEGIN;

-- ============================================================================
-- Step 1: Verify pull functions exist with SECURITY INVOKER, empty search_path,
-- and authenticated-only EXECUTE grants, then set up two synthetic users.
-- ============================================================================
DO $$
DECLARE
  v_fn text;
  v_sig text;
  v_secdef boolean;
  v_volatile char;
  v_config text[];
  v_has_empty_sp boolean;
  v_user_a uuid;
  v_user_b uuid;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY['ledger_pull_projects', 'ledger_pull_tasks'] LOOP
    v_sig := 'public.' || v_fn || '(timestamptz, text, integer)';

    SELECT p.prosecdef, p.provolatile, p.proconfig
    INTO v_secdef, v_volatile, v_config
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = v_fn
      AND pg_catalog.oidvectortypes(p.proargtypes) = 'timestamp with time zone, text, integer';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'FAIL [prereq_pull_functions_and_grants]: function % not found', v_sig;
    END IF;

    IF v_secdef THEN
      RAISE EXCEPTION 'FAIL [prereq_pull_functions_and_grants]: % must be SECURITY INVOKER', v_sig;
    END IF;

    IF v_volatile <> 's' THEN
      RAISE EXCEPTION 'FAIL [prereq_pull_functions_and_grants]: % must be STABLE, got %', v_sig, v_volatile;
    END IF;

    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.unnest(COALESCE(v_config, ARRAY[]::text[])) AS cfg
      WHERE cfg IN ('search_path=', 'search_path=""')
    )
    INTO v_has_empty_sp;

    IF NOT v_has_empty_sp THEN
      RAISE EXCEPTION 'FAIL [prereq_pull_functions_and_grants]: % must set search_path = empty string, got %', v_sig, v_config;
    END IF;

    IF NOT pg_catalog.has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL [prereq_pull_functions_and_grants]: authenticated lacks EXECUTE on %', v_sig;
    END IF;
    IF pg_catalog.has_function_privilege('anon', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL [prereq_pull_functions_and_grants]: anon unexpectedly has EXECUTE on %', v_sig;
    END IF;
    IF pg_catalog.has_function_privilege('public', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL [prereq_pull_functions_and_grants]: PUBLIC unexpectedly has EXECUTE on %', v_sig;
    END IF;
  END LOOP;
  RAISE NOTICE 'PASS [prereq_pull_functions_and_grants]: both pull functions are STABLE SECURITY INVOKER with empty search_path and authenticated-only EXECUTE';

  v_user_a := pg_catalog.gen_random_uuid();
  v_user_b := pg_catalog.gen_random_uuid();
  WHILE v_user_b = v_user_a LOOP
    v_user_b := pg_catalog.gen_random_uuid();
  END LOOP;

  PERFORM pg_catalog.set_config('ledger_pull_test.user_a', v_user_a::text, true);
  PERFORM pg_catalog.set_config('ledger_pull_test.user_b', v_user_b::text, true);
END;
$$;

-- ============================================================================
-- Step 2: Switch to User A and verify bytewise tie paging (lim = 1), boundary
-- replay, microsecond ordering, and limit clamping on both tables.
-- ============================================================================
SET LOCAL ROLE authenticated;
SELECT set_config(
  'request.jwt.claims',
  jsonb_build_object('sub', current_setting('ledger_pull_test.user_a')::uuid::text, 'role', 'authenticated')::text,
  true
);

DO $$
DECLARE
  v_user_a uuid := pg_catalog.current_setting('ledger_pull_test.user_a')::uuid;
  v_expected text[] := ARRAY['a-b', 'aB', 'a_b', 'ab', '00-later'];
  v_seen text[];
  v_after_ts timestamptz;
  v_after_id text;
  v_tie_ts timestamptz;
  v_step integer;
  v_proj public.projects%ROWTYPE;
  v_task public.tasks%ROWTYPE;
  v_count integer;
BEGIN
  IF current_user IS DISTINCT FROM 'authenticated' OR auth.uid() IS DISTINCT FROM v_user_a THEN
    RAISE EXCEPTION 'FAIL [a_projects_bytewise_tie_paging]: expected authenticated user A';
  END IF;

  -- Insert out of bytewise order in one transaction so the first 4 share identical updated_at = now().
  INSERT INTO public.projects (id, name, position)
  VALUES
    ('ab', 'Proj ab', 0),
    ('a_b', 'Proj a_b', 1),
    ('a-b', 'Proj a-b', 2),
    ('aB', 'Proj aB', 3),
    ('00-later', 'Proj later', 4);

  -- Update '00-later' (lexicographically before 'a-b') so the trigger stamps now() + 1 microsecond.
  UPDATE public.projects
  SET name = 'Proj later updated'
  WHERE id = '00-later';

  SELECT updated_at INTO STRICT v_tie_ts
  FROM public.projects
  WHERE id = 'a-b';

  -- Page projects with lim = 1 and assert strict bytewise tie order followed by +1us row.
  v_seen := ARRAY[]::text[];
  v_after_ts := NULL;
  v_after_id := '';
  v_step := 0;
  LOOP
    v_step := v_step + 1;
    IF v_step > 10 THEN
      RAISE EXCEPTION 'FAIL [a_projects_bytewise_tie_paging]: paging loop did not terminate';
    END IF;
    SELECT * INTO v_proj
    FROM public.ledger_pull_projects(v_after_ts, v_after_id, 1);
    EXIT WHEN NOT FOUND;
    v_seen := pg_catalog.array_append(v_seen, v_proj.id);
    v_after_ts := v_proj.updated_at;
    v_after_id := v_proj.id;
  END LOOP;

  IF v_seen IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'FAIL [a_projects_bytewise_tie_paging]: expected %, got %', v_expected, v_seen;
  END IF;
  RAISE NOTICE 'PASS [a_projects_bytewise_tie_paging]: projects paged in exact bytewise COLLATE "C" tie order across lim = 1';

  -- Inclusive boundary replay at (v_tie_ts, '') returns all 5 rows in function order.
  v_seen := ARRAY[]::text[];
  FOR v_proj IN
    SELECT * FROM public.ledger_pull_projects(v_tie_ts, '', 10)
  LOOP
    v_seen := pg_catalog.array_append(v_seen, v_proj.id);
  END LOOP;

  IF pg_catalog.array_length(v_seen, 1) IS DISTINCT FROM 5 OR v_seen IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'FAIL [a_projects_boundary_replay]: expected 5 rows %, got %', v_expected, v_seen;
  END IF;
  RAISE NOTICE 'PASS [a_projects_boundary_replay]: inclusive boundary replay (tie_ts, empty id) returned all tied and later projects';

  -- Same tie + +1us check for public.tasks.
  INSERT INTO public.tasks (id, project_id, title, description, due_date, priority, completed, created_at, position)
  VALUES
    ('ab', 'a-b', 'Task ab', '', '', 'medium', false, '2026-11-27T00:00:00.000Z', 0),
    ('a_b', 'a-b', 'Task a_b', '', '', 'medium', false, '2026-11-27T00:00:00.000Z', 1),
    ('a-b', 'a-b', 'Task a-b', '', '', 'medium', false, '2026-11-27T00:00:00.000Z', 2),
    ('aB', 'a-b', 'Task aB', '', '', 'medium', false, '2026-11-27T00:00:00.000Z', 3),
    ('00-later', 'a-b', 'Task later', '', '', 'medium', false, '2026-11-27T00:00:00.000Z', 4);

  UPDATE public.tasks
  SET title = 'Task later updated'
  WHERE id = '00-later';

  v_seen := ARRAY[]::text[];
  v_after_ts := NULL;
  v_after_id := '';
  v_step := 0;
  LOOP
    v_step := v_step + 1;
    IF v_step > 10 THEN
      RAISE EXCEPTION 'FAIL [a_tasks_bytewise_tie_paging]: paging loop did not terminate';
    END IF;
    SELECT * INTO v_task
    FROM public.ledger_pull_tasks(v_after_ts, v_after_id, 1);
    EXIT WHEN NOT FOUND;
    v_seen := pg_catalog.array_append(v_seen, v_task.id);
    v_after_ts := v_task.updated_at;
    v_after_id := v_task.id;
  END LOOP;

  IF v_seen IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'FAIL [a_tasks_bytewise_tie_paging]: expected %, got %', v_expected, v_seen;
  END IF;
  RAISE NOTICE 'PASS [a_tasks_bytewise_tie_paging]: tasks paged in exact bytewise COLLATE "C" tie order across lim = 1';

  -- Lower limit clamp (lim <= 0 clamps to 1, never returns 0 rows or errors).
  SELECT count(*) INTO v_count FROM public.ledger_pull_projects(NULL, '', 0);
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL [a_limit_clamp]: ledger_pull_projects(lim=0) expected 1 row, got %', v_count;
  END IF;
  SELECT count(*) INTO v_count FROM public.ledger_pull_tasks(NULL, '', -5);
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL [a_limit_clamp]: ledger_pull_tasks(lim=-5) expected 1 row, got %', v_count;
  END IF;
  RAISE NOTICE 'PASS [a_limit_clamp]: non-positive limits clamp to 1 on both pull functions';
END;
$$;

-- ============================================================================
-- Step 3: Switch to User B and verify RLS isolation through both pull RPCs.
-- ============================================================================
SET LOCAL ROLE authenticated;
SELECT set_config(
  'request.jwt.claims',
  jsonb_build_object('sub', current_setting('ledger_pull_test.user_b')::uuid::text, 'role', 'authenticated')::text,
  true
);

DO $$
DECLARE
  v_user_a uuid := pg_catalog.current_setting('ledger_pull_test.user_a')::uuid;
  v_user_b uuid := pg_catalog.current_setting('ledger_pull_test.user_b')::uuid;
  v_count integer;
  v_owner uuid;
BEGIN
  IF current_user IS DISTINCT FROM 'authenticated' OR auth.uid() IS DISTINCT FROM v_user_b THEN
    RAISE EXCEPTION 'FAIL [b_pull_isolation]: expected authenticated user B';
  END IF;

  -- Before inserting anything as B, B must see zero of A's rows via both RPCs.
  SELECT count(*) INTO v_count FROM public.ledger_pull_projects(NULL, '', 100);
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL [b_pull_isolation]: B saw % project row(s) belonging to A', v_count;
  END IF;

  SELECT count(*) INTO v_count FROM public.ledger_pull_tasks(NULL, '', 100);
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL [b_pull_isolation]: B saw % task row(s) belonging to A', v_count;
  END IF;

  -- Insert own row for B with same ID 'a-b' and verify B pulls only B's row.
  INSERT INTO public.projects (id, name, position) VALUES ('a-b', 'B Own Project', 0);
  INSERT INTO public.tasks (id, project_id, title, description, due_date, priority, completed, created_at, position)
  VALUES ('a-b', 'a-b', 'B Own Task', '', '', 'low', false, '2026-11-27T00:00:00.000Z', 0);

  SELECT count(*), pg_catalog.min(user_id::text)::uuid
  INTO v_count, v_owner
  FROM public.ledger_pull_projects(NULL, '', 100);
  IF v_count <> 1 OR v_owner IS DISTINCT FROM v_user_b OR v_owner = v_user_a THEN
    RAISE EXCEPTION 'FAIL [b_pull_isolation]: B projects pull expected 1 own row, got count=%, owner=%', v_count, v_owner;
  END IF;

  SELECT count(*), pg_catalog.min(user_id::text)::uuid
  INTO v_count, v_owner
  FROM public.ledger_pull_tasks(NULL, '', 100);
  IF v_count <> 1 OR v_owner IS DISTINCT FROM v_user_b OR v_owner = v_user_a THEN
    RAISE EXCEPTION 'FAIL [b_pull_isolation]: B tasks pull expected 1 own row, got count=%, owner=%', v_count, v_owner;
  END IF;

  RAISE NOTICE 'PASS [b_pull_isolation]: user B pull RPC calls returned zero of user A rows and only B own rows';
END;
$$;

ROLLBACK;

-- Final read-only result set for editors displaying only the last statement.
-- Reached only if every assertion above passed and the transaction rolled back.
SELECT result_line
FROM (
  VALUES
    (1, 'PASS [prereq_pull_functions_and_grants]'),
    (2, 'PASS [a_projects_bytewise_tie_paging]'),
    (3, 'PASS [a_projects_boundary_replay]'),
    (4, 'PASS [a_tasks_bytewise_tie_paging]'),
    (5, 'PASS [a_limit_clamp]'),
    (6, 'PASS [b_pull_isolation]')
) AS summary(ord, result_line)
ORDER BY ord;
