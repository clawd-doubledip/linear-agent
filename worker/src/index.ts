/**
 * Linear Agent Webhook Worker
 *
 * Receives Linear webhooks → verifies signature → emits "thinking" to Linear
 * → stores event in KV for the local bridge to pick up and forward to OpenClaw.
 *
 * Local bridge polls GET /queue?secret=BRIDGE_SECRET to fetch pending events.
 * After processing, bridge calls DELETE /queue/:id?secret=BRIDGE_SECRET.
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

    // OAuth callback
    if (url.pathname === "/oauth/callback") {
      return handleOAuthCallback(url, env);
    }

    // OAuth install link
    if (url.pathname === "/oauth/install") {
      return handleOAuthInstall(url, env);
    }

    // Webhook from Linear
    if (url.pathname === "/webhook" && request.method === "POST") {
      return handleWebhook(request, env);
    }

    // Bridge: fetch pending events
    if (url.pathname === "/queue" && request.method === "GET") {
      return handleQueueFetch(url, env);
    }

    // Bridge: delete processed event
    if (url.pathname.startsWith("/queue/") && request.method === "DELETE") {
      return handleQueueDelete(url, env);
    }

    // Bridge: post a response back to Linear
    if (url.pathname === "/respond" && request.method === "POST") {
      return handleRespond(request, env);
    }

    // Health check
    if (url.pathname === "/") {
      return json({ status: "ok", agent: "clawd" });
    }

    return new Response("Not found", { status: 404 });
  },
};

// ── Helpers ────────────────────────────────────────────────────────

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
      `Access token: ${tokenData.access_token}\n\n` +
      `Save as wrangler secret:\n  wrangler secret put LINEAR_ACCESS_TOKEN\n\n` +
      `Full response:\n${JSON.stringify(tokenData, null, 2)}`,
    { headers: { "content-type": "text/plain" } }
  );
}

// ── Webhook ────────────────────────────────────────────────────────

async function handleWebhook(request: Request, env: Env): Promise<Response> {
  const body = await request.text();

  // Verify signature
  const signature = request.headers.get("linear-signature");
  if (!signature || !(await verifySignature(body, signature, env.LINEAR_WEBHOOK_SIGNING_SECRET))) {
    return new Response("Invalid signature", { status: 401 });
  }

  const payload = JSON.parse(body);
  console.log("Webhook:", payload.type, payload.action);

  if (payload.type === "AgentSessionEvent") {
    const session = payload.agentSession;
    const sessionId = session?.id;

    // Immediately tell Linear we're thinking (must be <10s)
    if (sessionId && env.LINEAR_ACCESS_TOKEN) {
      await emitActivity(sessionId, "thought", "Received — processing now...", env);
    }

    // Build event for the bridge
    const event = {
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      action: payload.action, // "created" | "prompted"
      sessionId,
      issueId: session?.issue?.identifier || "",
      issueTitle: session?.issue?.title || "",
      promptContext: payload.promptContext || "",
      userMessage: payload.agentActivity?.body || "",
    };

    // Store in KV with 1h TTL (auto-cleanup)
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

// ── Respond back to Linear ─────────────────────────────────────────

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
      agentActivityCreate(input: $input) {
        success
      }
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
