#!/usr/bin/env bash
set -euo pipefail

cd /app

cleanup() {
  if [[ -n "${AI_PID:-}" ]]; then
    kill "${AI_PID}" 2>/dev/null || true
  fi
}

trap cleanup EXIT INT TERM

python -m uvicorn backend.main:app --host 127.0.0.1 --port 8011 &
AI_PID=$!

exec node backend/server.js
