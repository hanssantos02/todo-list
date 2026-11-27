-- F005c: Keyset-paginated pull RPCs with bytewise ("C") ID collation.
-- Designed as one repeatable SQL-editor batch for Supabase Postgres 15+/17.

BEGIN;

CREATE OR REPLACE FUNCTION public.ledger_pull_projects(
  after_ts timestamptz,
  after_id text,
  lim integer
)
RETURNS SETOF public.projects
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT p.*
  FROM public.projects AS p
  WHERE after_ts IS NULL
     OR p.updated_at > after_ts
     OR (
       p.updated_at = after_ts
       AND p.id COLLATE "C" > COALESCE(after_id, '') COLLATE "C"
     )
  ORDER BY p.updated_at ASC, p.id COLLATE "C" ASC
  LIMIT LEAST(GREATEST(COALESCE(lim, 100), 1), 1000);
$$;

REVOKE ALL ON FUNCTION public.ledger_pull_projects(timestamptz, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ledger_pull_projects(timestamptz, text, integer) TO authenticated;

CREATE OR REPLACE FUNCTION public.ledger_pull_tasks(
  after_ts timestamptz,
  after_id text,
  lim integer
)
RETURNS SETOF public.tasks
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT t.*
  FROM public.tasks AS t
  WHERE after_ts IS NULL
     OR t.updated_at > after_ts
     OR (
       t.updated_at = after_ts
       AND t.id COLLATE "C" > COALESCE(after_id, '') COLLATE "C"
     )
  ORDER BY t.updated_at ASC, t.id COLLATE "C" ASC
  LIMIT LEAST(GREATEST(COALESCE(lim, 100), 1), 1000);
$$;

REVOKE ALL ON FUNCTION public.ledger_pull_tasks(timestamptz, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ledger_pull_tasks(timestamptz, text, integer) TO authenticated;

COMMIT;
