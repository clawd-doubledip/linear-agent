#!/usr/bin/env node
// Linear Agent Bridge
// Polls CF Worker queue → sends to OpenClaw chat completions → posts response back to Linear
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const DIR = dirname(fileURLToPath(import.meta.url));
const POLL_MS = 30_000;

function loadEnv() {
  const lines = readFileSync(resolve(DIR, ".env"), "utf-8").split("\n");
  const e = {};
  for (const l of lines) {
    const t = l.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i > 0) e[t.slice(0, i)] = t.slice(i + 1);
  }
  return e;
}

function loadGW() {
  const c = JSON.parse(
    readFileSync(resolve(process.env.HOME, ".openclaw/openclaw.json"), "utf-8")
  );
  return {
    token: c.gateway?.auth?.token,
    url: "http://localhost:" + (c.gateway?.port || 18789),
  };
}

const env = loadEnv();
const gw = loadGW();
const WORKER = env.WORKER_URL;
const SECRET = env.BRIDGE_SECRET;

if (!SECRET || !gw.token || !WORKER) {
  console.error("Missing config");
  process.exit(1);
}

console.log(`Bridge started — polling ${WORKER}/queue every ${POLL_MS / 1000}s`);

async function poll() {
  try {
    const res = await fetch(`${WORKER}/queue?secret=${SECRET}`);
    if (!res.ok) {
      console.error("Poll error:", res.status);
      return;
    }
    const data = await res.json();
    const events = Array.isArray(data) ? data : data.events || [];
    if (events.length === 0) return;

    console.log(`Got ${events.length} event(s)`);
    for (const ev of events) {
      await handleEvent(ev);
    }
  } catch (err) {
    console.error("Poll failed:", err.message);
  }
}

async function handleEvent(ev) {
  const tag = `[${ev.issueId}/${ev.id.slice(0, 8)}]`;
  console.log(`${tag} Processing: ${ev.action} — ${ev.issueTitle || ev.issueId}`);

  const context = ev.action === "prompted" ? ev.userMessage : ev.promptContext;

  // Build prompt for OpenClaw agent
  // Route to the correct OpenClaw agent (defaults to "main" for backward compat)
  const agentId = ev.agentId || "main";

  const prompt = [
    `You are responding to a mention on Linear (project management tool).`,
    `Issue: ${ev.issueTitle || ev.issueId} (${ev.issueId})`,
    `Action: ${ev.action}`,
    ``,
    `Context:`,
    context || "(no context)",
    ``,
    `Write a helpful, concise response. Just the response text — no meta-commentary.`,
  ].join("\n");

  // Call OpenClaw chat completions, routing to the correct agent
  let reply;
  try {
    console.log(`${tag} Routing to agent: ${agentId}`);
    const chatRes = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${gw.token}`,
      },
      body: JSON.stringify({
        model: `openclaw:${agentId}`,
        agentId,
        messages: [{ role: "user", content: prompt }],
        user: `linear:${ev.issueId || "unknown"}`,
      }),
    });

    if (!chatRes.ok) {
      console.error(`${tag} Gateway error:`, chatRes.status, await chatRes.text());
      return;
    }

    const chatData = await chatRes.json();
    reply = chatData.choices?.[0]?.message?.content;
    if (!reply) {
      console.error(`${tag} Empty response from gateway`);
      return;
    }
    console.log(`${tag} Got response (${reply.length} chars)`);
  } catch (err) {
    console.error(`${tag} Gateway call failed:`, err.message);
    return;
  }

  // Post as a comment on the issue (visible in activity feed)
  if (ev.sessionId) {
    try {
      const respondRes = await fetch(`${WORKER}/respond?secret=${SECRET}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: ev.sessionId,
          type: "response",
          body: reply,
        }),
      });

      const respondData = await respondRes.json().catch(() => null);
      if (respondRes.ok) {
        console.log(`${tag} Response activity posted:`, JSON.stringify(respondData));
      } else {
        console.error(`${tag} Response activity error:`, respondRes.status, await respondRes.text());
      }
    } catch (err) {
      console.error(`${tag} Response activity failed:`, err.message);
    }
  } else {
    console.error(`${tag} Missing sessionId — cannot post response activity`);
  }

  try {
    const commentRes = await fetch(`${WORKER}/comment?secret=${SECRET}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        issueId: ev.issueId,
        body: reply,
      }),
    });

    if (commentRes.ok) {
      console.log(`${tag} Comment posted`);
    } else {
      console.error(`${tag} Comment error:`, commentRes.status, await commentRes.text());
    }
  } catch (err) {
    console.error(`${tag} Comment failed:`, err.message);
  }

  // Delete from queue
  try {
    await fetch(`${WORKER}/queue/${ev.id}?secret=${SECRET}`, { method: "DELETE" });
    console.log(`${tag} Deleted from queue`);
  } catch (err) {
    console.error(`${tag} Queue delete failed:`, err.message);
  }
}

// Main loop
async function run() {
  while (true) {
    await poll();
    await new Promise(r => setTimeout(r, POLL_MS));
  }
}

run();
