import { Hono } from "hono"

import { forwardError } from "~/lib/error"
import { state } from "~/lib/state"
import { cacheModels } from "~/lib/utils"

export const modelRoutes = new Hono()

// Rewrite version dots to hyphens in Anthropic model IDs we advertise to
// the client.
//
// Why: Claude Code only sends `output_config.effort` (the /effort slash
// command) when its internal capability check accepts the model name.
// That check matches HYPHENATED substrings — `claude-opus-4-7`,
// `claude-sonnet-4-6`, etc. Copilot publishes IDs with DOTS in the
// version (`claude-opus-4.7-1m-internal`), which the matcher rejects, so
// the client silently strips `effort` before sending. Rewriting `4.7` →
// `4-7` here makes the matcher accept it. `findEndpointModel` reverses
// the transform on the inbound request before forwarding to Copilot.
//
// If /effort stops flowing (proxy log shows `source=config` instead of
// `source=client`):
//   - Check whether Anthropic shipped a new family the client matcher
//     doesn't recognize yet. The hyphenation can't help in that case.
//   - Escape hatch: set `CLAUDE_CODE_ALWAYS_ENABLE_EFFORT=1` in the
//     Claude Code env. That bypasses the model-name check entirely.
//   - If the version pattern changed (e.g. three segments like `4.7.1`),
//     update the regex below.
const hyphenateAnthropicModelId = (id: string): string => {
  return id.replace(/^(claude-(?:opus|sonnet|haiku)-)(\d+)\.(\d+)/, "$1$2-$3")
}

modelRoutes.get("/", async (c) => {
  try {
    if (!state.models) {
      // This should be handled by startup logic, but as a fallback.
      await cacheModels()
    }

    const models = state.models?.data.map((model) => {
      // limits is typed as required but is missing for embedding models at runtime
      const is1m =
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        model.capabilities.limits?.max_context_window_tokens === 1_000_000
      const hyphenatedId = hyphenateAnthropicModelId(model.id)
      return {
        ...model,
        id: is1m ? `${hyphenatedId}[1m]` : hyphenatedId,
        object: "model",
        type: "model",
        created: 0, // No date available from source
        created_at: new Date(0).toISOString(), // No date available from source
        owned_by: model.vendor,
        display_name: model.name,
      }
    })

    return c.json({
      object: "list",
      data: models,
      has_more: false,
    })
  } catch (error) {
    return await forwardError(c, error)
  }
})
