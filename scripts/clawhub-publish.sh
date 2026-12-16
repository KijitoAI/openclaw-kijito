#!/bin/sh
# Publishes the checked-out commit to ClawHub with the listing's topics.
# Run from a clean checkout of the release commit, after `npm run build`.
# Extra arguments pass through to clawhub, e.g. --dry-run --json to preview without uploading.
set -eu
cd "$(dirname "$0")/.."

# Search terms people use for this kind of plugin; ClawHub shows them as the listing's topics.
TOPICS="Agent Memory,Persistent Memory,Long Term Memory,Memory Recall,Semantic Search"

exec npx -y clawhub package publish . \
  --topics "$TOPICS" \
  --source-repo KijitoAI/openclaw-kijito \
  --source-commit "$(git rev-parse HEAD)" \
  "$@"
