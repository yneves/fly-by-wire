#!/bin/sh
set -eu
# Fly-by-Wire v2.1 PreToolUse Envelope Lock Guard
# Reads Antigravity camelCase PreToolUse JSON from stdin and denies writes to any path
# locked in <workspace>/fbw/repo.envelope.fbw. Fails open ({}) if no envelope exists.

NODE_BIN="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE_BIN" ]; then
  for cand in /opt/homebrew/bin/node /usr/local/bin/node "$HOME"/.nvm/versions/node/*/bin/node; do
    if [ -x "$cand" ]; then NODE_BIN="$cand"; fi
  done
fi
if [ -z "$NODE_BIN" ]; then
  printf '{}\n'
  exit 0
fi

exec "$NODE_BIN" -e '
const fs = require("node:fs");
const path = require("node:path");

function normalizePosix(p) {
  return String(p || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
}

function globToRegex(glob) {
  let g = normalizePosix(glob).trim();
  if (!g) return null;
  let re = "^";
  for (let i = 0; i < g.length; i += 1) {
    const ch = g[i];
    if (ch === "*") {
      if (g[i + 1] === "*") {
        if (g[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += "\\" + ch;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re);
}

function matchesLock(relPosix, lockGlob) {
  const normRel = normalizePosix(relPosix);
  const normLock = normalizePosix(lockGlob);
  if (!normRel || !normLock) return false;
  const rx = globToRegex(normLock);
  if (rx && rx.test(normRel)) return true;
  if (!normLock.includes("*") && !normLock.includes("?")) {
    const dirPrefix = normLock.endsWith("/") ? normLock : normLock + "/";
    if (normRel === normLock || normRel.startsWith(dirPrefix)) return true;
  }
  return false;
}

let raw = "";
try {
  raw = fs.readFileSync(0, "utf8");
} catch {
  process.stdout.write("{}\n");
  process.exit(0);
}

let payload;
try {
  payload = JSON.parse(raw);
} catch {
  process.stdout.write("{}\n");
  process.exit(0);
}

const args = payload && payload.toolCall && payload.toolCall.args ? payload.toolCall.args : {};
const target = args.Path || args.TargetFile || args.path || args.file_path || "";
const workspaces = Array.isArray(payload && payload.workspacePaths) ? payload.workspacePaths : [];
const wsRoot = (payload && payload.cwd) || workspaces[0] || "";

if (!target || !wsRoot) {
  process.stdout.write("{}\n");
  process.exit(0);
}

const envPath = path.join(wsRoot, "fbw", "repo.envelope.fbw");
if (!fs.existsSync(envPath)) {
  process.stdout.write("{}\n");
  process.exit(0);
}

let envText = "";
try {
  envText = fs.readFileSync(envPath, "utf8");
} catch {
  process.stdout.write("{}\n");
  process.exit(0);
}

const locks = [];
const lockRe = /^\s*lock\s+"([^"]+)"/gm;
let m;
while ((m = lockRe.exec(envText)) !== null) {
  if (m[1]) locks.push(m[1]);
}

if (locks.length === 0) {
  process.stdout.write("{}\n");
  process.exit(0);
}

function safeRealpath(p) {
  const abs = path.resolve(p);
  const tail = [];
  let cur = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (!parent || parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

const absTarget = safeRealpath(path.isAbsolute(target) ? target : path.resolve(wsRoot, target));
const absRoot = safeRealpath(wsRoot);
const rel = path.relative(absRoot, absTarget);
if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
  process.stdout.write("{}\n");
  process.exit(0);
}

const relPosix = normalizePosix(rel);
for (const lk of locks) {
  if (matchesLock(relPosix, lk)) {
    process.stdout.write(
      JSON.stringify({
        decision: "deny",
        reason: `Fly-by-Wire lock guard: "${relPosix}" is protected by lock "${lk}" in fbw/repo.envelope.fbw.`,
      }) + "\n"
    );
    process.exit(0);
  }
}

process.stdout.write("{}\n");
'
