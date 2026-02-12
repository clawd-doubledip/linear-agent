/**
 * Linear Agent Webhook Worker
 *
 * Receives Linear agent session webhooks, verifies signatures,
 * and forwards tasks to OpenClaw for processing.
 */

interface Env {
  LINEAR_CLIENT_ID: string;
  LINEAR_CLIENT_SECRET: string;
  LINEAR_WEBHOOK_SIGNING_SECRET: string;
  LINEAR_ACCESS_TOKEN: string;
  OPENCLAW_GATEWAY_URL: string;
  OPENCLAW_GATEWAY_TOKEN: string;
  OPENCLAW_AGENT_ID: string;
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

    // Webhook endpoint
    if (url.pathname === "/webhook" && request.method === "POST") {
      return handleWebhook(request, env);
    }

    // Health check
    if (url.pathname === "/") {
      return new Response(JSON.stringify({ status: "ok", agent: "clawd" }), {
        headers: { "content-type": "application/json" },
      });
    }

    return new Response("Not found", { status: 404 });
  },
};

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
  if (!code) {
    return new Response("Missing code parameter", { status: 400 });
  }

  const redirectUri = `${url.origin}/oauth/callback`;

  const tokenRes = await fetch("https://api.linear.app/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: env.LINEAR_CLIENT_ID,
      client_secret: env.LINEAR_CLIENT_SECRET,
      redirect_uri: redirectUri,
      code,
    }),
  });

  const tokenData = (await tokenRes.json()) as Record<string, unknown>;

  if (!tokenRes.ok) {
    return new Response(
      `Token exchange failed: ${JSON.stringify(tokenData)}`,
      { status: 400 }
    );
  }

  // Display the token so you can save it as a secret
  return new Response(
    `✅ OAuth install successful!\n\n` +
      `Access token: ${tokenData.access_token}\n\n` +
      `Save this as a Wrangler secret:\n` +
      `  wrangler secret put LINEAR_ACCESS_TOKEN\n\n` +
      `Also add it to your .env file.\n\n` +
      `Full response:\n${JSON.stringify(tokenData, null, 2)}`,
    { headers: { "content-type": "text/plain" } }
  );
}

// ── Webhook ────────────────────────────────────────────────────────

async function handleWebhook(request: Request, env: Env): Promise<Response> {
  const body = await request.text();

  // Verify webhook signature
  const signature = request.headers.get("linear-signature");
  if (!signature) {
    return new Response("Missing signature", { status: 401 });
  }

  const valid = await verifySignature(body, signature, env.LINEAR_WEBHOOK_SIGNING_SECRET);
  if (!valid) {
    return new Response("Invalid signature", { status: 401 });
  }

  const payload = JSON.parse(body);
  console.log("Webhook received:", payload.type, payload.action);

  // Handle agent session events
  if (payload.type === "AgentSessionEvent") {
    await handleAgentSession(payload, env);
  }

  // Always respond quickly (Linear expects <5s)
  return new Response("ok", { status: 200 });
}

async function verifySignature(
  body: string,
  signature: string,
  secret: string
): Promise<boolean> {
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

// ── Agent Session Handling ─────────────────────────────────────────

async function handleAgentSession(
  payload: Record<string, any>,
  env: Env
): Promise<void> {
  const { action, agentSession } = payload;
  const sessionId = agentSession?.id;
  const issue = agentSession?.issue;

  // Immediately emit a "thinking" activity so Linear doesn't mark us unresponsive
  if (sessionId && env.LINEAR_ACCESS_TOKEN) {
    await emitThought(sessionId, "Processing this now...", env);
  }

  if (action === "created") {
    // New delegation or mention — build context and forward to OpenClaw
    const promptContext = payload.promptContext || "";
    const issueTitle = issue?.title || "Unknown issue";
    const issueId = issue?.identifier || "";

    const message =
      `[Linear Agent Session] Issue ${issueId}: ${issueTitle}\n\n` +
      `Action: ${action}\n` +
      `Session: ${sessionId}\n\n` +
      `Context:\n${promptContext}`;

    await forwardToOpenClaw(message, sessionId, env);
  } else if (action === "prompted") {
    // User sent a follow-up message
    const userMessage = payload.agentActivity?.body || "";
    const message =
      `[Linear Agent Session] Follow-up on session ${sessionId}\n\n` +
      `User message: ${userMessage}`;

    await forwardToOpenClaw(message, sessionId, env);
  }
}

async function emitThought(
  sessionId: string,
  thought: string,
  env: Env
): Promise<void> {
  const query = `
    mutation CreateAgentActivity($input: AgentActivityCreateInput!) {
      agentActivityCreate(input: $input) {
        success
      }
    }
  `;

  await fetch("https://api.linear.app/graphql", {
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
          thought: { body: thought },
        },
      },
    }),
  });
}

async function emitResponse(
  sessionId: string,
  responseBody: string,
  env: Env
): Promise<void> {
  const query = `
    mutation CreateAgentActivity($input: AgentActivityCreateInput!) {
      agentActivityCreate(input: $input) {
        success
      }
    }
  `;

  await fetch("https://api.linear.app/graphql", {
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
          response: { body: responseBody },
        },
      },
    }),
  });
}

async function forwardToOpenClaw(
  message: string,
  sessionId: string,
  env: Env
): Promise<void> {
  // Forward to OpenClaw gateway as a wake event or cron job
  // For now, log it — we'll wire this up once the gateway integration is ready
  console.log(`Forwarding to OpenClaw: ${message.substring(0, 200)}...`);

  // TODO: Call OpenClaw gateway API to trigger agent session
  // This will be: POST to OPENCLAW_GATEWAY_URL with the task message
  // The agent processes it and we call emitResponse() with the result
}
