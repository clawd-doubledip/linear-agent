---
name: linear-agent
description: Connect OpenClaw agents to Linear as agent users. Respond to @mentions on issues, create/update issues, manage projects. Uses a Cloudflare Worker for webhooks and a local bridge for routing. Use when the user wants to set up Linear integration, respond to Linear mentions, or manage Linear issues/projects.
---

# Linear Agent Skill

Integrates your OpenClaw agent with Linear. The agent appears as a team member, responds to @mentions, and can manage issues/projects via the API.

## Architecture

```
Linear @mention → Webhook → Cloudflare Worker (KV queue)
    → Local bridge (polls every 30s) → OpenClaw /v1/chat/completions
    → Bridge → CF Worker → Linear response
```

## Setup

Full setup guide: read [GUIDE.md](GUIDE.md)

Quick summary:
1. Create Linear OAuth app with agent session webhooks
2. Deploy Cloudflare Worker (`worker/src/index.ts`)
3. OAuth install at `https://your-worker.workers.dev/oauth/install`
4. Enable OpenClaw chat completions: `gateway.http.endpoints.chatCompletions.enabled: true`
5. Configure `.env` with tokens and secrets
6. Run `node bridge.mjs` (or install as launchd/systemd service)

## Managing Linear Issues

Use the CLI wrapper for read/write operations:

```bash
# Requires linear-claude-skill installed in ./linear-skill/
# Install: git clone https://github.com/wrsmith108/linear-claude-skill ./linear-skill && cd linear-skill && npm install

bash linear-cli.sh <command> [args]
```

### Common commands

```bash
# List projects
bash linear-cli.sh list-projects

# Create an issue in a project
bash linear-cli.sh create-issue "Project Name" "Issue title" "Description" --priority 2

# Update issue status
bash linear-cli.sh status Done ANT-123
bash linear-cli.sh wip ANT-124

# Create sub-issues
bash linear-cli.sh create-sub-issue ANT-100 "Sub-task title" "Description"

# Project updates
bash linear-cli.sh create-project-update "Project Name" "## Update\n\nProgress report here"

# Show current agent identity
bash linear-cli.sh whoami
```

### Direct GraphQL

For operations not covered by the CLI, use the Linear GraphQL API directly:

```bash
LINEAR_API_KEY=$(grep LINEAR_ACCESS_TOKEN .env | cut -d= -f2)

node -e "
fetch('https://api.linear.app/graphql', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer $LINEAR_API_KEY' },
  body: JSON.stringify({ query: 'YOUR_QUERY_HERE' })
}).then(r => r.json()).then(d => console.log(JSON.stringify(d, null, 2)));
"
```

## Responding to Linear Mentions

When the bridge delivers a Linear mention, the prompt includes:
- Issue identifier and title
- Action type (`created` or `prompted`)
- Full thread context (comments, descriptions)

The agent responds via the chat completions endpoint. Each issue gets a persistent session (`user: "linear:ANT-1"`) so the agent retains context across multiple mentions on the same issue.

## Bridge Management

```bash
# Check if bridge is running (macOS)
launchctl list com.openclaw.linear-bridge

# View logs
tail -f /tmp/linear-bridge.log

# Restart
launchctl unload ~/Library/LaunchAgents/com.openclaw.linear-bridge.plist
launchctl load ~/Library/LaunchAgents/com.openclaw.linear-bridge.plist
```

## Key Files

- `bridge.mjs` — Local polling bridge
- `respond.mjs` — Standalone response utility
- `linear-cli.sh` — CLI wrapper for Linear SDK
- `worker/src/index.ts` — Cloudflare Worker
- `.env` — Tokens and secrets (never commit)
- `GUIDE.md` — Complete setup walkthrough

## Known Limitations

- OAuth token expires every 24h (refresh mechanism needed)
- Agent accounts can't join teams/projects as members (responds to @mentions workspace-wide)
- "Thinking" indicator must fire within 10s (handled by CF Worker automatically)
- Agent accounts don't count as billable Linear seats
