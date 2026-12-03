---
description: Turn Metaphor's automatic capture on or off, see where it stands, or forget what a session captured.
argument-hint: "[status | on | allow | off | forget-session]"
disable-model-invocation: true
allowed-tools: Bash(node *)
---

!`node "${CLAUDE_PLUGIN_ROOT}/dist/command-main.mjs" --data "${CLAUDE_PLUGIN_DATA}" --session "${CLAUDE_SESSION_ID}" -- '$0' '$1'`

Show the person the text above as it is, and nothing more. Don't run any command yourself, and never turn capture on.
