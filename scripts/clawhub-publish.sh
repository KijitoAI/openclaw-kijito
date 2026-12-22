#!/bin/sh
# Publishes the checked-out commit to ClawHub with the listing's topics.
# Run from a clean checkout of the release commit (a fresh worktree, never a working copy with edits):
# the script refuses a dirty tree, then installs and builds from that commit, so the uploaded dist/
# is what --source-commit names.
# Extra arguments pass through to clawhub, e.g. --dry-run --json to preview without uploading.
set -eu
cd "$(dirname "$0")/.."

# The ClawHub CLI version this recipe was checked against (it has --topics, --source-repo, --source-commit).
CLAWHUB_VERSION="0.28.0"
# Search terms people use for this kind of plugin (herald's measured list, in order); ClawHub shows them as
# the listing's topics. ClawHub caps a listing at five (measured 2026-12-22: "Topics are limited to 5"), so these
# are the first five of herald's seven; Session Continuity and Memory were dropped.
TOPICS="Agent Memory,Persistent Memory,Long Term Memory,Memory Recall,Semantic Search"

if [ -n "$(git status --porcelain)" ]; then
  echo "clawhub-publish: the working tree has uncommitted or untracked changes; publish from a clean checkout of the release commit." >&2
  exit 1
fi

npm ci
npm run build

if [ -n "$(git status --porcelain)" ]; then
  echo "clawhub-publish: installing or building changed tracked files; refusing to publish a tree that is not the commit." >&2
  exit 1
fi

exec npx -y "clawhub@$CLAWHUB_VERSION" package publish . \
  --topics "$TOPICS" \
  --source-repo KijitoAI/openclaw-kijito \
  --source-commit "$(git rev-parse HEAD)" \
  "$@"
