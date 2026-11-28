/**
 * Static security regression checks (no secrets printed).
 */
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import {
  hashSessionToken,
  clampPasswordInput,
  PASSWORD_MAX_LEN,
  validateRegisterInput,
} from "../lib/auth.mjs";
import { sanitizeDbError, validateChatId } from "../lib/db.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures.push(name);
    console.error(`FAIL  ${name}: ${err.message}`);
  }
}

await check("session tokens hashed with sha256", () => {
  const token = "a".repeat(64);
  const h = hashSessionToken(token);
  assert.equal(h.length, 64);
  assert.equal(h, createHash("sha256").update(token, "utf8").digest("hex"));
  assert.notEqual(h, token);
});

await check("password length capped on login helper", () => {
  assert.equal(clampPasswordInput("short"), "short");
  assert.equal(clampPasswordInput("x".repeat(PASSWORD_MAX_LEN + 1)), null);
  assert.equal(validateRegisterInput({
    email: "a@b.co",
    password: "x".repeat(PASSWORD_MAX_LEN + 1),
    name: "A",
  }).ok, false);
});

await check("chat id allowlist", () => {
  assert.ok(validateChatId("c_abc123xyz"));
  assert.equal(validateChatId("../etc/passwd"), null);
  assert.equal(validateChatId("a".repeat(100)), null);
  assert.equal(validateChatId("id with spaces"), null);
});

await check("sanitizeDbError redacts connection strings", () => {
  const s = sanitizeDbError(
    new Error("connect to postgres://mainchat:SuperSecret@db:5432/mainchat failed")
  );
  assert.match(s, /postgres:\/\/\*\*\*/);
  assert.doesNotMatch(s, /SuperSecret/);
});

await check("server wires security controls", () => {
  const s = readFileSync(join(root, "server.mjs"), "utf8");
  assert.match(s, /Content-Security-Policy/);
  assert.match(s, /enforceSameOrigin/);
  assert.match(s, /hashSessionToken|createSession/);
  assert.match(s, /clampPasswordInput/);
  assert.match(s, /MAX_AUTH_BODY_BYTES/);
  assert.match(s, /UI_ROOT/);
  assert.match(s, /isAllowedImageUrl/);
  assert.match(s, /validateChatId/);
  assert.match(s, /rootWithSep/);
});

await check("db stores hashed sessions", () => {
  const db = readFileSync(join(root, "lib/db.mjs"), "utf8");
  assert.match(db, /hashSessionToken\(token\)/);
  assert.match(db, /length\(token\) <> 64/);
  assert.match(db, /sanitizeDbError/);
});

await check("sync-db-password uses psql vars", () => {
  const sh = readFileSync(join(root, "scripts/sync-db-password.sh"), "utf8");
  assert.match(sh, /:'pw'/);
  assert.doesNotMatch(sh, /PASSWORD '\$\{POSTGRES_PASSWORD\}'/);
});

await check(".env is gitignored", () => {
  const gi = readFileSync(join(root, ".gitignore"), "utf8");
  assert.match(gi, /^\.env$/m);
  assert.match(gi, /^\.env\.\*$/m);
  assert.ok(existsSync(join(root, ".dockerignore")));
  const di = readFileSync(join(root, ".dockerignore"), "utf8");
  assert.match(di, /^\.env$/m);
});

await check("Dockerfile does not COPY .env", () => {
  const df = readFileSync(join(root, "Dockerfile"), "utf8");
  assert.doesNotMatch(df, /COPY \.env/);
});

if (failures.length) {
  console.error(`\n${failures.length} failed: ${failures.join(", ")}`);
  process.exit(1);
}
console.log("\nALL_PASS");
