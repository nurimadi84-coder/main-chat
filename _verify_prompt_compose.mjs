/**
 * Asserts Main system prompt composition survives Consult + Critic.
 * Run: node _verify_prompt_compose.mjs
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  withConsultBrief,
  withCriticNotes,
} from "./lib/orchestrator.mjs";
import {
  withUserProfile,
  withMemoryBrief,
  formatMemoryBrief,
} from "./lib/memory.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const mainPrompt = readFileSync(join(root, "agents/main.md"), "utf8");
const serverSrc = readFileSync(join(root, "server.mjs"), "utf8");

// --- Static: consult must append to systemContent, not reset to mainPrompt ---
const badReset =
  /systemContent\s*=\s*withConsultBrief\(\s*mainPrompt\s*,/;
const goodAppend =
  /systemContent\s*=\s*withConsultBrief\(\s*systemContent\s*,/;
const staticOk = !badReset.test(serverSrc) && goodAppend.test(serverSrc);

// --- Composition simulation (correct chain) ---
let systemContent = mainPrompt;
systemContent = withUserProfile(systemContent, {
  name: "Тестер",
  about: "Инженер в Алматы",
});
const memoryHits = [
  {
    role: "user",
    content: "Я изучаю Rust для CLI",
    source: "message",
    score: 0.7,
  },
];
systemContent = withMemoryBrief(
  systemContent,
  formatMemoryBrief(memoryHits)
);
systemContent = withConsultBrief(
  systemContent,
  "BTC = 100000 USD as-of 2026-01-01 (example)"
);
systemContent = withCriticNotes(
  systemContent,
  "Вердикт: revise\nНе выдумывать цены вне brief."
);

const hasProfile = /## User profile \(trusted/.test(systemContent) && /Тестер/.test(systemContent);
const hasMemory =
  /## Long-term memory \(semantic recall/.test(systemContent) &&
  /Rust/.test(systemContent);
const hasConsult = /## Internet Consult brief/.test(systemContent);
const hasCritic = /## Critic review/.test(systemContent);

// --- Bug simulation (old code) ---
let wiped = mainPrompt;
wiped = withUserProfile(wiped, { name: "Тестер", about: "Инженер" });
wiped = withMemoryBrief(wiped, formatMemoryBrief(memoryHits));
wiped = withConsultBrief(mainPrompt, "BTC brief"); // old bug
const profileWiped = !/Тестер/.test(wiped);
const memoryWiped = !/Rust/.test(wiped);

const ok =
  staticOk &&
  hasProfile &&
  hasMemory &&
  hasConsult &&
  hasCritic &&
  profileWiped &&
  memoryWiped;

console.log(
  JSON.stringify(
    {
      ok,
      staticOk,
      composed: { hasProfile, hasMemory, hasConsult, hasCritic },
      oldBugDemo: { profileWiped, memoryWiped },
    },
    null,
    2
  )
);
process.exit(ok ? 0 : 1);
