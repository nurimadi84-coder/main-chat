/**
 * Ensure production-related keys exist in .env.
 * Never prints secret values.
 *
 *   node scripts/ensure-env.mjs
 */
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const envPath = join(root, ".env");
const examplePath = join(root, ".env.example");

if (!existsSync(envPath)) {
  if (!existsSync(examplePath)) {
    console.error("Missing .env and .env.example");
    process.exit(1);
  }
  writeFileSync(envPath, readFileSync(examplePath, "utf8"), { mode: 0o600 });
  console.log("Created .env from .env.example");
}

let text = readFileSync(envPath, "utf8");
const originals = text;

function get(key) {
  const m = text.match(new RegExp(`^${key}=(.*)$`, "m"));
  if (!m) return null;
  return m[1].replace(/^["']|["']$/g, "").trim();
}

function set(key, value) {
  const line = `${key}=${value}`;
  if (new RegExp(`^${key}=`, "m").test(text)) {
    text = text.replace(new RegExp(`^${key}=.*$`, "m"), line);
  } else {
    if (!text.endsWith("\n")) text += "\n";
    text += `${line}\n`;
  }
}

const added = [];
const weak = /^(mainchat|password|change-me|secret|123456)?$/i;

let password = get("POSTGRES_PASSWORD");
if (!password || weak.test(password)) {
  password = randomBytes(24).toString("base64url");
  set("POSTGRES_PASSWORD", password);
  added.push("POSTGRES_PASSWORD");
}

if (!get("POSTGRES_USER")) {
  set("POSTGRES_USER", "mainchat");
  added.push("POSTGRES_USER");
}
if (!get("POSTGRES_DB")) {
  set("POSTGRES_DB", "mainchat");
  added.push("POSTGRES_DB");
}

const user = get("POSTGRES_USER") || "mainchat";
const db = get("POSTGRES_DB") || "mainchat";
const localUrl = `postgres://${user}:${password}@127.0.0.1:5432/${db}`;
const currentUrl = get("DATABASE_URL") || "";
if (
  !currentUrl ||
  /mainchat:mainchat@/.test(currentUrl) ||
  added.includes("POSTGRES_PASSWORD")
) {
  set("DATABASE_URL", localUrl);
  added.push("DATABASE_URL");
}

const defaults = {
  ALLOW_REGISTER: "first",
  TRUST_PROXY: "0",
  COOKIE_SECURE: "0",
  SESSION_DAYS: "30",
  CRITIC_MODE: "facts",
  WORKERS: "2",
  CHAT_CONCURRENCY: "30",
  CHAT_QUEUE: "60",
  CHAT_QUEUE_WAIT_MS: "15000",
  CHAT_HISTORY_LIMIT: "24",
  PG_POOL_MAX: "40",
};

for (const [k, v] of Object.entries(defaults)) {
  if (get(k) == null) {
    set(k, v);
    added.push(k);
  }
}

if (text !== originals) {
  writeFileSync(envPath, text, { mode: 0o600 });
  console.log(`Updated .env (${[...new Set(added)].join(", ")})`);
  console.log("Secrets were written but not printed. Open .env locally to copy POSTGRES_PASSWORD if needed.");
} else {
  console.log(".env already has required keys");
}
