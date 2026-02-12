#!/bin/bash
# Wrapper for linear-ops.ts that auto-loads the OAuth token
export LINEAR_API_KEY=$(grep LINEAR_ACCESS_TOKEN /Users/antonadmin/.openclaw/workspace/linear-agent/.env | cut -d= -f2)
cd /Users/antonadmin/.openclaw/workspace/linear-agent/linear-skill
exec npx tsx scripts/linear-ops.ts "$@"
