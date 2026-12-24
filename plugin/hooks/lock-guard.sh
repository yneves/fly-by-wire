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
const cwdRoot = (payload && payload.cwd) || "";

if (!target || (!cwdRoot && workspaces.length === 0)) {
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

function collectEnvelopeRoots(absTarget) {
  const seen = new Set();
  const roots = [];
  const addIfEnvelope = (dir) => {
    if (!dir) return;
    const real = safeRealpath(dir);
    if (seen.has(real)) return;
    if (fs.existsSync(path.join(real, "fbw", "repo.envelope.fbw"))) {
      seen.add(real);
      roots.push(real);
    }
  };
  const walkAncestors = (startDir) => {
    if (!startDir) return;
    let cur = path.resolve(startDir);
    while (true) {
      addIfEnvelope(cur);
      if (fs.existsSync(path.join(cur, ".git"))) break;
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      cur = parent;
    }
  };

  walkAncestors(path.dirname(absTarget));
  if (cwdRoot) walkAncestors(cwdRoot);
  for (const ws of workspaces) {
    if (ws) walkAncestors(ws);
  }
  return roots;
}

function extractLocks(text) {
  // Quote-aware scanner: strips # and // comments and parses both `lock "..."` and `lock ["...", ...]`
  // including quoted paths containing literal `[` or `]` (e.g., Next.js/SvelteKit routes).
  const found = [];
  const n = text.length;
  let i = 0;

  const skipWsAndComments = () => {
    while (i < n) {
      const ch = text[i];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === ",") {
        i += 1;
      } else if (ch === "#" || (ch === "/" && text[i + 1] === "/")) {
        while (i < n && text[i] !== "\n") i += 1;
      } else {
        break;
      }
    }
  };

  const readString = () => {
    if (text[i] !== "\"") return null;
    i += 1;
    let out = "";
    while (i < n) {
      const ch = text[i];
      if (ch === "\\" && i + 1 < n) {
        out += text[i + 1];
        i += 2;
      } else if (ch === "\"") {
        i += 1;
        return out;
      } else {
        out += ch;
        i += 1;
      }
    }
    return null;
  };

  while (i < n) {
    const ch = text[i];
    if (ch === "\"") {
      readString();
      continue;
    }
    if (ch === "#" || (ch === "/" && text[i + 1] === "/")) {
      while (i < n && text[i] !== "\n") i += 1;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_]/.test(text[i])) i += 1;
      const ident = text.slice(start, i);
      if (ident === "lock") {
        skipWsAndComments();
        if (text[i] === "\"") {
          const val = readString();
          if (val !== null) found.push(val);
        } else if (text[i] === "[") {
          i += 1;
          while (i < n) {
            skipWsAndComments();
            if (i >= n || text[i] === "]") {
              if (text[i] === "]") i += 1;
              break;
            }
            if (text[i] === "\"") {
              const val = readString();
              if (val !== null) found.push(val);
            } else {
              i += 1;
            }
          }
        }
      }
      continue;
    }
    i += 1;
  }
  return found;
}

const baseForRelTarget = cwdRoot || workspaces[0] || "";
const absTarget = safeRealpath(path.isAbsolute(target) ? target : path.resolve(baseForRelTarget, target));
const envelopeRoots = collectEnvelopeRoots(absTarget);

for (const absRoot of envelopeRoots) {
  const rel = path.relative(absRoot, absTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;

  const envPath = path.join(absRoot, "fbw", "repo.envelope.fbw");
  let envText = "";
  try {
    envText = fs.readFileSync(envPath, "utf8");
  } catch {
    continue;
  }
  const locks = extractLocks(envText);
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
}

process.stdout.write("{}\n");
'
