/**
 * Linear Agent Webhook Worker
 *
 * Receives Linear webhooks → verifies signature → emits "thinking" to Linear
 * → stores event in KV for the local bridge to pick up and forward to OpenClaw.
 *
 * Local bridge polls GET /queue?secret=BRIDGE_SECRET to fetch pending events.
 * After processing, bridge calls DELETE /queue/:id?secret=BRIDGE_SECRET.
 *
 * OAuth tokens auto-refresh on 401 using the stored refresh token.
 */

interface Env {
  LINEAR_CLIENT_ID: string;
  LINEAR_CLIENT_SECRET: string;
  LINEAR_WEBHOOK_SIGNING_SECRET: string;
  LINEAR_ACCESS_TOKEN: string;
  LINEAR_REFRESH_TOKEN: string;
  BRIDGE_SECRET: string;
  OPENCLAW_AGENT_ID: string;
  AGENT_ROUTING: string; // JSON: { "linear-user-id": "openclaw-agent-id", ... }
  EVENT_QUEUE: KVNamespace;
}

/** Parse AGENT_ROUTING JSON and look up the OpenClaw agent ID for a Linear user ID */
function resolveAgentId(linearUserId: string | undefined, env: Env): string {
  if (linearUserId && env.AGENT_ROUTING) {
    try {
      const routing: Record<string, string> = JSON.parse(env.AGENT_ROUTING);
      if (routing[linearUserId]) return routing[linearUserId];
    } catch (e) {
      console.error("Failed to parse AGENT_ROUTING:", e);
    }
  }
  return env.OPENCLAW_AGENT_ID || "main";
}

const TOKEN_KV_KEY = "oauth:access_token";
const REFRESH_KV_KEY = "oauth:refresh_token";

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

    // Bridge: post a response back to Linear (agent activity)
    if (url.pathname === "/respond" && request.method === "POST") {
      return handleRespond(request, env);
    }

    // Bridge: post a comment on an issue
    if (url.pathname === "/comment" && request.method === "POST") {
      return handleComment(request, env);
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

// ── OAuth Token Management ─────────────────────────────────────────

async function getAccessToken(env: Env): Promise<string> {
  // Try KV first (refreshed tokens live here)
  const kvToken = await env.EVENT_QUEUE.get(TOKEN_KV_KEY);
  if (kvToken) return kvToken;
  // Fall back to the wrangler secret
  return env.LINEAR_ACCESS_TOKEN;
}

async function getRefreshToken(env: Env): Promise<string> {
  const kvRefresh = await env.EVENT_QUEUE.get(REFRESH_KV_KEY);
  if (kvRefresh) return kvRefresh;
  return env.LINEAR_REFRESH_TOKEN;
}

async function refreshAccessToken(env: Env): Promise<string | null> {
  const refreshToken = await getRefreshToken(env);
  if (!refreshToken) {
    console.error("No refresh token available");
    return null;
  }

  console.log("Refreshing OAuth access token...");

  const res = await fetch("https://api.linear.app/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: env.LINEAR_CLIENT_ID,
      client_secret: env.LINEAR_CLIENT_SECRET,
      refresh_token: refreshToken,
    }),
  });

  const data = (await res.json()) as Record<string, unknown>;

  if (!res.ok) {
    console.error("Token refresh failed:", JSON.stringify(data));
    return null;
  }

  const newAccess = data.access_token as string;
  const newRefresh = data.refresh_token as string | undefined;

  // Store new access token in KV (30 day TTL as safety net — we refresh on 401 anyway)
  await env.EVENT_QUEUE.put(TOKEN_KV_KEY, newAccess, { expirationTtl: 86400 * 30 });

  // If we got a new refresh token, store that too
  if (newRefresh) {
    await env.EVENT_QUEUE.put(REFRESH_KV_KEY, newRefresh, { expirationTtl: 86400 * 365 });
  }

  console.log("Token refreshed successfully");
  return newAccess;
}

