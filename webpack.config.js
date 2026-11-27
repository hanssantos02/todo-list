import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import HtmlWebpackPlugin from "html-webpack-plugin";
import webpack from "webpack";

const directory = path.dirname(fileURLToPath(import.meta.url));
const defaultEnvFilePath = path.resolve(directory, ".env");

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const PUBLISHABLE_KEY_RE = /^sb_publishable_[A-Za-z0-9_-]+$/;
// Bare origin only: https://<multi-label DNS host>, optional explicit default
// HTTPS port (:443), and optional single trailing slash. Rejects paths
// (including dot-segments that URL parsing would normalize away), queries,
// fragments, backslashes, credentials, and non-443 ports. Serializes the
// canonical `new URL(value).origin`, never the raw input.
const BARE_ORIGIN_URL_RE =
  /^https:\/\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+)(?::443)?\/?$/i;
const CONTROL_OR_SPACE_RE = /[\s\x00-\x1f\x7f]/;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function validateProjectUrl(value) {
  if (CONTROL_OR_SPACE_RE.test(value)) {
    throw new Error("Invalid SUPABASE_URL: expected an HTTPS project URL.");
  }
  if (/^https?:\/\/[^/?#\\]*@/i.test(value)) {
    throw new Error(
      "Invalid SUPABASE_URL: embedded credentials are not allowed.",
    );
  }
  if (!BARE_ORIGIN_URL_RE.test(value)) {
    throw new Error("Invalid SUPABASE_URL: expected an HTTPS project URL.");
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Invalid SUPABASE_URL: expected an HTTPS project URL.");
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      "Invalid SUPABASE_URL: embedded credentials are not allowed.",
    );
  }
  const hostParts = parsed.hostname.split(".");
  if (
    parsed.protocol !== "https:" ||
    parsed.port !== "" ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== "/" ||
    hostParts.length < 2 ||
    hostParts.some((part) => !part) ||
    parsed.origin !== `https://${parsed.hostname}`
  ) {
    throw new Error("Invalid SUPABASE_URL: expected an HTTPS project URL.");
  }
  return parsed.origin;
}

function decodeBase64UrlJsonObject(segment) {
  if (!BASE64URL_RE.test(segment) || segment.length % 4 === 1) return null;
  try {
    const text = utf8Decoder.decode(Buffer.from(segment, "base64url"));
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function validateAnonKey(value) {
  if (
    CONTROL_OR_SPACE_RE.test(value) ||
    value.includes(",") ||
    /sb_secret_/i.test(value) ||
    // R2-O-05: count real key prefixes only; a random suffix may contain "sb_".
    (value.match(/sb_(publishable|secret)_/gi)?.length ?? 0) > 1
  ) {
    throw new Error(
      "Invalid SUPABASE_ANON_KEY: expected a Supabase publishable key or legacy anon JWT.",
    );
  }
  if (PUBLISHABLE_KEY_RE.test(value)) return;

  if (/sb_publishable_/i.test(value)) {
    throw new Error(
      "Invalid SUPABASE_ANON_KEY: expected a Supabase publishable key or legacy anon JWT.",
    );
  }

  const parts = value.split(".");
  if (
    parts.length === 3 &&
    parts.every((part) => BASE64URL_RE.test(part) && part.length % 4 !== 1)
  ) {
    const header = decodeBase64UrlJsonObject(parts[0]);
    const payload = decodeBase64UrlJsonObject(parts[1]);
    if (header && payload) {
      if (payload.role === "anon") return;
      throw new Error(
        "Invalid SUPABASE_ANON_KEY: privileged or non-anon JWT role is not allowed in browser builds.",
      );
    }
  }

  throw new Error(
    "Invalid SUPABASE_ANON_KEY: expected a Supabase publishable key or legacy anon JWT.",
  );
}

function loadDotenv({ envText, readEnvFile, envFilePath }) {
  if (envText !== undefined) {
    return parseEnv(String(envText));
  }
  const reader = readEnvFile ?? ((filePath) => fs.readFileSync(filePath, "utf8"));
  try {
    const text = reader(envFilePath);
    return parseEnv(typeof text === "string" ? text : "");
  } catch (err) {
    if (err && err.code === "ENOENT") return {};
    const code = typeof err?.code === "string" ? err.code : "I/O error";
    const wrapped = new Error(`Failed to read .env configuration (${code}).`);
    if (typeof err?.code === "string") wrapped.code = err.code;
    throw wrapped;
  }
}

export function resolveSyncConfig({
  env = process.env,
  envText,
  readEnvFile,
  envFilePath = defaultEnvFilePath,
} = {}) {
  const source = env ?? {};
  const hasEnvUrl =
    Object.hasOwn(source, "SUPABASE_URL") && source.SUPABASE_URL !== undefined;
  const hasEnvKey =
    Object.hasOwn(source, "SUPABASE_ANON_KEY") &&
    source.SUPABASE_ANON_KEY !== undefined;

  let fileValues = null;
  if (!hasEnvUrl || !hasEnvKey) {
    fileValues = loadDotenv({ envText, readEnvFile, envFilePath });
  }

  const rawUrl = hasEnvUrl ? source.SUPABASE_URL : fileValues?.SUPABASE_URL;
  const rawKey = hasEnvKey
    ? source.SUPABASE_ANON_KEY
    : fileValues?.SUPABASE_ANON_KEY;

  const url = typeof rawUrl === "string" ? rawUrl.trim() : "";
  const anonKey = typeof rawKey === "string" ? rawKey.trim() : "";

  if (!url || !anonKey) return null;

  const origin = validateProjectUrl(url);
  validateAnonKey(anonKey);
  return { url: origin, anonKey };
}

export function createWebpackConfig({
  mode = "development",
  env = process.env,
  envText,
  readEnvFile,
  envFilePath = defaultEnvFilePath,
} = {}) {
  const syncConfig = resolveSyncConfig({
    env,
    envText,
    readEnvFile,
    envFilePath,
  });
  return {
    mode: mode || "development",
    entry: "./src/index.js",
    output: {
      filename: "main.js",
      chunkFilename: "[name].[contenthash:8].js",
      publicPath: "auto",
      path: path.resolve(directory, "dist"),
      clean: true,
    },
    devtool: mode === "production" ? false : "eval-source-map",
    devServer: { static: "./dist", host: "127.0.0.1" },
    plugins: [
      new HtmlWebpackPlugin({ template: "./src/template.html" }),
      new webpack.DefinePlugin({
        __LEDGER_SYNC_CONFIG__: JSON.stringify(syncConfig),
      }),
    ],
    module: { rules: [{ test: /\.css$/i, use: ["style-loader", "css-loader"] }] },
  };
}

export default (_env, argv = {}) =>
  createWebpackConfig({ mode: argv?.mode || "development" });
