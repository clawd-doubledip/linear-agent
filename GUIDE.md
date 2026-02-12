# Connecting OpenClaw Agents to Linear

Give your OpenClaw AI agent a presence in Linear. It shows up as a team member, responds when @mentioned on issues, and can create/update issues via the API.

**What you get:**
- Agent appears in Linear as a real user (with avatar, name)
- @mention the agent on any issue → it reads context and responds
- Agent can create issues, update statuses, post comments, manage projects
- "Thinking" indicator shows within seconds of being mentioned
- Each issue gets its own persistent session (agent remembers the conversation)

**Architecture:**
```
Linear @mention → Webhook → Cloudflare Worker → KV Queue
                                                    ↓
OpenClaw Gateway ← Bridge (polls every 30s) ← KV Queue
       ↓
Agent processes → Bridge → CF Worker → Linear response
```

The Cloudflare Worker acts as a webhook receiver and message buffer. A local bridge script polls for events and routes them through your OpenClaw gateway. This avoids exposing your gateway to the internet.

---

## Prerequisites

- [OpenClaw](https://github.com/openclaw/openclaw) running on a machine (Mac, Linux, etc.)
- A [Cloudflare](https://cloudflare.com) account (free tier works)
- A [Linear](https://linear.app) workspace
- Node.js 20+
- `wrangler` CLI (`npm install -g wrangler`)

---

## Step 1: Create a Linear OAuth App

1. Go to **Linear → Settings → API → OAuth applications** ([direct link](https://linear.app/settings/api/applications))
2. Click **New OAuth application**
3. Fill in:
   - **Name:** Your agent's name (e.g., "Clawd")
   - **Description:** Brief description
   - **Developer URL:** Your website or GitHub
   - **Callback URL:** `https://your-worker-name.your-subdomain.workers.dev/oauth/callback` (you'll set this up in Step 2 — come back and update it)
4. Under **Webhooks**, check:
   - ✅ **Agent session webhooks** (this is critical — it's what sends @mention events)
5. Save and note down:
   - `Client ID`
   - `Client Secret`
   - `Webhook signing secret`

---

## Step 2: Deploy the Cloudflare Worker

The worker handles incoming webhooks from Linear, immediately sends a "thinking" indicator, and buffers events in KV for your local bridge to pick up.

### 2a. Create the project

```bash
mkdir linear-agent && cd linear-agent
mkdir -p worker/src
```

### 2b. Create `worker/wrangler.toml`

```toml
name = "linear-agent"
main = "src/index.ts"
compatibility_date = "2024-12-01"

[vars]
LINEAR_CLIENT_ID = "your_client_id_from_step_1"
OPENCLAW_AGENT_ID = "main"   # or your agent's id

[[kv_namespaces]]
binding = "EVENT_QUEUE"
id = "CREATE_THIS_NEXT"
```

### 2c. Create the KV namespace

```bash
cd worker
wrangler kv namespace create EVENT_QUEUE
```

Copy the returned `id` into your `wrangler.toml`.

### 2d. Create `worker/src/index.ts`

<details>
<summary>Full worker source (click to expand)</summary>

```typescript
/**
 * Linear Agent Webhook Worker
 *
 * Receives Linear webhooks → verifies signature → emits "thinking" to Linear
 * → stores event in KV for the local bridge to pick up and forward to OpenClaw.
 */

interface Env {
  LINEAR_CLIENT_ID: string;
  LINEAR_CLIENT_SECRET: string;
  LINEAR_WEBHOOK_SIGNING_SECRET: string;
  LINEAR_ACCESS_TOKEN: string;
  BRIDGE_SECRET: string;
  OPENCLAW_AGENT_ID: string;
  EVENT_QUEUE: KVNamespace;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/oauth/callback") return handleOAuthCallback(url, env);
    if (url.pathname === "/oauth/install") return handleOAuthInstall(url, env);
    if (url.pathname === "/webhook" && request.method === "POST") return handleWebhook(request, env);
    if (url.pathname === "/queue" && request.method === "GET") return handleQueueFetch(url, env);
    if (url.pathname.startsWith("/queue/") && request.method === "DELETE") return handleQueueDelete(url, env);
    if (url.pathname === "/respond" && request.method === "POST") return handleRespond(request, env);
    if (url.pathname === "/") return json({ status: "ok" });

    return new Response("Not found", { status: 404 });
  },
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function authCheck(url: URL, env: Env): Response | null {
  if (url.searchParams.get("secret") !== env.BRIDGE_SECRET) {
    return json({ error: "unauthorized" }, 401);
  }
  return null;
}

// ── OAuth ──────────────────────────────────────────────────────────

async function handleOAuthInstall(url: URL, env: Env): Promise<Response> {
  const redirectUri = `${url.origin}/oauth/callback`;
  const scopes = "read,write,issues:create,app:assignable,app:mentionable";
  const authUrl =
    `https://linear.app/oauth/authorize?` +
    `client_id=${env.LINEAR_CLIENT_ID}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&response_type=code` +
    `&scope=${encodeURIComponent(scopes)}` +
    `&actor=app` +
    `&prompt=consent`;
  return Response.redirect(authUrl, 302);
}

async function handleOAuthCallback(url: URL, env: Env): Promise<Response> {
  const code = url.searchParams.get("code");
  if (!code) return new Response("Missing code", { status: 400 });

  const tokenRes = await fetch("https://api.linear.app/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: env.LINEAR_CLIENT_ID,
      client_secret: env.LINEAR_CLIENT_SECRET,
      redirect_uri: `${url.origin}/oauth/callback`,
      code,
    }),
  });

  const tokenData = (await tokenRes.json()) as Record<string, unknown>;
  if (!tokenRes.ok) {
    return new Response(`Token exchange failed: ${JSON.stringify(tokenData)}`, { status: 400 });
  }

  return new Response(
    `✅ OAuth install successful!\n\n` +
      `Access token: ${tokenData.access_token}\n` +
      `Refresh token: ${tokenData.refresh_token}\n\n` +
      `Save as wrangler secret:\n  wrangler secret put LINEAR_ACCESS_TOKEN\n\n` +
      `Full response:\n${JSON.stringify(tokenData, null, 2)}`,
    { headers: { "content-type": "text/plain" } }
  );
}

// ── Webhook ────────────────────────────────────────────────────────

async function handleWebhook(request: Request, env: Env): Promise<Response> {
  const body = await request.text();

  const signature = request.headers.get("linear-signature");
  if (!signature || !(await verifySignature(body, signature, env.LINEAR_WEBHOOK_SIGNING_SECRET))) {
    return new Response("Invalid signature", { status: 401 });
  }

  const payload = JSON.parse(body);
  console.log("Webhook:", payload.type, payload.action);

  if (payload.type === "AgentSessionEvent") {
    const session = payload.agentSession;
    const sessionId = session?.id;

    // Immediately emit "thinking" — must respond within 10s or Linear
    // shows "agent did not respond"
    if (sessionId && env.LINEAR_ACCESS_TOKEN) {
      await emitActivity(sessionId, "thought", "Received — processing now...", env);
    }

    const event = {
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      action: payload.action,
      sessionId,
      issueId: session?.issue?.identifier || "",
      issueTitle: session?.issue?.title || "",
      promptContext: payload.promptContext || "",
      userMessage: payload.agentActivity?.body || "",
    };

    // Store in KV with 1h TTL (auto-cleanup for unprocessed events)
    await env.EVENT_QUEUE.put(`event:${event.id}`, JSON.stringify(event), {
      expirationTtl: 3600,
    });

    console.log("Queued event:", event.id, event.issueId);
  }

  return new Response("ok", { status: 200 });
}

async function verifySignature(body: string, signature: string, secret: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  const computed = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return computed === signature;
}

// ── Bridge endpoints ───────────────────────────────────────────────

async function handleQueueFetch(url: URL, env: Env): Promise<Response> {
  const err = authCheck(url, env);
  if (err) return err;

  const list = await env.EVENT_QUEUE.list({ prefix: "event:" });
  const events: unknown[] = [];
  for (const key of list.keys) {
    const val = await env.EVENT_QUEUE.get(key.name);
    if (val) events.push(JSON.parse(val));
  }
  return json({ events });
}

async function handleQueueDelete(url: URL, env: Env): Promise<Response> {
  const err = authCheck(url, env);
  if (err) return err;

  const id = url.pathname.split("/queue/")[1];
  if (!id) return json({ error: "missing id" }, 400);

  await env.EVENT_QUEUE.delete(`event:${id}`);
  return json({ ok: true });
}

async function handleRespond(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const err = authCheck(url, env);
  if (err) return err;

  const { sessionId, type, body: responseBody } = (await request.json()) as {
    sessionId: string;
    type: "thought" | "response" | "error";
    body: string;
  };

  if (!sessionId || !type || !responseBody) {
    return json({ error: "missing sessionId, type, or body" }, 400);
  }

  await emitActivity(sessionId, type, responseBody, env);
  return json({ ok: true });
}

// ── Linear API ─────────────────────────────────────────────────────

async function emitActivity(
  sessionId: string,
  type: "thought" | "response" | "error",
  body: string,
  env: Env
): Promise<void> {
  const query = `
    mutation CreateAgentActivity($input: AgentActivityCreateInput!) {
      agentActivityCreate(input: $input) { success }
    }
  `;

  const res = await fetch("https://api.linear.app/graphql", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.LINEAR_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({
      query,
      variables: {
        input: {
          agentSessionId: sessionId,
          content: { type, body },
        },
      },
    }),
  });

  const result = await res.json();
  console.log(`emitActivity(${type}):`, JSON.stringify(result));
}
```

</details>

### 2e. Set secrets

```bash
cd worker

# Generate a random bridge secret
BRIDGE_SECRET=$(openssl rand -hex 32)
echo "BRIDGE_SECRET=$BRIDGE_SECRET"  # save this for later

wrangler secret put LINEAR_CLIENT_SECRET
# paste your client secret from Step 1

wrangler secret put LINEAR_WEBHOOK_SIGNING_SECRET
# paste your webhook signing secret from Step 1

wrangler secret put BRIDGE_SECRET
# paste the bridge secret you generated above

# LINEAR_ACCESS_TOKEN will be set after OAuth install (Step 3)
```

### 2f. Deploy

```bash
wrangler deploy
```

Note your worker URL: `https://linear-agent.your-subdomain.workers.dev`

**Now go back to Step 1** and update the OAuth callback URL to:
`https://linear-agent.your-subdomain.workers.dev/oauth/callback`

---

## Step 3: OAuth Install (Activate the Agent)

This step creates the agent's identity in your Linear workspace. The `actor=app` parameter is what makes it appear as a bot user rather than acting as you.

1. Open your browser and go to:
   ```
   https://linear-agent.your-subdomain.workers.dev/oauth/install
   ```

2. Linear will ask you to authorize the app. Click **Authorize**.

3. You'll see a success page with:
   - `access_token` (starts with `lin_oauth_...`)
   - `refresh_token` (starts with `lin_refresh_...`)

4. Save the access token as a wrangler secret:
   ```bash
   wrangler secret put LINEAR_ACCESS_TOKEN
   # paste the access token
   ```

5. Save both tokens locally (you'll need the refresh token later):
   ```bash
   # Create a .env file in your project root (NOT in worker/)
   cat > .env << EOF
   LINEAR_ACCESS_TOKEN=lin_oauth_...
   LINEAR_REFRESH_TOKEN=lin_refresh_...
   WORKER_URL=https://linear-agent.your-subdomain.workers.dev
   BRIDGE_SECRET=your_bridge_secret_from_step_2
   EOF
   ```

Your agent should now appear in Linear's member list! 🎉

---

## Step 4: Enable OpenClaw Chat Completions Endpoint

The bridge needs to send requests to your OpenClaw gateway. Enable the HTTP API:

```bash
openclaw config patch '{"gateway":{"http":{"endpoints":{"chatCompletions":{"enabled":true}}}}}'
```

Or manually add to your `openclaw.json`:

```json
{
  "gateway": {
    "http": {
      "endpoints": {
        "chatCompletions": {
          "enabled": true
        }
      }
    }
  }
}
```

Restart the gateway for changes to take effect.

---

## Step 5: Create the Bridge Script

The bridge runs locally, polls the Cloudflare Worker queue, sends events to your OpenClaw agent, and posts responses back to Linear.

Create `bridge.mjs` in your project root:

```javascript
#!/usr/bin/env node
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const DIR = dirname(fileURLToPath(import.meta.url));
const POLL_MS = 30_000; // 30 seconds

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
    if (!res.ok) { console.error("Poll error:", res.status); return; }

    const data = await res.json();
    const events = Array.isArray(data) ? data : data.events || [];
    if (events.length === 0) return;

    console.log(`Got ${events.length} event(s)`);
    for (const ev of events) await handleEvent(ev);
  } catch (err) {
    console.error("Poll failed:", err.message);
  }
}

async function handleEvent(ev) {
  const tag = `[${ev.issueId}/${ev.id.slice(0, 8)}]`;
  console.log(`${tag} Processing: ${ev.action} — ${ev.issueTitle || ev.issueId}`);

  const context = ev.action === "prompted" ? ev.userMessage : ev.promptContext;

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

  // Call OpenClaw chat completions endpoint
  let reply;
  try {
    const chatRes = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${gw.token}`,
      },
      body: JSON.stringify({
        model: "openclaw:main",  // change to your agent id
        messages: [{ role: "user", content: prompt }],
        user: `linear:${ev.issueId || "unknown"}`,  // persistent session per issue
      }),
    });

    if (!chatRes.ok) {
      console.error(`${tag} Gateway error:`, chatRes.status, await chatRes.text());
      return;
    }

    const chatData = await chatRes.json();
    reply = chatData.choices?.[0]?.message?.content;
    if (!reply) { console.error(`${tag} Empty response`); return; }
    console.log(`${tag} Got response (${reply.length} chars)`);
  } catch (err) {
    console.error(`${tag} Gateway call failed:`, err.message);
    return;
  }

  // Send response back to Linear
  try {
    const respRes = await fetch(`${WORKER}/respond?secret=${SECRET}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: ev.sessionId,
        type: "response",
        body: reply,
      }),
    });
    if (respRes.ok) console.log(`${tag} Response sent to Linear`);
    else console.error(`${tag} Respond error:`, respRes.status, await respRes.text());
  } catch (err) {
    console.error(`${tag} Respond failed:`, err.message);
  }

  // Delete from queue
  try {
    await fetch(`${WORKER}/queue/${ev.id}?secret=${SECRET}`, { method: "DELETE" });
    console.log(`${tag} Deleted from queue`);
  } catch (err) {
    console.error(`${tag} Queue delete failed:`, err.message);
  }
}

async function run() {
  while (true) {
    await poll();
    await new Promise(r => setTimeout(r, POLL_MS));
  }
}

run();
```

Test it:
```bash
node bridge.mjs
# Should print: Bridge started — polling https://... every 30s
```

---

## Step 6: Run the Bridge as a Service

### macOS (launchd)

Create `~/Library/LaunchAgents/com.openclaw.linear-bridge.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.openclaw.linear-bridge</string>
    <key>ProgramArguments</key>
    <array>
        <string>/path/to/node</string>
        <string>/path/to/linear-agent/bridge.mjs</string>
    </array>
    <key>WorkingDirectory</key>
    <string>/path/to/linear-agent</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/tmp/linear-bridge.log</string>
    <key>StandardErrorPath</key>
    <string>/tmp/linear-bridge.log</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>HOME</key>
        <string>/Users/youruser</string>
    </dict>
</dict>
</plist>
```

Find your node path with `which node` and update the plist accordingly.

```bash
launchctl load ~/Library/LaunchAgents/com.openclaw.linear-bridge.plist
tail -f /tmp/linear-bridge.log
```

### Linux (systemd)

```ini
# ~/.config/systemd/user/linear-bridge.service
[Unit]
Description=Linear Agent Bridge
After=network.target

[Service]
ExecStart=/usr/bin/node /path/to/linear-agent/bridge.mjs
WorkingDirectory=/path/to/linear-agent
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

```bash
systemctl --user enable --now linear-bridge
journalctl --user -u linear-bridge -f
```

---

## Step 7: Test It

1. Open any issue in Linear
2. Type a comment: `@YourAgent what do you think about this?`
3. You should see:
   - **Immediately:** "Working" indicator with "Received — processing now..."
   - **Within ~30-45s:** The agent's actual response

Check logs if something goes wrong:
```bash
# Bridge logs
tail -f /tmp/linear-bridge.log

# Cloudflare Worker logs (real-time)
cd worker && wrangler tail
```

---

## Optional: Linear CLI for Issue Management

For day-to-day issue management, install the `linear` CLI:

```bash
brew install schpet/tap/linear
```

Authenticate with your OAuth token:

```bash
TOKEN=$(grep LINEAR_ACCESS_TOKEN /path/to/.env | cut -d= -f2)
linear auth login --key "$TOKEN" --workspace your-workspace-slug
```

Set defaults so you don't need flags every time:

```bash
mkdir -p ~/.config/linear
cat > ~/.config/linear/linear.toml << 'EOF'
team_id = "YOUR_TEAM_KEY"
issue_sort = "priority"
workspace = "your-workspace-slug"
EOF
```

Now your agent can:
```bash
linear issue list -A                              # List all issues
linear issue create -t "Fix the bug" -s "Todo"    # Create issue
linear issue update ANT-123 -s "Done"             # Update status
linear issue comment add ANT-123 -b "Fixed in v2" # Add comment
linear project list                                # List projects
```

OpenClaw users can also install the Linear skill: `clawhub install openclaw-linear`

---

## Known Limitations & Notes

- **OAuth token expires every 24 hours.** You'll need to build a refresh mechanism using the refresh token, or manually re-authorize periodically. (Token refresh endpoint: `POST https://api.linear.app/oauth/token` with `grant_type=refresh_token`)

- **Agent accounts can't be added to teams/projects as members.** They respond to @mentions workspace-wide — no project membership needed.

- **Agent accounts don't count as billable seats** under Linear's agent program.

- **The "thinking" indicator must fire within 10 seconds** of the webhook or Linear shows "agent did not respond." The Cloudflare Worker handles this automatically.

- **Poll interval tradeoff:** 30s is a good default. Lower = faster responses but more KV reads. Higher = cheaper but slower. Linear isn't meant for real-time chat, so 30s works well.

- **Multiple agents:** Create a separate Linear OAuth app for each agent. Deploy separate workers (or add agent routing to a single worker). Each agent gets its own identity in Linear.

---

## File Structure

```
linear-agent/
├── .env                  # Tokens and secrets (DO NOT commit)
├── bridge.mjs            # Local bridge script
├── worker/
│   ├── src/index.ts      # Cloudflare Worker source
│   └── wrangler.toml     # Worker config
└── linear-skill/         # Optional: Linear SDK operations
    └── scripts/
        └── linear-ops.ts
```

---

*Built with [OpenClaw](https://github.com/openclaw/openclaw). Guide version: 2026-02-12.*
