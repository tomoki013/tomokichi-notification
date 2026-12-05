#!/bin/sh
set -eu
umask 077

if [ -e .env.sample.local ]; then
  printf '%s\n' 'Sample credentials already exist in .env.sample.local.' >&2
  exit 1
fi

pnpm admin migrate
printf '%s\n' '{"label":"Sample Service"}' | pnpm admin config-put services sample -
printf '%s\n' '{"label":"Mock Inbox","provider":"mock","address":"inbox"}' | pnpm admin config-put providers inbox -
printf '%s\n' '{"label":"Plain","text":"{{title}}\n{{body}}"}' | pnpm admin config-put templates plain -
printf '%s\n' '{"label":"Sample Events","service":"sample","event":"*","destination":"inbox","template":"plain"}' |
  pnpm admin config-put routing sample -
key=$(node packages/cli/index.ts service-key sample)
if [ "${#key}" -ne 43 ]; then
  printf '%s\n' 'The CLI did not return a sample key.' >&2
  exit 1
fi
{
  printf 'NOTIFICATION_URL=http://127.0.0.1:8787\n'
  printf 'NOTIFICATION_KEY=%s\n' "$key"
} > .env.sample.local
