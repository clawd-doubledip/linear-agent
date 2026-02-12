# Linear Agent for OpenClaw

Connect your [OpenClaw](https://github.com/openclaw/openclaw) AI agent to [Linear](https://linear.app). Your agent gets its own identity in your workspace — @mention it on any issue and it responds with full context.

![Linear agent responding to a mention](https://img.shields.io/badge/Linear-Agent-5E6AD2?style=flat&logo=linear&logoColor=white)

## What it does

- **Agent identity in Linear** — appears with its own name and avatar (agent account, not a team member)
- **@mention to interact** — mention the agent on any issue, it reads the full thread and responds
- **"Thinking" indicator** — shows immediately so users know the agent received the mention
- **Persistent sessions** — each issue gets its own conversation history
- **Full API access** — agent can create issues, update statuses, post comments, manage projects

## How it works

```
Linear @mention
    → Webhook → Cloudflare Worker (receives, buffers in KV)
    → Bridge (polls every 30s) → OpenClaw Gateway
    → Agent processes with full context
    → Bridge → CF Worker → Linear response
```

The Cloudflare Worker acts as a webhook receiver and message queue. A local bridge script polls for events and routes them through your OpenClaw gateway. Your gateway stays private — no tunnels or public exposure needed.

## Quick start

1. **Create a Linear OAuth app** with agent session webhooks enabled
2. **Deploy the Cloudflare Worker** (`worker/src/index.ts`)
3. **Run OAuth install** to activate the agent in your workspace
4. **Enable OpenClaw chat completions** endpoint
5. **Run the bridge** (`node bridge.mjs`)

👉 **[Full setup guide →](GUIDE.md)**

## Project structure

```
├── GUIDE.md              # Complete setup guide
├── SKILL.md              # OpenClaw skill definition
├── bridge.mjs            # Local bridge (polls queue → OpenClaw → Linear)
├── respond.mjs           # Standalone response utility
├── .env.example          # Environment variables template
└── worker/
    ├── src/index.ts      # Cloudflare Worker source
    └── wrangler.toml     # Worker configuration
```

For day-to-day issue management, install the [`linear` CLI](https://github.com/schpet/linear-cli) (`brew install schpet/tap/linear`) or the [openclaw-linear skill](https://clawhub.com/skills/openclaw-linear) (`clawhub install openclaw-linear`).

## Requirements

- [OpenClaw](https://github.com/openclaw/openclaw) running locally
- [Cloudflare](https://cloudflare.com) account (free tier works)
- [Linear](https://linear.app) workspace
- Node.js 20+
- [`linear` CLI](https://github.com/schpet/linear-cli) (optional but recommended): `brew install schpet/tap/linear`

## Agent accounts

Linear agent accounts (created via OAuth with `actor=app`) don't count as billable seats. They can be @mentioned on any issue workspace-wide but can't be added as project/team members.

## License

MIT