/** Make a Linear GraphQL request with automatic token refresh on 401 */
async function linearRequest(
  query: string,
  variables: Record<string, unknown>,
  env: Env
): Promise<{ data?: unknown; error?: string }> {
  let token = await getAccessToken(env);

  const send = async (authToken: string) =>
    fetch("https://api.linear.app/graphql", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({ query, variables }),
    });

  // First attempt
  let res = await send(token);

  // If 401, refresh and retry once
  if (res.status === 401) {
    console.log("Got 401, attempting token refresh...");
    const newToken = await refreshAccessToken(env);
    if (!newToken) {
      return { error: "Token refresh failed" };
    }
    token = newToken;
    res = await send(token);
  }

  const result = (await res.json()) as Record<string, unknown>;

  // Linear sometimes returns auth errors in GraphQL errors with 200 status.
  const errors = (result as any)?.errors;
  const hasAuthError = Array.isArray(errors)
    ? errors.some((e: any) => {
        const code = e?.extensions?.code;
        const msg = String(e?.message || "").toLowerCase();
        return (
          code === "UNAUTHENTICATED" ||
          msg.includes("unauthenticated") ||
          msg.includes("authentication") ||
          msg.includes("invalid token")
        );
      })
    : false;

  if (hasAuthError) {
    console.log("GraphQL auth error detected, attempting token refresh...");
    const newToken = await refreshAccessToken(env);
    if (!newToken) {
      return { data: result, error: "Token refresh failed after auth error" };
    }
    token = newToken;
    const retryRes = await send(token);
    const retryResult = (await retryRes.json()) as Record<string, unknown>;
    return { data: retryResult };
  }

  return { data: result };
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

  // Store tokens in KV automatically
  if (tokenData.access_token) {
    await env.EVENT_QUEUE.put(TOKEN_KV_KEY, tokenData.access_token as string, {
      expirationTtl: 86400 * 30,
    });
  }
  if (tokenData.refresh_token) {
    await env.EVENT_QUEUE.put(REFRESH_KV_KEY, tokenData.refresh_token as string, {
      expirationTtl: 86400 * 365,
    });
  }

  return new Response(
    `✅ OAuth install successful! Tokens stored in KV automatically.\n\n` +
      `Access token: ${tokenData.access_token}\n` +
      `Refresh token: ${tokenData.refresh_token}\n\n` +
      `Tokens will auto-refresh on expiry — no manual action needed.`,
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
  console.log("Webhook received:", JSON.stringify({ type: payload.type, action: payload.action }));

  if (payload.type === "AgentSessionEvent") {
    const session = payload.agentSession;
    const sessionId = session?.id;

    console.log("AgentSession details:", JSON.stringify({
      action: payload.action,
      sessionId,
      issueId: session?.issue?.identifier,
      hasPromptContext: !!payload.promptContext,
      promptContextPreview: (payload.promptContext || "").slice(0, 100),
      hasAgentActivity: !!payload.agentActivity,
      agentActivityBody: (payload.agentActivity?.body || "").slice(0, 100),
    }));

    // Handle @mentions and follow-up prompts.
    // "prompted" = follow-up message in existing session (always handle)
    // "created" = new session — could be assignment OR @mention
    //   - Assignment: no user message/prompt context → skip (let heartbeat handle)
    //   - @mention: has user message or prompt context → handle
    if (payload.action === "prompted") {
      console.log("Action: prompted — handling");
    } else if (payload.action === "created") {
      const hasMessage = payload.agentActivity?.body || payload.promptContext;
      if (!hasMessage) {
        console.log("Action: created with NO message — skipping (assignment)");
        return new Response("ok", { status: 200 });
      }
      console.log("Action: created WITH message — handling @mention");
    } else {
      console.log("Action:", payload.action, "— skipping");
      return new Response("ok", { status: 200 });
    }

    // Immediately tell Linear we're thinking (must be <10s)
    if (sessionId) {
      console.log("Emitting thought for session:", sessionId);
      await emitActivity(sessionId, "thought", "Received — processing now...", env);
    }

    // Resolve which OpenClaw agent should handle this event.
    // The session's creator (the bot user that was @mentioned or assigned)
    // is used to look up the agent via AGENT_ROUTING.
    const botUserId: string | undefined =
      session?.creator?.id || session?.agent?.id || session?.app?.id;

    const agentId = resolveAgentId(botUserId, env);

    console.log("Agent routing:", JSON.stringify({ botUserId, agentId }));

    // Build event for the bridge
    const event = {
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      action: payload.action,
      sessionId,
      issueId: session?.issue?.identifier || "",
      issueTitle: session?.issue?.title || "",
      promptContext: payload.promptContext || "",
      userMessage: payload.agentActivity?.body || "",
      agentId,
      botUserId: botUserId || null,
    };

    console.log("Writing to KV:", event.id, event.issueId);

    // Store in KV with 1h TTL (auto-cleanup)
    await env.EVENT_QUEUE.put(`event:${event.id}`, JSON.stringify(event), {
      expirationTtl: 3600,
    });

    console.log("Queued event successfully:", event.id, event.issueId);
  } else {
    console.log("Non-AgentSession event, ignoring:", payload.type);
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

  const result = await emitActivity(sessionId, type, responseBody, env);
  const session = await getSessionState(sessionId, env);

  const hasErrors = Boolean((result as any)?.data?.errors || (result as any)?.error);
  if (hasErrors) {
    return json({ ok: false, result, session }, 500);
  }

  return json({ ok: true, result, session });
}

// ── Comment on issue ───────────────────────────────────────────────

async function handleComment(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const err = authCheck(url, env);
  if (err) return err;

  const { issueId, body: commentBody } = (await request.json()) as {
    issueId: string;
    body: string;
  };

  if (!issueId || !commentBody) {
    return json({ error: "missing issueId or body" }, 400);
  }

  // Look up the issue's internal UUID from its identifier (e.g. "ANT-9")
  const issueResult = await linearRequest(
    'query($id: String!) { issue(id: $id) { id } }',
    { id: issueId },
    env
  );

  const issueUuid = (issueResult.data as any)?.data?.issue?.id;
  if (!issueUuid) {
    return json({ error: `Issue ${issueId} not found` }, 404);
  }

  const result = await linearRequest(
    `mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`,
    { input: { issueId: issueUuid, body: commentBody } },
    env
  );

  console.log("commentCreate:", JSON.stringify(result));
  return json({ ok: true });
}

// ── Linear API ─────────────────────────────────────────────────────

async function emitActivity(
  sessionId: string,
  type: "thought" | "response" | "error",
  body: string,
  env: Env
): Promise<unknown> {
  const query = `
    mutation CreateAgentActivity($input: AgentActivityCreateInput!) {
      agentActivityCreate(input: $input) {
        success
        agentActivity {
          id
          content {
            __typename
            ... on AgentActivityResponseContent {
              body
            }
            ... on AgentActivityThoughtContent {
              body
            }
            ... on AgentActivityErrorContent {
              body
            }
          }
        }
      }
    }
  `;

  const result = await linearRequest(
    query,
    {
      input: {
        agentSessionId: sessionId,
        content: { type, body },
      },
    },
    env
  );

  console.log(`emitActivity(${type}):`, JSON.stringify(result));
  return result;
}

async function getSessionState(
  sessionId: string,
  env: Env
): Promise<unknown> {
  const query = `
    query AgentSessionState($id: String!) {
      agentSession(id: $id) {
        id
        status
      }
    }
  `;

  const result = await linearRequest(query, { id: sessionId }, env);
  console.log("agentSession state:", JSON.stringify(result));
  return result;
}
