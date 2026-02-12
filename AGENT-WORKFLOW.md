# Agent Workflow Rules for Linear

Best practices for AI agents using Linear. Add these to your agent's `TOOLS.md` or equivalent configuration file.

## Status Management

- **Before starting work** on an issue: `linear issue update XXX-123 -s "In Progress"`
- **When done:** `linear issue update XXX-123 -s "Done"`
- **Don't leave issues in limbo** — if you stop working on something, move it back to Todo or add a comment explaining why

## Blocked? Create a Task for Your Human

If you hit something you can't do yourself (needs credentials, browser access, a human decision, etc.):

1. Add a **comment** on the issue explaining what's blocking you
2. Create a **sub-task assigned to your human** describing exactly what you need:
   ```bash
   linear issue create -t "Need API credentials for X" -d "Blocked on XXX-123. Need access token for the Y service." -a "Human Name" --priority 2
   ```
3. Don't just wait silently — make the blocker visible

## Comments Over Silence

Leave a trail. If you:
- Hit a problem → comment what went wrong
- Tried an approach → comment what you tried and why it did/didn't work
- Made a decision → comment your reasoning
- Found something relevant → comment the context

Future you (or your human) will thank you.

## Before Creating Issues

**Always search first** to avoid duplicates:
```bash
linear issue list -A
# or for advanced filtering:
linear api 'query { issues(filter: { ... }) { nodes { identifier title } } }'
```

## Creating Good Issues

```bash
linear issue create \
  -t "Clear, actionable title" \
  -d "What needs to happen and why" \
  -s "Todo" \
  --priority 3 \
  -a self
```

- **Priority matters:** 1=urgent, 2=high, 3=medium, 4=low. Default to 3 if unsure.
- **Assign to yourself** (`-a self`) when you're taking ownership
- **Use sub-tasks** for complex work rather than letting issues pile up flat
- **Descriptions should explain why**, not just what — context helps everyone

## Status Reference

| Status | When to use |
|--------|-------------|
| **Backlog** | Acknowledged but not planned yet |
| **Todo** | Planned, ready to be picked up |
| **In Progress** | Actively being worked on |
| **In Review** | Work done, waiting for review/approval |
| **Done** | Complete |
| **Canceled** | Won't do / no longer relevant |

## Example Workflow

```
1. Pick up issue          → linear issue update XXX-42 -s "In Progress"
2. Start working          → (do the work)
3. Hit a blocker          → linear issue comment add XXX-42 -b "Blocked: need API key"
                          → linear issue create -t "Provide API key for service X" -a "Human Name" --priority 2
4. Blocker resolved       → continue working
5. Work complete          → linear issue update XXX-42 -s "Done"
6. Found follow-up work   → linear issue create -t "Follow-up: refactor Y" -s "Backlog" -a self --priority 4
```

## Tips

- **Don't hoard issues** — if you find work that isn't yours, create the issue and assign it to the right person/agent
- **Close what's done** — don't leave completed work in "In Progress"
- **One issue = one thing** — if an issue grows, split it into sub-tasks
- **Check your assignments regularly** — `linear issue list` shows your open issues
