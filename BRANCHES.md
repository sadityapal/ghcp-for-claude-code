# Branch guide

This repo is a patched fork of [`caozhiyuan/copilot-api`](https://github.com/caozhiyuan/copilot-api)
with three Claude Code-specific fixes applied on top:

1. **`/effort` slash command flows end-to-end.** Hyphenate Anthropic model
   IDs we advertise (`4.7` → `4-7`) so Claude Code's client-side capability
   check accepts them and sends `output_config.effort` instead of stripping
   it. `findEndpointModel` reverses the rewrite on the inbound request.
2. **Server honors client `output_config.effort`.** `prepareMessagesApiPayload`
   prefers the client's effort over the proxy's per-model config default.
   Falls back through `thinking.budget_tokens` for older clients.
3. **"Opus 4.7 (1M context)" picker routes to the long-context variant.**
   Claude Code sends the same model ID for both 200k and 1M variants;
   the 1M selection is signalled via `anthropic-beta: context-1m-2025-08-07`.
   Handler now swaps to the `*-1m-internal` model when that header is
   present and a long-context sibling exists.

See commit `b371f90` on `main` for the full diff and rationale.

## Branches

### `main` (default)

The clean, minimal version: upstream `caozhiyuan` @ `6db9538` + our single
commit `b371f90`. This is what you build the docker image from.

```bash
docker build -t copilot-api-patched:v2-lint-fix .
```

Build/run instructions live in the `Dockerfile` as comments, covering
Linux/macOS, PowerShell, and Git Bash/WSL.

### `feat/effort-1m-routing`

Our work cherry-picked on top of 34 upstream commits from
[`sadityapal/copilot-api-claude-code`](https://github.com/sadityapal/copilot-api-claude-code)'s
`dev` branch (version bumps through 1.9.15, deferred-content streaming
in tool calls, `parseProviderModelAlias`, a `[1m]` suffix transform on
advertised model IDs, ESLint config refresh, etc.).

One semantic merge was needed in `src/routes/models/route.ts` — both
upstream and our work transform the advertised `id` field, so both
transforms now compose:

```ts
const hyphenatedId = hyphenateAnthropicModelId(model.id)
return {
  ...model,
  id: is1m ? `${hyphenatedId}[1m]` : hyphenatedId,
  // ...
}
```

Use this branch as the integration point if you ever want to pull
`caozhiyuan` (or the older sadityapal fork) churn forward.

### `backup/pre-lint-stash`

A `lint-staged` safety snapshot (commit `2921d27`, "WIP on dev:...")
created automatically just before `eslint --fix` ran during our original
commit on `main`. Contains the same code as `b371f90` but in its
pre-format state.

Practically nobody should need this — it's insurance in case the
auto-format ever turns out to have changed behavior, not just style.
Safe to delete if you want to tidy up the branch list.

## Diagnostic logs

The patched proxy writes three `consola.info` log lines per request, all
prefixed with `[diag-...]`. They are the canary for regressions:

- `[diag-resolve]` — `requested=` / `resolved=` / `anthropic-beta=`
- `[diag-in]` — incoming model / thinking / output_config / max_tokens /
  tool_choice exactly as the client sent them
- `[diag-out]` — final effort tier + `source=` (`client` means the
  client's `/effort` flowed through; `config` means it fell back to the
  proxy default — which is the smoking gun for "/effort stopped working")

## Escape hatches

If a future Claude Code release breaks the model-name pattern matcher
and `[diag-out]` starts showing `source=config`:

- Set `CLAUDE_CODE_ALWAYS_ENABLE_EFFORT=1` in the Claude Code env.
  Bypasses the client's model-name check entirely.
- Check whether Anthropic shipped a new family the matcher doesn't
  recognize. Hyphenation can't help in that case.
- If the version pattern changed (e.g. three segments like `4.7.1`),
  update the regex in `src/routes/models/route.ts` and the inverse
  in `src/lib/models.ts`.

See `dev/.claude/settings.json` for an example client config (the
`_CLAUDE_CODE_ALWAYS_ENABLE_EFFORT` key is intentionally underscore-
prefixed so it's inert until renamed).
