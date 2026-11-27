import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import webpack from "webpack";
import { syncConfig } from "../src/config.js";
import { createWebpackConfig, resolveSyncConfig } from "../webpack.config.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SYNTHETIC_URL = "https://demo-project.supabase.test";
const SYNTHETIC_PUBLISHABLE_KEY = "sb_publishable_synthetic_fixture_0123456789";

function makeSyntheticJwt(payload, header = { alg: "HS256", typ: "JWT" }) {
  const encode = (obj) =>
    Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  return `${encode(header)}.${encode(payload)}.synthetic_sig_value`;
}

const SYNTHETIC_ANON_JWT = makeSyntheticJwt({
  iss: "supabase",
  ref: "demoproject",
  role: "anon",
  iat: 1700000000,
  exp: 2000000000,
});

function getDefinePlugin(config) {
  const plugin = config.plugins.find(
    (item) => item instanceof webpack.DefinePlugin,
  );
  assert.ok(plugin, "expected webpack.DefinePlugin in plugins");
  return plugin;
}

function cloneCrossRealmValue(value) {
  if (value === null) return null;
  assert.equal(typeof value, "object");
  assert.equal(Array.isArray(value), false);
  return { ...value };
}

function evaluateDefineLiteral(literal) {
  assert.equal(typeof literal, "string");
  return cloneCrossRealmValue(vm.runInNewContext(`(${literal})`));
}

