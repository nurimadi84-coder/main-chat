import {
  createHash,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt);

const COOKIE = "mc_session";
const SESSION_DAYS = Math.max(1, Number(process.env.SESSION_DAYS || 30));
/** Cap password length before scrypt (login + register) to avoid CPU DoS. */
export const PASSWORD_MAX_LEN = 200;

export function sessionCookieName() {
  return COOKIE;
}

export async function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  // Explicit params: N=16384, r=8, p=1, 64-byte key (Node defaults, pinned)
  const hash = (
    await scryptAsync(String(password), salt, 64, {
      N: 16384,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024,
    })
  ).toString("hex");
  return { salt, hash };
}

export async function verifyPassword(password, salt, hash) {
  try {
    const got = await scryptAsync(String(password), String(salt), 64, {
      N: 16384,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024,
    });
    const want = Buffer.from(String(hash), "hex");
    if (got.length !== want.length) return false;
    return timingSafeEqual(got, want);
  } catch {
    return false;
  }
}

export function newSessionToken() {
  return randomBytes(32).toString("hex");
}

/** Store only the hash of the session token in Postgres. */
export function hashSessionToken(token) {
  return createHash("sha256").update(String(token || ""), "utf8").digest("hex");
}

export function sessionExpiryDate() {
  return new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function readSessionToken(req) {
  const cookies = parseCookies(req.headers?.cookie);
  return cookies[COOKIE] || "";
}

export function setSessionCookie(res, token, expiresAt) {
  const maxAge = Math.max(
    0,
    Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000)
  );
  const parts = [
    `${COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (process.env.COOKIE_SECURE === "1" || process.env.COOKIE_SECURE === "true") {
    parts.push("Secure");
  }
  appendSetCookie(res, parts.join("; "));
}

export function clearSessionCookie(res) {
  const parts = [
    `${COOKIE}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (process.env.COOKIE_SECURE === "1" || process.env.COOKIE_SECURE === "true") {
    parts.push("Secure");
  }
  appendSetCookie(res, parts.join("; "));
}

function appendSetCookie(res, value) {
  const prev = res.getHeader("Set-Cookie");
  if (!prev) {
    res.setHeader("Set-Cookie", value);
    return;
  }
  const list = Array.isArray(prev) ? prev.slice() : [String(prev)];
  list.push(value);
  res.setHeader("Set-Cookie", list);
}

export function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

export function validateRegisterInput({ email, password, name }) {
  const e = normalizeEmail(email);
  const p = String(password || "");
  const n = String(name || "").trim().slice(0, 80);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) {
    return { ok: false, message: "Укажите корректный email" };
  }
  if (p.length < 8) {
    return { ok: false, message: "Пароль не короче 8 символов" };
  }
  if (p.length > PASSWORD_MAX_LEN) {
    return { ok: false, message: "Пароль слишком длинный" };
  }
  return { ok: true, email: e, password: p, name: n || e.split("@")[0] };
}

/** Normalize/limit password for login (same cap as register). */
export function clampPasswordInput(password) {
  const p = String(password || "");
  if (p.length > PASSWORD_MAX_LEN) return null;
  return p;
}
