#!/usr/bin/env node
// Usage: node respond.mjs <event-meta-file> "response text"
//    or: node respond.mjs <event-meta-file> <file-path> --file
import { readFileSync } from "fs";

const metaPath = process.argv[2];
const textOrPath = process.argv[3];
const isFile = process.argv[4] === "--file";

if (!metaPath || !textOrPath) {
  console.error("Usage: node respond.mjs <meta.json> <text|file> [--file]");
  process.exit(1);
}

const meta = JSON.parse(readFileSync(metaPath, "utf-8"));
const body = isFile ? readFileSync(textOrPath, "utf-8").trim() : textOrPath;

const url = meta.worker + "/respond?secret=" + loadSecret(meta.envPath);

const res = await fetch(url, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    sessionId: meta.sid || meta.sessionId,
    type: "response",
    body,
  }),
});

const data = await res.json();
console.log(res.ok ? "Response sent to Linear" : "Error: " + JSON.stringify(data));

function loadSecret(envPath) {
  const lines = readFileSync(envPath, "utf-8").split("\n");
  for (const l of lines) {
    const t = l.trim();
    if (t.startsWith("BRIDGE_SECRET=")) return t.slice(14);
  }
  return "";
}