async function compileFixtureBundle({ env, envText, readEnvFile }) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-f005a-"));
  try {
    const entryPath = path.join(tempDir, "entry.js");
    const configImport = JSON.stringify(
      path.join(repoRoot, "src", "config.js"),
    );
    fs.writeFileSync(
      entryPath,
      `import { syncConfig } from ${configImport};\nglobalThis.__RESULT__ = syncConfig();\n`,
      "utf8",
    );

    const baseConfig = createWebpackConfig({
      mode: "production",
      env,
      envText,
      readEnvFile,
    });
    const definePlugin = getDefinePlugin(baseConfig);

    const compiler = webpack({
      mode: "production",
      entry: entryPath,
      output: {
        filename: "bundle.js",
        path: path.join(tempDir, "out"),
      },
      devtool: false,
      plugins: [definePlugin],
    });

    const stats = await new Promise((resolve, reject) => {
      compiler.run((err, result) => {
        compiler.close((closeErr) => {
          if (err) reject(err);
          else if (closeErr) reject(closeErr);
          else resolve(result);
        });
      });
    });

    assert.equal(stats.hasErrors(), false, stats.toString("errors-only"));
    assert.equal(stats.hasWarnings(), false, stats.toString("errors-warnings"));

    const bundleCode = fs.readFileSync(
      path.join(tempDir, "out", "bundle.js"),
      "utf8",
    );
    const sandbox = {};
    vm.runInNewContext(bundleCode, sandbox);
    return { result: cloneCrossRealmValue(sandbox.__RESULT__), bundleCode };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

test(".env.example defines exactly two empty Supabase assignments", () => {
  const example = fs.readFileSync(path.join(repoRoot, ".env.example"), "utf8");
  const lines = example.trimEnd().split(/\r?\n/);
  assert.deepEqual(lines, ["SUPABASE_URL=", "SUPABASE_ANON_KEY="]);
});

test("direct Node ESM import of src/config.js returns null without error", () => {
  assert.equal(syncConfig(), null);
});

test("resolveSyncConfig handles per-field precedence, blank overrides, dotenv syntax, and ENOENT/IO errors", () => {
  // Both fields present in process env -> dotenv reader is never called
  let readCalls = 0;
  const resolvedBoth = resolveSyncConfig({
    env: {
      SUPABASE_URL: `  ${SYNTHETIC_URL}  `,
      SUPABASE_ANON_KEY: `  ${SYNTHETIC_PUBLISHABLE_KEY}  `,
    },
    readEnvFile: () => {
      readCalls += 1;
      return "";
    },
  });
  assert.equal(readCalls, 0);
  assert.deepEqual(resolvedBoth, {
    url: SYNTHETIC_URL,
    anonKey: SYNTHETIC_PUBLISHABLE_KEY,
  });

  // Trailing slash and explicit default HTTPS port (:443) are accepted and normalized to origin
  assert.deepEqual(
    resolveSyncConfig({
      env: {
        SUPABASE_URL: `${SYNTHETIC_URL}/`,
        SUPABASE_ANON_KEY: SYNTHETIC_PUBLISHABLE_KEY,
      },
      envText: "",
    }),
    { url: SYNTHETIC_URL, anonKey: SYNTHETIC_PUBLISHABLE_KEY },
  );
  assert.deepEqual(
    resolveSyncConfig({
      env: {
        SUPABASE_URL: `${SYNTHETIC_URL}:443`,
        SUPABASE_ANON_KEY: SYNTHETIC_PUBLISHABLE_KEY,
      },
      envText: "",
    }),
    { url: SYNTHETIC_URL, anonKey: SYNTHETIC_PUBLISHABLE_KEY },
  );
  assert.deepEqual(
    resolveSyncConfig({
      env: {
        SUPABASE_URL: "HTTPS://Demo-Project.Supabase.Test:443/",
        SUPABASE_ANON_KEY: SYNTHETIC_PUBLISHABLE_KEY,
      },
      envText: "",
    }),
    { url: SYNTHETIC_URL, anonKey: SYNTHETIC_PUBLISHABLE_KEY },
  );

  // Per-field precedence: process URL wins over dotenv URL, dotenv fills missing key
  const dotenvText = [
    "# leading comment",
    'SUPABASE_URL="https://from-dotenv.supabase.test" # inline comment',
    `SUPABASE_ANON_KEY='${SYNTHETIC_PUBLISHABLE_KEY}'`,
    "UNRELATED_SECRET=must-not-leak",
    "",
  ].join("\r\n");

  assert.deepEqual(
    resolveSyncConfig({
      env: { SUPABASE_URL: SYNTHETIC_URL },
      envText: dotenvText,
    }),
    { url: SYNTHETIC_URL, anonKey: SYNTHETIC_PUBLISHABLE_KEY },
  );

  // Per-field precedence: process key wins over dotenv key, dotenv fills missing URL (CRLF + quotes + comments + whitespace)
  assert.deepEqual(
    resolveSyncConfig({
      env: { SUPABASE_ANON_KEY: SYNTHETIC_ANON_JWT },
      envText: `# comment\r\nSUPABASE_URL="  ${SYNTHETIC_URL}  "\r\nSUPABASE_ANON_KEY="sb_publishable_overridden"\r\n`,
    }),
    { url: SYNTHETIC_URL, anonKey: SYNTHETIC_ANON_JWT },
  );

  // Explicit blank override in process env disables sync even when dotenv has valid values
  assert.equal(
    resolveSyncConfig({
      env: { SUPABASE_URL: "" },
      envText: dotenvText,
    }),
    null,
  );
  assert.equal(
    resolveSyncConfig({
      env: { SUPABASE_ANON_KEY: "   " },
      envText: dotenvText,
    }),
    null,
  );

  // Both explicitly blank -> returns null and never reads dotenv file
  let blankReadCalls = 0;
  assert.equal(
    resolveSyncConfig({
      env: { SUPABASE_URL: "", SUPABASE_ANON_KEY: "" },
      readEnvFile: () => {
        blankReadCalls += 1;
        return dotenvText;
      },
    }),
    null,
  );
  assert.equal(blankReadCalls, 0);

  // Missing half -> null (no error even if other half is invalid)
  assert.equal(
    resolveSyncConfig({ env: { SUPABASE_URL: "http://incomplete.test" }, envText: "" }),
    null,
  );
  assert.equal(
    resolveSyncConfig({ env: { SUPABASE_ANON_KEY: "sb_secret_incomplete" }, envText: "" }),
    null,
  );

  // Missing file (ENOENT) treated as empty
  assert.equal(
    resolveSyncConfig({
      env: {},
      readEnvFile: () => {
        const err = new Error("ENOENT: no such file");
        err.code = "ENOENT";
        throw err;
      },
    }),
    null,
  );

  // Genuine I/O error propagates without including sensitive content
  const secretSentinel = "SUPER_SECRET_DOTENV_CONTENT_DO_NOT_ECHO";
  assert.throws(
    () =>
      resolveSyncConfig({
        env: {},
        readEnvFile: () => {
          const err = new Error(`EACCES while reading ${secretSentinel}`);
          err.code = "EACCES";
          throw err;
        },
      }),
    (err) => {
      assert.equal(err.code, "EACCES");
      assert.match(err.message, /EACCES/);
      assert.doesNotMatch(err.message, new RegExp(secretSentinel));
      return true;
    },
  );
});

test("resolveSyncConfig rejects privileged keys and malformed or credential-bearing URLs with value-free errors", () => {
  const serviceRoleJwt = makeSyntheticJwt({ role: "service_role", ref: "demo" });
  const authenticatedJwt = makeSyntheticJwt({ role: "authenticated", ref: "demo" });
  const missingRoleJwt = makeSyntheticJwt({ ref: "demo" });

  const invalidPairs = [
    ["secret key", SYNTHETIC_URL, "sb_secret_sensitive_token_999"],
    ["empty publishable suffix", SYNTHETIC_URL, "sb_publishable_"],
    ["service_role JWT", SYNTHETIC_URL, serviceRoleJwt],
    ["authenticated JWT", SYNTHETIC_URL, authenticatedJwt],
    ["missing role JWT", SYNTHETIC_URL, missingRoleJwt],
    ["two-part token", SYNTHETIC_URL, "eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9"],
    ["empty signature JWT", SYNTHETIC_URL, "eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9."],
    ["invalid JSON payload JWT", SYNTHETIC_URL, "eyJhbGciOiJIUzI1NiJ9.bm90LWpzb24.sig"],
    ["arbitrary key string", SYNTHETIC_URL, "not-a-valid-key-sentinel"],
    ["key with space", SYNTHETIC_URL, "sb_publishable_has space"],
    ["key with tab", SYNTHETIC_URL, "sb_publishable_has\ttab"],
    ["key with newline", SYNTHETIC_URL, "sb_publishable_line1\nsb_publishable_line2"],
    [
      "publishable+secret joined by comma",
      SYNTHETIC_URL,
      "sb_publishable_demo_token,sb_secret_leaked_token_999",
    ],
    [
      "publishable+secret joined by underscore",
      SYNTHETIC_URL,
      "sb_publishable_demo_token_sb_secret_leaked_token_999",
    ],
    [
      "two publishable keys joined by underscore",
      SYNTHETIC_URL,
      "sb_publishable_first_token_sb_publishable_second_token",
    ],
    [
      "publishable with disallowed punctuation",
      SYNTHETIC_URL,
      "sb_publishable_demo.extra",
    ],
    [
      "legacy anon JWT with comma+secret",
      SYNTHETIC_URL,
      `${SYNTHETIC_ANON_JWT},sb_secret_leaked_token_999`,
    ],
    [
      "legacy anon JWT with 4th segment",
      SYNTHETIC_URL,
      `${SYNTHETIC_ANON_JWT}.extra`,
    ],
    [
      "legacy anon JWT with base64 padding",
      SYNTHETIC_URL,
      "eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.sig=",
    ],
    [
      "legacy anon JWT embedding sb_secret_",
      SYNTHETIC_URL,
      `${SYNTHETIC_ANON_JWT}_sb_secret_leaked_token`,
    ],
    ["non-HTTPS URL", "http://demo-project.supabase.test", SYNTHETIC_PUBLISHABLE_KEY],
    [
      "user:pass credential URL",
      "https://user:supersecret@demo-project.supabase.test",
      SYNTHETIC_PUBLISHABLE_KEY,
    ],
    [
      "user-only credential URL",
      "https://secretuser@demo-project.supabase.test",
      SYNTHETIC_PUBLISHABLE_KEY,
    ],
    [
      "empty @ credential URL",
      "https://@demo-project.supabase.test",
      SYNTHETIC_PUBLISHABLE_KEY,
    ],
    ["malformed URL", "not-a-url-sentinel", SYNTHETIC_PUBLISHABLE_KEY],
    ["triple-slash URL", "https:///demo-project.supabase.test", SYNTHETIC_PUBLISHABLE_KEY],
    ["path URL", "https://demo-project.supabase.test/rest/v1", SYNTHETIC_PUBLISHABLE_KEY],
    [
      "dot-segment normalized path URL (A-04)",
      "https://abc.supabase.co/./secret/..",
      SYNTHETIC_PUBLISHABLE_KEY,
    ],
    [
      "parent-traversal normalized path URL (A-04)",
      "https://abc.supabase.co/secret/..",
      SYNTHETIC_PUBLISHABLE_KEY,
    ],
    ["double trailing slash URL", "https://abc.supabase.co//", SYNTHETIC_PUBLISHABLE_KEY],
    ["backslash path URL", "https://abc.supabase.co\\secret", SYNTHETIC_PUBLISHABLE_KEY],
    ["query URL", "https://demo-project.supabase.test?apikey=leak", SYNTHETIC_PUBLISHABLE_KEY],
    ["empty query URL", "https://demo-project.supabase.test/?", SYNTHETIC_PUBLISHABLE_KEY],
    ["fragment URL", "https://demo-project.supabase.test#frag", SYNTHETIC_PUBLISHABLE_KEY],
    ["empty fragment URL", "https://demo-project.supabase.test/#", SYNTHETIC_PUBLISHABLE_KEY],
    ["non-443 port URL", "https://abc.supabase.co:8443", SYNTHETIC_PUBLISHABLE_KEY],
    ["port 80 HTTPS URL", "https://abc.supabase.co:80", SYNTHETIC_PUBLISHABLE_KEY],
    ["empty port URL", "https://abc.supabase.co:", SYNTHETIC_PUBLISHABLE_KEY],
    ["leading-zero port URL", "https://abc.supabase.co:0443", SYNTHETIC_PUBLISHABLE_KEY],
    ["single-label host", "https://localhost", SYNTHETIC_PUBLISHABLE_KEY],
  ];

  for (const [label, badUrl, badKey] of invalidPairs) {
    assert.throws(
      () =>
        resolveSyncConfig({
          env: { SUPABASE_URL: badUrl, SUPABASE_ANON_KEY: badKey },
          envText: "",
        }),
      (err) => {
        assert.ok(err instanceof Error, `${label}: expected Error`);
        assert.ok(
          !err.message.includes(badUrl),
          `${label}: error message must not echo URL`,
        );
        assert.ok(
          !err.message.includes(badKey),
          `${label}: error message must not echo key`,
        );
        assert.ok(
          !/secret/i.test(err.message),
          `${label}: error message must stay value-free (no secret token echo)`,
        );
        return true;
      },
      `expected rejection for ${label}`,
    );
  }
});

test("createWebpackConfig produces DefinePlugin with only __LEDGER_SYNC_CONFIG__ and exact literal", () => {
  const unrelatedEnv = {
    UNRELATED_API_SECRET: "do-not-bundle-me",
    DATABASE_URL: "postgres://user:pass@host/db",
  };

  // Unconfigured
  const unconfigured = createWebpackConfig({
    mode: "production",
    env: { ...unrelatedEnv },
    envText: "",
  });
  const unconfiguredDefine = getDefinePlugin(unconfigured);
  assert.deepEqual(Object.keys(unconfiguredDefine.definitions), [
    "__LEDGER_SYNC_CONFIG__",
  ]);
  assert.equal(
    evaluateDefineLiteral(unconfiguredDefine.definitions.__LEDGER_SYNC_CONFIG__),
    null,
  );

  // Configured with publishable key (trailing slash + explicit :443 serializes validated origin)
  const pubConfig = createWebpackConfig({
    mode: "production",
    env: {
      ...unrelatedEnv,
      SUPABASE_URL: `${SYNTHETIC_URL}:443/`,
      SUPABASE_ANON_KEY: SYNTHETIC_PUBLISHABLE_KEY,
    },
    envText: "",
  });
  const pubDefine = getDefinePlugin(pubConfig);
  assert.deepEqual(Object.keys(pubDefine.definitions), [
    "__LEDGER_SYNC_CONFIG__",
  ]);
  const pubEvaluated = evaluateDefineLiteral(
    pubDefine.definitions.__LEDGER_SYNC_CONFIG__,
  );
  assert.deepEqual(Object.keys(pubEvaluated).sort(), ["anonKey", "url"]);
  assert.deepEqual(pubEvaluated, {
    url: SYNTHETIC_URL,
    anonKey: SYNTHETIC_PUBLISHABLE_KEY,
  });
  assert.equal(pubConfig.output.publicPath, "auto");
  assert.ok(!pubDefine.definitions.__LEDGER_SYNC_CONFIG__.includes(":443"));
  assert.ok(
    !pubDefine.definitions.__LEDGER_SYNC_CONFIG__.includes("do-not-bundle-me"),
  );

  // Configured with legacy anon JWT
  const jwtConfig = createWebpackConfig({
    mode: "production",
    env: {
      ...unrelatedEnv,
      SUPABASE_URL: SYNTHETIC_URL,
      SUPABASE_ANON_KEY: SYNTHETIC_ANON_JWT,
    },
    envText: "",
  });
  const jwtDefine = getDefinePlugin(jwtConfig);
  const jwtEvaluated = evaluateDefineLiteral(
    jwtDefine.definitions.__LEDGER_SYNC_CONFIG__,
  );
  assert.deepEqual(jwtEvaluated, {
    url: SYNTHETIC_URL,
    anonKey: SYNTHETIC_ANON_JWT,
  });
});

test("offline fixture Webpack compilation injects configured and unconfigured values into syncConfig()", async () => {
  const configured = await compileFixtureBundle({
    env: {
      SUPABASE_URL: SYNTHETIC_URL,
      SUPABASE_ANON_KEY: SYNTHETIC_PUBLISHABLE_KEY,
      UNRELATED_SECRET_TOKEN: "should-never-appear-in-bundle",
    },
    envText: "",
  });
  assert.deepEqual(configured.result, {
    url: SYNTHETIC_URL,
    anonKey: SYNTHETIC_PUBLISHABLE_KEY,
  });
  assert.ok(!configured.bundleCode.includes("should-never-appear-in-bundle"));

  const unconfigured = await compileFixtureBundle({
    env: { SUPABASE_URL: "", SUPABASE_ANON_KEY: "" },
    envText: "",
  });
  assert.equal(unconfigured.result, null);
});

test("R2-O-05: a publishable key whose random part contains sb_ is accepted", () => {
  for (const key of ["sb_publishable_abcfSb_xyz123", "sb_publishable_first-sb_extra_token"]) {
    assert.deepEqual(
      resolveSyncConfig({ env: { SUPABASE_URL: SYNTHETIC_URL, SUPABASE_ANON_KEY: key }, readEnvFile: () => "" }),
      { url: SYNTHETIC_URL, anonKey: key },
    );
  }
});
