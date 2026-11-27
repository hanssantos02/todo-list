import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const migrationSql = readFileSync(
  new URL("../supabase/migrations/001_init.sql", import.meta.url),
  "utf8",
);
const rlsCheckSql = readFileSync(
  new URL("../supabase/tests/rls_check.sql", import.meta.url),
  "utf8",
);
const pullFunctionsSql = readFileSync(
  new URL("../supabase/migrations/002_pull_functions.sql", import.meta.url),
  "utf8",
);
const pullCheckSql = readFileSync(
  new URL("../supabase/tests/pull_check.sql", import.meta.url),
  "utf8",
);

/**
 * Strip SQL `--` line comments and nested-safe block comments while keeping
 * single-quoted string literals and dollar-quoted bodies intact.
 */
function stripSqlComments(sql) {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Single-quoted literal ('...' with '' escapes)
    if (ch === "'") {
      out += ch;
      i += 1;
      while (i < sql.length) {
        out += sql[i];
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            out += sql[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    // Dollar-quoted literal ($tag$...$tag$)
    if (ch === "$") {
      const match = sql.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (match) {
        const delim = match[0];
        const end = sql.indexOf(delim, i + delim.length);
        if (end === -1) {
          out += sql.slice(i);
          break;
        }
        out += sql.slice(i, end + delim.length);
        i = end + delim.length;
        continue;
      }
    }

    // Line comment
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i += 1;
      continue;
    }

    // Block comment (PostgreSQL supports nested /* /* ... */ */)
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += " ";
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Split comment-stripped SQL into normalized top-level statements while
 * preserving semicolons inside single quotes and dollar-quoted blocks.
 */
function splitStatements(sql) {
  const cleaned = stripSqlComments(sql);
  const statements = [];
  let current = "";
  let i = 0;

  while (i < cleaned.length) {
    const ch = cleaned[i];

    if (ch === "'") {
      current += ch;
      i += 1;
      while (i < cleaned.length) {
        current += cleaned[i];
        if (cleaned[i] === "'") {
          if (cleaned[i + 1] === "'") {
            current += cleaned[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === "$") {
      const match = cleaned.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (match) {
        const delim = match[0];
        const end = cleaned.indexOf(delim, i + delim.length);
        if (end === -1) {
          current += cleaned.slice(i);
          break;
        }
        current += cleaned.slice(i, end + delim.length);
        i = end + delim.length;
        continue;
      }
    }

    if (ch === ";") {
      const normalized = normalizeWhitespace(current);
      if (normalized) statements.push(normalized);
      current = "";
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  const tail = normalizeWhitespace(current);
  if (tail) statements.push(tail);
  return statements;
}

function normalizeWhitespace(text) {
  return text.replace(/\s+/g, " ").trim();
}

function normalizeSqlTokenSpacing(text) {
  return normalizeWhitespace(text)
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\s*,\s*/g, ", ");
}

function parsePolicies(statements) {
  const policies = [];
  const policyRe =
    /^CREATE POLICY\s+([a-z_][a-z0-9_]*)\s+ON\s+([a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*)\s+FOR\s+(SELECT|INSERT|UPDATE|DELETE)\s+TO\s+([a-z_][a-z0-9_]*)\s+(.+)$/i;

  for (const stmt of statements) {
    const match = stmt.match(policyRe);
    if (!match) continue;
    const [, name, table, command, role, clauses] = match;
    const usingMatch = clauses.match(
      /^USING\s*\((.+?)\)(?:\s+WITH CHECK\s*\((.+)\))?$/i,
    );
    const checkOnlyMatch = clauses.match(/^WITH CHECK\s*\((.+)\)$/i);
    policies.push({
      name: name.toLowerCase(),
      table: table.toLowerCase(),
      command: command.toUpperCase(),
      role: role.toLowerCase(),
      using: usingMatch ? normalizeSqlTokenSpacing(usingMatch[1]) : null,
      withCheck: usingMatch?.[2]
        ? normalizeSqlTokenSpacing(usingMatch[2])
        : checkOnlyMatch
          ? normalizeSqlTokenSpacing(checkOnlyMatch[1])
          : null,
      raw: stmt,
    });
  }
  return policies;
}

function hasExactAccountPredicate(expr) {
  if (!expr) return false;
  return /^user_id\s*=\s*\(select auth\.uid\(\)\)$/i.test(expr);
}

function hasExactStoragePredicate(expr) {
  if (!expr) return false;
  return (
    /^bucket_id\s*=\s*'attachments'\s+and\s+\(storage\.foldername\(name\)\)\[1\]\s*=\s*\(select auth\.uid\(\)\)::text$/i.test(
      expr,
    ) ||
    /^\(storage\.foldername\(name\)\)\[1\]\s*=\s*\(select auth\.uid\(\)\)::text\s+and\s+bucket_id\s*=\s*'attachments'$/i.test(
      expr,
    )
  );
}

function verifyMigrationContract(sql) {
  const statements = splitStatements(sql);
  assert.ok(statements.length > 0, "migration must contain SQL statements");
  assert.equal(statements[0].toUpperCase(), "BEGIN", "migration must start with BEGIN;");
  assert.equal(
    statements.at(-1).toUpperCase(),
    "COMMIT",
    "migration must end with COMMIT;",
  );

  // Tables and columns
  const projectsStmt = statements.find((s) =>
    /^CREATE TABLE IF NOT EXISTS public\.projects\s*\(/i.test(s),
  );
  assert.ok(projectsStmt, "missing CREATE TABLE IF NOT EXISTS public.projects");
  const projectsNorm = normalizeSqlTokenSpacing(projectsStmt);
  for (const fragment of [
    /user_id uuid default auth\.uid\(\)/i,
    /\bid text\b/i,
    /\bname text\b/i,
    /\bposition integer\b/i,
    /\bupdated_at timestamptz not null\b/i,
    /\bdeleted boolean not null default false\b/i,
    /primary key\s*\(user_id, id\)/i,
  ]) {
    assert.match(projectsNorm, fragment, `public.projects missing ${fragment}`);
  }
  assert.doesNotMatch(
    projectsNorm,
    /\bREFERENCES\b/i,
    "public.projects must not define foreign keys",
  );

  const tasksStmt = statements.find((s) =>
    /^CREATE TABLE IF NOT EXISTS public\.tasks\s*\(/i.test(s),
  );
  assert.ok(tasksStmt, "missing CREATE TABLE IF NOT EXISTS public.tasks");
  const tasksNorm = normalizeSqlTokenSpacing(tasksStmt);
  for (const fragment of [
    /user_id uuid default auth\.uid\(\)/i,
    /\bid text\b/i,
    /\bproject_id text\b/i,
    /\btitle text\b/i,
    /\bdescription text\b/i,
    /\bdue_date text\b/i,
    /priority text check\s*\(priority in\s*\('low', 'medium', 'high'\)\)/i,
    /\bcompleted boolean\b/i,
    /\bcreated_at text\b/i,
    /attachments jsonb default '\[\]'::jsonb/i,
    /\bposition integer\b/i,
    /\bupdated_at timestamptz not null\b/i,
    /\bdeleted boolean not null default false\b/i,
    /primary key\s*\(user_id, id\)/i,
  ]) {
    assert.match(tasksNorm, fragment, `public.tasks missing ${fragment}`);
  }
  assert.doesNotMatch(
    tasksNorm,
    /\bREFERENCES\b/i,
    "public.tasks must not define foreign keys",
  );

  // Indexes for incremental reads (including tombstones: no WHERE filter)
  for (const table of ["public.projects", "public.tasks"]) {
    const idx = statements.find((s) =>
      new RegExp(
        `^CREATE INDEX IF NOT EXISTS [a-z_][a-z0-9_]* ON ${table.replace(".", "\\.")}(?: USING btree)?\\s*\\(user_id, updated_at\\)$`,
        "i",
      ).test(normalizeSqlTokenSpacing(s)),
    );
    assert.ok(idx, `missing (user_id, updated_at) index on ${table}`);
  }

  // Server clock trigger function & triggers
  const fnStmt = statements.find((s) =>
    /^CREATE OR REPLACE FUNCTION public\.[a-z_][a-z0-9_]*\(\)\s+RETURNS trigger\b/i.test(s),
  );
  assert.ok(fnStmt, "missing schema-qualified trigger function");
  assert.match(fnStmt, /\bLANGUAGE plpgsql\b/i);
  assert.match(fnStmt, /\bSECURITY INVOKER\b/i);
  assert.match(fnStmt, /\bSET search_path\s*=\s*''/i);
  assert.match(fnStmt, /NEW\.updated_at\s*:=\s*pg_catalog\.now\(\)\s*;/i);
  // F005b decision 3: on update the stamp never moves backward for one row.
  // F005a O-01: GREATEST/LEAST/COALESCE/NULLIF are SQL syntax; a pg_catalog. prefix fails at runtime.
  assert.doesNotMatch(sql, /pg_catalog\.(greatest|least|coalesce|nullif)\s*\(/i);
  assert.match(fnStmt, /NEW\.updated_at\s*:=\s*GREATEST\(\s*pg_catalog\.now\(\)\s*,\s*OLD\.updated_at\s*\+\s*interval\s*'1 microsecond'\s*\)/i);
  assert.match(fnStmt, /\bRETURN NEW\s*;/i);
  const fnName = fnStmt.match(/^CREATE OR REPLACE FUNCTION (public\.[a-z_][a-z0-9_]*)\(\)/i)[1];

  for (const table of ["public.projects", "public.tasks"]) {
    const trigStmt = statements.find((s) =>
      new RegExp(
        `^CREATE TRIGGER [a-z_][a-z0-9_]* BEFORE INSERT OR UPDATE ON ${table.replace(".", "\\.")} FOR EACH ROW EXECUTE FUNCTION ${fnName.replace(".", "\\.")}\\(\\)$`,
        "i",
      ).test(normalizeSqlTokenSpacing(s)),
    );
    assert.ok(trigStmt, `missing BEFORE INSERT OR UPDATE trigger on ${table}`);
    const trigName = trigStmt.match(/^CREATE TRIGGER ([a-z_][a-z0-9_]*)\b/i)[1];
    assert.ok(
      statements.some((s) =>
        new RegExp(
          `^DROP TRIGGER IF EXISTS ${trigName} ON ${table.replace(".", "\\.")}$`,
          "i",
        ).test(s),
      ),
      `missing DROP TRIGGER IF EXISTS ${trigName} ON ${table}`,
    );
  }

  // ENABLE + FORCE RLS and least-privilege grants on both ledger tables
  for (const table of ["public.projects", "public.tasks"]) {
    const esc = table.replace(".", "\\.");
    assert.ok(
      statements.some((s) =>
        new RegExp(`^ALTER TABLE ${esc} ENABLE ROW LEVEL SECURITY$`, "i").test(s),
      ),
      `missing ENABLE ROW LEVEL SECURITY on ${table}`,
    );
    assert.ok(
      statements.some((s) =>
        new RegExp(`^ALTER TABLE ${esc} FORCE ROW LEVEL SECURITY$`, "i").test(s),
      ),
      `missing FORCE ROW LEVEL SECURITY on ${table}`,
    );
    const revokeIdx = statements.findIndex((s) =>
      new RegExp(
        `^REVOKE ALL ON TABLE ${esc} FROM PUBLIC, anon, authenticated$`,
        "i",
      ).test(normalizeSqlTokenSpacing(s)),
    );
    const grantIdx = statements.findIndex((s) =>
      new RegExp(
        `^GRANT SELECT, INSERT, UPDATE ON TABLE ${esc} TO authenticated$`,
        "i",
      ).test(normalizeSqlTokenSpacing(s)),
    );
    assert.ok(revokeIdx !== -1, `missing REVOKE ALL on ${table}`);
    assert.ok(grantIdx !== -1, `missing scoped GRANT on ${table}`);
    assert.ok(revokeIdx < grantIdx, `REVOKE must precede GRANT on ${table}`);
    assert.ok(
      !statements.some((s) =>
        new RegExp(`^GRANT\\b.*\\bDELETE\\b.*\\b${esc}\\b`, "i").test(s),
      ),
      `must never grant DELETE on ${table}`,
    );
    assert.ok(
      !statements.some((s) =>
        new RegExp(`^GRANT\\s+ALL\\b.*\\b${esc}\\b`, "i").test(s) ||
        new RegExp(`^GRANT\\b.*\\bPRIVILEGES\\b.*\\b${esc}\\b`, "i").test(s),
      ),
      `must never GRANT ALL / PRIVILEGES on ${table} (R2-O-03)`,
    );
    assert.ok(
      !statements.some((s) =>
        new RegExp(`^GRANT\\b.*\\bTRUNCATE\\b.*\\b${esc}\\b`, "i").test(s),
      ),
      `must never grant TRUNCATE on ${table}`,
    );
  }

  // Must not modify managed Storage RLS or grants
  assert.ok(
    !statements.some((s) => /^ALTER TABLE storage\.objects\b/i.test(s)),
    "must keep managed storage.objects RLS intact",
  );
  assert.ok(
    !statements.some((s) => /^(?:GRANT|REVOKE)\b.*\bstorage\.objects\b/i.test(s)),
    "must keep managed storage.objects grants intact",
  );

  // Per-table policies (6 total: SELECT, INSERT, UPDATE on each table; no table DELETE policies)
  const policies = parsePolicies(statements);
  const allTablePolicies = policies.filter(
    (p) => p.table === "public.projects" || p.table === "public.tasks",
  );
  assert.ok(
    !allTablePolicies.some((p) => p.command === "DELETE") &&
      !statements.some((s) =>
        /^CREATE POLICY\b.*\bON\s+public\.(?:projects|tasks)\b.*\bFOR\s+DELETE\b/i.test(s),
      ),
    "must not create DELETE policies on public.projects or public.tasks",
  );
  assert.equal(
    allTablePolicies.length,
    6,
    "expected 6 table policies total across public.projects and public.tasks",
  );

  for (const table of ["public.projects", "public.tasks"]) {
    const tablePolicies = policies.filter((p) => p.table === table);
    assert.equal(tablePolicies.length, 3, `expected 3 policies on ${table}`);
    for (const cmd of ["SELECT", "INSERT", "UPDATE"]) {
      const policy = tablePolicies.find((p) => p.command === cmd);
      assert.ok(policy, `missing ${cmd} policy on ${table}`);
      assert.equal(policy.role, "authenticated", `${table} ${cmd} must target authenticated`);
      assert.ok(
        statements.some((s) =>
          new RegExp(
            `^DROP POLICY IF EXISTS ${policy.name} ON ${table.replace(".", "\\.")}$`,
            "i",
          ).test(s),
        ),
        `missing DROP POLICY IF EXISTS ${policy.name} ON ${table}`,
      );
      if (cmd === "SELECT") {
        assert.ok(
          hasExactAccountPredicate(policy.using),
          `${table} ${cmd} USING must guard user_id = (SELECT auth.uid())`,
        );
        assert.equal(policy.withCheck, null, `${table} ${cmd} must not have WITH CHECK`);
      } else if (cmd === "INSERT") {
        assert.equal(policy.using, null, `${table} INSERT must not have USING`);
        assert.ok(
          hasExactAccountPredicate(policy.withCheck),
          `${table} INSERT WITH CHECK must guard user_id = (SELECT auth.uid())`,
        );
      } else if (cmd === "UPDATE") {
        assert.ok(
          hasExactAccountPredicate(policy.using),
          `${table} UPDATE USING must guard user_id = (SELECT auth.uid())`,
        );
        assert.ok(
          hasExactAccountPredicate(policy.withCheck),
          `${table} UPDATE WITH CHECK must guard user_id = (SELECT auth.uid())`,
        );
      }
    }

    const legacyDeletePolicy =
      table === "public.projects" ? "projects_delete_own" : "tasks_delete_own";
    assert.ok(
      statements.some((s) =>
        new RegExp(
          `^DROP POLICY IF EXISTS ${legacyDeletePolicy} ON ${table.replace(".", "\\.")}$`,
          "i",
        ).test(s),
      ),
      `missing cleanup DROP POLICY IF EXISTS ${legacyDeletePolicy} ON ${table}`,
    );
  }

  // Private Storage bucket creation
  const bucketStmt = statements.find((s) =>
    /^INSERT INTO storage\.buckets\s*\(id, name, public\)\s+VALUES\s*\('attachments', 'attachments', false\)\s+ON CONFLICT\s*\(id\)\s+DO UPDATE SET public = false$/i.test(
      normalizeSqlTokenSpacing(s),
    ),
  );
  assert.ok(bucketStmt, "missing private attachments bucket upsert");

  // Storage object policies (4 total)
  const storagePolicies = policies.filter((p) => p.table === "storage.objects");
  assert.equal(storagePolicies.length, 4, "expected 4 policies on storage.objects");
  for (const cmd of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
    const policy = storagePolicies.find((p) => p.command === cmd);
    assert.ok(policy, `missing ${cmd} policy on storage.objects`);
    assert.equal(policy.role, "authenticated", `storage.objects ${cmd} must target authenticated`);
    assert.ok(
      statements.some((s) =>
        new RegExp(`^DROP POLICY IF EXISTS ${policy.name} ON storage\\.objects$`, "i").test(s),
      ),
      `missing DROP POLICY IF EXISTS ${policy.name} ON storage.objects`,
    );
    if (cmd === "SELECT" || cmd === "DELETE") {
      assert.ok(
        hasExactStoragePredicate(policy.using),
        `storage.objects ${cmd} USING must guard bucket_id and folder prefix`,
      );
      assert.equal(policy.withCheck, null);
    } else if (cmd === "INSERT") {
      assert.equal(policy.using, null);
      assert.ok(
        hasExactStoragePredicate(policy.withCheck),
        "storage.objects INSERT WITH CHECK must guard bucket_id and folder prefix",
      );
    } else if (cmd === "UPDATE") {
      assert.ok(
        hasExactStoragePredicate(policy.using),
        "storage.objects UPDATE USING must guard bucket_id and folder prefix",
      );
      assert.ok(
        hasExactStoragePredicate(policy.withCheck),
        "storage.objects UPDATE WITH CHECK must guard bucket_id and folder prefix",
      );
    }
  }

  // Realtime publication DO block
  const pubBlock = statements.find(
    (s) => /^DO\s+\$/i.test(s) && /supabase_realtime/i.test(s),
  );
  assert.ok(pubBlock, "missing DO block for supabase_realtime publication");
  assert.match(pubBlock, /pg_catalog\.pg_publication\b/i);
  assert.match(pubBlock, /pg_catalog\.pg_publication_tables\b/i);
  assert.match(pubBlock, /ALTER PUBLICATION supabase_realtime ADD TABLE public\.projects\s*;/i);
  assert.match(pubBlock, /ALTER PUBLICATION supabase_realtime ADD TABLE public\.tasks\s*;/i);
}

test("001_init.sql satisfies the full schema, RLS, Storage, and Realtime contract", () => {
  verifyMigrationContract(migrationSql);
});

test("static SQL checks reject removed policies, missing FORCE/ENABLE, weak guards, or commented-out DDL", () => {
  const cases = [
    [
      "missing ENABLE RLS on projects",
      /ENABLE ROW LEVEL SECURITY on public\.projects/,
      migrationSql.replace(
        "ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;",
        "",
      ),
    ],
    [
      "missing FORCE RLS on tasks",
      /FORCE ROW LEVEL SECURITY on public\.tasks/,
      migrationSql.replace(
        "ALTER TABLE public.tasks FORCE ROW LEVEL SECURITY;",
        "",
      ),
    ],
    [
      "commented-out policy cannot satisfy checks",
      /expected 6 table policies/,
      migrationSql.replace(
        /CREATE POLICY projects_update_own[\s\S]*?;/,
        (match) => `/* ${match} */`,
      ),
    ],
    [
      "removed tasks SELECT policy",
      /expected 6 table policies/,
      migrationSql.replace(/CREATE POLICY tasks_select_own[\s\S]*?;/, ""),
    ],
    [
      "granting DELETE on public.projects is rejected (A-02)",
      /missing scoped GRANT on public\.projects|must never grant DELETE on public\.projects/,
      migrationSql.replace(
        "GRANT SELECT, INSERT, UPDATE ON TABLE public.projects TO authenticated;",
        "GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.projects TO authenticated;",
      ),
    ],
    [
      "creating a table DELETE policy is rejected (A-02)",
      /must not create DELETE policies on public\.projects or public\.tasks/,
      migrationSql.replace(
        "DROP POLICY IF EXISTS projects_delete_own ON public.projects;",
        "DROP POLICY IF EXISTS projects_delete_own ON public.projects;\nCREATE POLICY projects_delete_own ON public.projects FOR DELETE TO authenticated USING (user_id = (SELECT auth.uid()));",
      ),
    ],
    [
      "missing cleanup DROP POLICY IF EXISTS for legacy table DELETE policy (A-02)",
      /missing cleanup DROP POLICY IF EXISTS projects_delete_own on public\.projects/i,
      migrationSql.replace(
        "DROP POLICY IF EXISTS projects_delete_own ON public.projects;",
        "",
      ),
    ],
    [
      "weakened table account guard",
      /public\.projects SELECT USING must guard/,
      migrationSql.replace(
        "CREATE POLICY projects_select_own\n  ON public.projects\n  FOR SELECT\n  TO authenticated\n  USING (user_id = (SELECT auth.uid()));",
        "CREATE POLICY projects_select_own\n  ON public.projects\n  FOR SELECT\n  TO authenticated\n  USING (true);",
      ),
    ],
    [
      "missing UPDATE WITH CHECK on tasks",
      /public\.tasks UPDATE WITH CHECK must guard/,
      migrationSql.replace(
        "CREATE POLICY tasks_update_own\n  ON public.tasks\n  FOR UPDATE\n  TO authenticated\n  USING (user_id = (SELECT auth.uid()))\n  WITH CHECK (user_id = (SELECT auth.uid()));",
        "CREATE POLICY tasks_update_own\n  ON public.tasks\n  FOR UPDATE\n  TO authenticated\n  USING (user_id = (SELECT auth.uid()));",
      ),
    ],
    [
      "public bucket instead of private",
      /missing private attachments bucket upsert/,
      migrationSql.replace(
        "VALUES ('attachments', 'attachments', false)",
        "VALUES ('attachments', 'attachments', true)",
      ),
    ],
    [
      "removed Storage DELETE policy",
      /expected 4 policies on storage\.objects/,
      migrationSql.replace(/CREATE POLICY attachments_objects_delete_own[\s\S]*?;/, ""),
    ],
    [
      "removed bucket_id check on Storage UPDATE WITH CHECK",
      /storage\.objects UPDATE WITH CHECK must guard/,
      migrationSql.replace(
        "CREATE POLICY attachments_objects_update_own\n  ON storage.objects\n  FOR UPDATE\n  TO authenticated\n  USING (\n    bucket_id = 'attachments'\n    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text\n  )\n  WITH CHECK (\n    bucket_id = 'attachments'\n    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text\n  );",
        "CREATE POLICY attachments_objects_update_own\n  ON storage.objects\n  FOR UPDATE\n  TO authenticated\n  USING (\n    bucket_id = 'attachments'\n    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text\n  )\n  WITH CHECK (\n    (storage.foldername(name))[1] = (SELECT auth.uid())::text\n  );",
      ),
    ],
    [
      "removed prefix guard on Storage INSERT",
      /storage\.objects INSERT WITH CHECK must guard/,
      migrationSql.replace(
        "CREATE POLICY attachments_objects_insert_own\n  ON storage.objects\n  FOR INSERT\n  TO authenticated\n  WITH CHECK (\n    bucket_id = 'attachments'\n    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text\n  );",
        "CREATE POLICY attachments_objects_insert_own\n  ON storage.objects\n  FOR INSERT\n  TO authenticated\n  WITH CHECK (bucket_id = 'attachments');",
      ),
    ],
  ];

  for (const [label, expectedError, mutated] of cases) {
    assert.notEqual(mutated, migrationSql, `mutation "${label}" must alter the SQL`);
    assert.throws(
      () => verifyMigrationContract(mutated),
      expectedError,
      `expected static check to reject: ${label}`,
    );
  }
});

test("rls_check.sql is rollback-only, switches roles safely, and aligns notices with summary", () => {
  const statements = splitStatements(rlsCheckSql);
  assert.equal(statements[0].toUpperCase(), "BEGIN");
  assert.ok(
    !statements.some((s) => s.toUpperCase() === "COMMIT"),
    "rls_check.sql must never COMMIT",
  );
  const rollbackIndex = statements.findIndex((s) => s.toUpperCase() === "ROLLBACK");
  assert.ok(rollbackIndex > 0, "rls_check.sql must ROLLBACK");
  assert.equal(
    rollbackIndex,
    statements.length - 2,
    "rls_check.sql must finish with ROLLBACK followed by one read-only summary SELECT",
  );
  assert.match(statements.at(-1), /^SELECT\b/i);

  const roleSwitches = statements.filter((s) =>
    /^SET LOCAL ROLE authenticated$/i.test(s),
  );
  assert.equal(roleSwitches.length, 3, "expected 3 role switches (A -> B -> A)");

  const claimSets = statements.filter((s) =>
    /^SELECT set_config\('request\.jwt\.claims',/i.test(normalizeSqlTokenSpacing(s)),
  );
  assert.equal(claimSets.length, 3, "expected 3 transaction-local JWT claim sets");

  assert.ok(
    statements.some((s) =>
      /^SET LOCAL storage\.allow_delete_query = 'true'$/i.test(s),
    ),
    "expected transaction-local storage.allow_delete_query guard toggle",
  );

  assert.doesNotMatch(
    rlsCheckSql,
    /pg_catalog\.(greatest|least|coalesce|nullif)\s*\(/i,
    "rls_check.sql must not schema-qualify SQL keywords",
  );

  // A-03: policy inventory preflight inspects pg_catalog.pg_policies before role switches
  assert.match(rlsCheckSql, /FROM pg_catalog\.pg_policies\b/i);
  // R2-A-01/02: any storage.objects policy outside the migration's four stops the check (no text parsing).
  const storageInventory = rlsCheckSql.match(/FOR v_pol IN\s+SELECT[\s\S]*?END LOOP;\s*IF v_other_storage_list <> '' THEN\s*RAISE EXCEPTION 'FAIL \[prereq_policy_inventory\]:[^']*did not create/i);
  assert.ok(storageInventory, "storage.objects outside-policy inventory must raise FAIL on any non-migration policy");
  assert.match(storageInventory[0], /schemaname = 'storage'[\s\S]*tablename = 'objects'[\s\S]*<> ALL/i);
  // R3-A-01: the inventory WHERE must be exactly schema + table + the four migration names (no cmd/role/permissive filter).
  const invWhere = storageInventory[0].match(/WHERE([\s\S]*?)ORDER BY/i);
  assert.ok(invWhere, "storage inventory query must have WHERE ... ORDER BY");
  assert.equal(
    invWhere[1].replace(/\s+/g, " ").trim(),
    "p.schemaname = 'storage' AND p.tablename = 'objects' AND p.policyname::text <> ALL (ARRAY[ 'attachments_objects_select_own', 'attachments_objects_insert_own', 'attachments_objects_update_own', 'attachments_objects_delete_own' ])",
    "storage inventory must not narrow by command, role or permissiveness",
  );
  // Round 4 (Opus): pin FROM, the loop head, and forbid skipping/limiting rows.
  assert.match(storageInventory[0], /FROM pg_catalog\.pg_policies p\s+WHERE/i);
  assert.match(storageInventory[0], /ORDER BY p\.policyname\s+LOOP\s+v_pol_summary :=/i);
  assert.doesNotMatch(storageInventory[0], /\b(CONTINUE|EXIT|LIMIT|OFFSET|FETCH)\b/i);
  assert.doesNotMatch(rlsCheckSql, /RAISE NOTICE 'REVIEW \[prereq_policy_inventory\]/i, "outside storage policies must stop, not just be listed");
  // R2-A-03: storage tables must not be in supabase_realtime (Storage keeps DELETE).
  assert.match(rlsCheckSql, /pubname = 'supabase_realtime'\s+AND schemaname = 'storage'[\s\S]{0,120}IF v_pub_count <> 0 THEN\s*RAISE EXCEPTION 'FAIL \[prereq_realtime_publication\]/i);
  assert.match(rlsCheckSql, /has_any_column_privilege\('anon'/i);
  // R2-O-02: assert the specific inventory parts, not just keywords.
  assert.match(rlsCheckSql, /<> ALL \(ARRAY\[\s*'projects_select_own'/i);
  assert.match(rlsCheckSql, /<> ALL \(ARRAY\[\s*'tasks_select_own'/i);
  assert.match(rlsCheckSql, /IF v_policy_count <> 4 THEN\s*RAISE EXCEPTION 'FAIL \[prereq_policy_inventory\]/i);
  assert.match(rlsCheckSql, /server_version_num[\s\S]{0,200}>= 170000[\s\S]{0,600}'MAINTAIN'/i);

  // Verify every emitted PASS notice matches the final summary SELECT 1-to-1
  const emitted = [...rlsCheckSql.matchAll(/RAISE NOTICE 'PASS \[([a-z0-9_]+)\]/g)].map(
    (m) => m[1],
  );
  const summary = [...statements.at(-1).matchAll(/'PASS \[([a-z0-9_]+)\]'/g)].map(
    (m) => m[1],
  );
  assert.equal(emitted.length, 33);
  assert.deepEqual(summary, emitted);
  assert.ok(emitted.includes("prereq_policy_inventory"));
  assert.ok(emitted.includes("b_projects_delete_a_denied"));
  assert.ok(emitted.includes("b_tasks_delete_a_denied"));
  assert.ok(emitted.includes("a_projects_delete_denied"));
  assert.ok(emitted.includes("a_tasks_delete_denied"));
  assert.ok(emitted.includes("a_storage_own_delete"));
});

function verifyPullFunctionsContract(sql) {
  const statements = splitStatements(sql);
  assert.ok(statements.length > 0, "002 migration must contain SQL statements");
  assert.equal(statements[0].toUpperCase(), "BEGIN", "002 migration must start with BEGIN;");
  assert.equal(
    statements.at(-1).toUpperCase(),
    "COMMIT",
    "002 migration must end with COMMIT;",
  );
  assert.doesNotMatch(
    stripSqlComments(sql),
    /pg_catalog\.(greatest|least|coalesce|nullif)\s*\(/i,
    "002 migration must never schema-qualify SQL keywords",
  );

  for (const [fnName, table] of [
    ["public.ledger_pull_projects", "public.projects"],
    ["public.ledger_pull_tasks", "public.tasks"],
  ]) {
    const fnEsc = fnName.replace(".", "\\.");
    const tblEsc = table.replace(".", "\\.");
    const fnStmt = statements.find((s) =>
      new RegExp(
        `^CREATE OR REPLACE FUNCTION ${fnEsc}\\s*\\(\\s*after_ts timestamptz,\\s*after_id text,\\s*lim integer\\s*\\)`,
        "i",
      ).test(normalizeSqlTokenSpacing(s)),
    );
    assert.ok(fnStmt, `missing CREATE OR REPLACE FUNCTION ${fnName}(after_ts timestamptz, after_id text, lim integer)`);

    const norm = normalizeSqlTokenSpacing(fnStmt);
    assert.match(
      norm,
      new RegExp(`\\bRETURNS SETOF ${tblEsc}\\b`, "i"),
      `${fnName} must RETURNS SETOF ${table}`,
    );
    assert.match(norm, /\bLANGUAGE sql\b/i, `${fnName} must be LANGUAGE sql`);
    assert.match(norm, /\bSTABLE\b/i, `${fnName} must be STABLE`);
    assert.match(norm, /\bSECURITY INVOKER\b/i, `${fnName} must be SECURITY INVOKER`);
    assert.doesNotMatch(norm, /\bSECURITY DEFINER\b/i, `${fnName} must not be SECURITY DEFINER`);
    assert.match(norm, /\bSET search_path\s*=\s*''/i, `${fnName} must SET search_path = ''`);

    const bodyMatch = norm.match(/\bAS\s+\$([A-Za-z_][A-Za-z0-9_]*)?\$([\s\S]+)\$\1\$$/i);
    assert.ok(bodyMatch, `${fnName} must have a dollar-quoted SQL body`);
    const body = bodyMatch[2];

    assert.match(
      body,
      new RegExp(`\\bFROM ${tblEsc}\\b`, "i"),
      `${fnName} body must query ${table} explicitly`,
    );

    const whereMatch = body.match(/\bWHERE\s+([\s\S]+?)\bORDER BY\b/i);
    assert.ok(whereMatch, `${fnName} body must have WHERE ... ORDER BY`);
    const whereClause = whereMatch[1];
    assert.match(whereClause, /\bafter_ts IS NULL\b/i, `${fnName} WHERE must handle after_ts IS NULL`);
    assert.match(whereClause, /\bupdated_at\s*>\s*after_ts\b/i, `${fnName} WHERE must filter updated_at > after_ts`);
    assert.match(
      whereClause,
      /\bupdated_at\s*=\s*after_ts\s+AND\s+(?:[a-z_]+\.)?id\s+COLLATE\s+"C"\s*>\s*(?:after_id|COALESCE\(after_id,\s*''\))\s+COLLATE\s+"C"/i,
      `${fnName} WHERE must break ties with COLLATE "C" on both sides of id > after_id`,
    );

    const orderMatch = body.match(/\bORDER BY\s+([\s\S]+?)\bLIMIT\b/i);
    assert.ok(orderMatch, `${fnName} body must have ORDER BY ... LIMIT`);
    const orderClause = orderMatch[1];
    assert.match(
      orderClause,
      /^(?:[a-z_]+\.)?updated_at(?:\s+ASC)?,\s*(?:[a-z_]+\.)?id\s+COLLATE\s+"C"(?:\s+ASC)?\s*$/i,
      `${fnName} ORDER BY must sort by updated_at, id COLLATE "C"`,
    );

    const limitMatch = body.match(/\bLIMIT\s+([\s\S]+?);?\s*$/i);
    assert.ok(limitMatch, `${fnName} body must have LIMIT`);
    const limitExpr = limitMatch[1].trim();
    assert.match(
      limitExpr,
      /^(?:LEAST\(\s*GREATEST\(\s*(?:lim|COALESCE\(lim,\s*\d+\))\s*,\s*1\s*\)\s*,\s*1000\s*\)|GREATEST\(\s*LEAST\(\s*(?:lim|COALESCE\(lim,\s*\d+\))\s*,\s*1000\s*\)\s*,\s*1\s*\))$/i,
      `${fnName} LIMIT must clamp lim to 1..1000`,
    );

    const revokeIdx = statements.findIndex((s) =>
      new RegExp(
        `^REVOKE ALL ON FUNCTION ${fnEsc}\\(timestamptz, text, integer\\) FROM PUBLIC, anon(?:, authenticated)?$`,
        "i",
      ).test(normalizeSqlTokenSpacing(s)),
    );
    const grantIdx = statements.findIndex((s) =>
      new RegExp(
        `^GRANT EXECUTE ON FUNCTION ${fnEsc}\\(timestamptz, text, integer\\) TO authenticated$`,
        "i",
      ).test(normalizeSqlTokenSpacing(s)),
    );
    assert.ok(revokeIdx !== -1, `missing REVOKE ALL on ${fnName}`);
    assert.ok(grantIdx !== -1, `missing GRANT EXECUTE TO authenticated on ${fnName}`);
    assert.ok(revokeIdx < grantIdx, `REVOKE must precede GRANT on ${fnName}`);
    assert.ok(
      !statements.some((s) =>
        new RegExp(`^GRANT\\b.*\\b${fnEsc}\\b.*\\bTO\\b.*\\b(anon|PUBLIC)\\b`, "i").test(s),
      ),
      `${fnName} must never grant EXECUTE to anon or PUBLIC`,
    );
  }
}

describe("002_pull_functions.sql & pull_check.sql", () => {
  test("002_pull_functions.sql satisfies invoker, search_path, COLLATE C, clamp, and grant rules", () => {
    verifyPullFunctionsContract(pullFunctionsSql);
  });

  test("002 static checks reject SECURITY DEFINER, missing search_path, missing COLLATE C, bad grants, bad clamp, or pg_catalog SQL keywords", () => {
    const cases = [
      [
        "SECURITY DEFINER instead of INVOKER",
        /SECURITY INVOKER/,
        pullFunctionsSql.replace("SECURITY INVOKER", "SECURITY DEFINER"),
      ],
      [
        "non-empty search_path",
        /SET search_path = ''/,
        pullFunctionsSql.replace("SET search_path = ''", "SET search_path = public"),
      ],
      [
        "missing COLLATE C in WHERE",
        /WHERE must break ties with COLLATE "C"/,
        pullFunctionsSql.replace(
          'p.id COLLATE "C" > COALESCE(after_id, \'\') COLLATE "C"',
          "p.id > COALESCE(after_id, '')",
        ),
      ],
      [
        "missing COLLATE C in ORDER BY",
        /ORDER BY must sort by updated_at, id COLLATE "C"/,
        pullFunctionsSql.replace('ORDER BY t.updated_at ASC, t.id COLLATE "C" ASC', "ORDER BY t.updated_at ASC, t.id ASC"),
      ],
      [
        "missing lim clamp",
        /LIMIT must clamp lim to 1\.\.1000/,
        pullFunctionsSql.replace("LIMIT LEAST(GREATEST(COALESCE(lim, 100), 1), 1000);", "LIMIT lim;"),
      ],
      [
        "missing REVOKE ALL",
        /missing REVOKE ALL on public\.ledger_pull_projects/,
        pullFunctionsSql.replace(
          "REVOKE ALL ON FUNCTION public.ledger_pull_projects(timestamptz, text, integer) FROM PUBLIC, anon, authenticated;",
          "",
        ),
      ],
      [
        "granting EXECUTE to anon",
        /never grant EXECUTE to anon or PUBLIC/,
        `${pullFunctionsSql.replace(
          "COMMIT;",
          "GRANT EXECUTE ON FUNCTION public.ledger_pull_tasks(timestamptz, text, integer) TO anon;\nCOMMIT;",
        )}`,
      ],
      [
        "schema-qualified pg_catalog.greatest",
        /never schema-qualify SQL keywords/,
        pullFunctionsSql.replace("GREATEST(", "pg_catalog.greatest("),
      ],
    ];

    for (const [label, expectedError, mutated] of cases) {
      assert.notEqual(mutated, pullFunctionsSql, `mutation "${label}" must alter the SQL`);
      assert.throws(
        () => verifyPullFunctionsContract(mutated),
        expectedError,
        `expected 002 static check to reject: ${label}`,
      );
    }
  });

  test("pull_check.sql is rollback-only, checks B isolation and bytewise lim=1 tie paging, and aligns PASS notices with summary", () => {
    const statements = splitStatements(pullCheckSql);
    assert.equal(statements[0].toUpperCase(), "BEGIN");
    assert.ok(
      !statements.some((s) => s.toUpperCase() === "COMMIT"),
      "pull_check.sql must never COMMIT",
    );
    const rollbackIndex = statements.findIndex((s) => s.toUpperCase() === "ROLLBACK");
    assert.ok(rollbackIndex > 0, "pull_check.sql must ROLLBACK");
    assert.equal(
      rollbackIndex,
      statements.length - 2,
      "pull_check.sql must finish with ROLLBACK followed by one read-only summary SELECT",
    );
    assert.match(statements.at(-1), /^SELECT\b/i);
    assert.doesNotMatch(
      stripSqlComments(pullCheckSql),
      /pg_catalog\.(greatest|least|coalesce|nullif)\s*\(/i,
      "pull_check.sql must not schema-qualify SQL keywords",
    );

    const roleSwitches = statements.filter((s) => /^SET LOCAL ROLE authenticated$/i.test(s));
    assert.equal(roleSwitches.length, 2, "expected 2 role switches (user A -> user B)");

    // Checks bytewise tie IDs and lim = 1 paging on both functions
    for (const id of ["a-b", "aB", "a_b", "ab"]) {
      assert.ok(pullCheckSql.includes(`'${id}'`), `pull_check.sql must include tie ID ${id}`);
    }
    assert.match(pullCheckSql, /public\.ledger_pull_projects\([^)]*,\s*1\)/);
    assert.match(pullCheckSql, /public\.ledger_pull_tasks\([^)]*,\s*1\)/);

    const emitted = [...pullCheckSql.matchAll(/RAISE NOTICE 'PASS \[([a-z0-9_]+)\]/g)].map(
      (m) => m[1],
    );
    const summary = [...statements.at(-1).matchAll(/'PASS \[([a-z0-9_]+)\]'/g)].map(
      (m) => m[1],
    );
    assert.equal(emitted.length, 6);
    assert.deepEqual(summary, emitted);
    assert.ok(emitted.includes("a_projects_bytewise_tie_paging"));
    assert.ok(emitted.includes("a_tasks_bytewise_tie_paging"));
    assert.ok(emitted.includes("b_pull_isolation"));
  });
});
