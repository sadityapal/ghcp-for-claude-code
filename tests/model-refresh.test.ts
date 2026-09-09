import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test"
import { Hono } from "hono"

import type { Model, ModelsResponse } from "~/services/copilot/get-models"

import { HTTPError } from "~/lib/error"
import { findEndpointModelWithRefresh } from "~/lib/models"
import { state } from "~/lib/state"
import {
  cacheModels,
  MODEL_MISS_REFRESH_COOLDOWN_MS,
  MODEL_REFRESH_INTERVAL_MS,
  startModelRefreshLoop,
  stopModelRefreshLoop,
} from "~/lib/utils"
import { completionRoutes } from "~/routes/chat-completions/route"
import { responsesRoutes } from "~/routes/responses/route"

const originalFetch = globalThis.fetch
const originalState = {
  accountType: state.accountType,
  copilotApiUrl: state.copilotApiUrl,
  copilotToken: state.copilotToken,
  lastRequestTimestamp: state.lastRequestTimestamp,
  manualApprove: state.manualApprove,
  models: state.models,
  rateLimitSeconds: state.rateLimitSeconds,
  rateLimitWait: state.rateLimitWait,
  verbose: state.verbose,
  vsCodeDeviceId: state.vsCodeDeviceId,
  vsCodeSessionId: state.vsCodeSessionId,
  vsCodeVersion: state.vsCodeVersion,
}

const createModel = (
  id: string,
  supportedEndpoints: Array<string> = ["/responses", "ws:/responses"],
): Model => ({
  capabilities: {
    family: id,
    limits: {
      max_context_window_tokens: 1_000_000,
      max_output_tokens: 128_000,
      max_prompt_tokens: 872_000,
    },
    object: "model_capabilities",
    supports: {
      parallel_tool_calls: true,
      reasoning_effort: ["low", "medium", "high", "xhigh", "max"],
      streaming: true,
      structured_outputs: true,
      tool_calls: true,
      vision: true,
    },
    tokenizer: "o200k_base",
    type: "chat",
  },
  id,
  model_picker_enabled: true,
  name: id,
  object: "model",
  preview: false,
  supported_endpoints: supportedEndpoints,
  vendor: "OpenAI",
  version: id,
})

const createModels = (...models: Array<Model>): ModelsResponse => ({
  data: models,
  object: "list",
})

const throwUninitializedDeferredResponse = (_response: Response): never => {
  throw new Error("Deferred response was resolved before initialization")
}

const createDeferredResponse = () => {
  let resolveResponse: (response: Response) => void =
    throwUninitializedDeferredResponse
  const promise = new Promise<Response>((resolve) => {
    resolveResponse = resolve
  })
  return { promise, resolve: resolveResponse }
}

const getRequestUrl = (input: string | URL | Request): string => {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.href
  return input.url
}

const astra = createModel("gpt-6-astra")
const existingModel = createModel("gpt-existing")
let testTime = Date.now()

const createResponsesApp = () => {
  const app = new Hono()
  app.route("/v1/responses", responsesRoutes)
  return app
}

const createChatCompletionsApp = () => {
  const app = new Hono()
  app.route("/v1/chat/completions", completionRoutes)
  return app
}

const requestAstraResponse = (app: Hono) =>
  app.request("/v1/responses", {
    body: JSON.stringify({
      input: "hello",
      model: "gpt-6-astra",
    }),
    headers: { "content-type": "application/json" },
    method: "POST",
  })

const successfulResponse = {
  id: "resp-test",
  object: "response",
  created_at: 0,
  model: "gpt-6-astra",
  output: [],
  output_text: "",
  status: "completed",
  error: null,
  incomplete_details: null,
  instructions: null,
  metadata: null,
  parallel_tool_calls: true,
  temperature: null,
  tool_choice: "auto",
  tools: [],
  top_p: null,
}

beforeEach(() => {
  testTime += MODEL_MISS_REFRESH_COOLDOWN_MS + 1
  setSystemTime(testTime)
  stopModelRefreshLoop()
  state.accountType = "individual"
  state.copilotApiUrl = "https://copilot.test"
  state.copilotToken = "test-token"
  state.lastRequestTimestamp = undefined
  state.manualApprove = false
  state.models = createModels(existingModel)
  state.rateLimitSeconds = undefined
  state.rateLimitWait = false
  state.verbose = false
  state.vsCodeDeviceId = "device-1"
  state.vsCodeSessionId = "session-1"
  state.vsCodeVersion = "1.0.0"
})

afterEach(() => {
  setSystemTime()
  stopModelRefreshLoop()
  state.accountType = originalState.accountType
  state.copilotApiUrl = originalState.copilotApiUrl
  state.copilotToken = originalState.copilotToken
  state.lastRequestTimestamp = originalState.lastRequestTimestamp
  state.manualApprove = originalState.manualApprove
  state.models = originalState.models
  state.rateLimitSeconds = originalState.rateLimitSeconds
  state.rateLimitWait = originalState.rateLimitWait
  state.verbose = originalState.verbose
  state.vsCodeDeviceId = originalState.vsCodeDeviceId
  state.vsCodeSessionId = originalState.vsCodeSessionId
  state.vsCodeVersion = originalState.vsCodeVersion
  ;(globalThis as { fetch: typeof fetch }).fetch = originalFetch
  mock.restore()
})

describe("model catalog refresh", () => {
  test("deduplicates concurrent refreshes and replaces the cache atomically", async () => {
    const deferredResponse = createDeferredResponse()
    const fetchMock = mock(() => deferredResponse.promise)
    ;(globalThis as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const firstRefresh = cacheModels()
    const secondRefresh = cacheModels()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(state.models?.data.map((model) => model.id)).toEqual([
      "gpt-existing",
    ])

    deferredResponse.resolve(
      new Response(JSON.stringify(createModels(astra)), {
        headers: { "content-type": "application/json" },
      }),
    )
    await Promise.all([firstRefresh, secondRefresh])

    expect(state.models?.data.map((model) => model.id)).toEqual(["gpt-6-astra"])
  })

  test("retains the last good catalog when a refresh fails", async () => {
    const cachedModels = state.models
    const fetchMock = mock(() =>
      Promise.resolve(new Response("catalog unavailable", { status: 503 })),
    )
    ;(globalThis as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    let refreshError: unknown
    try {
      await cacheModels()
    } catch (error) {
      refreshError = error
    }

    expect(refreshError).toBeInstanceOf(HTTPError)
    expect(state.models).toBe(cachedModels)
  })

  test("schedules one refresh every 30 minutes without overlapping", async () => {
    const callbacks: Array<() => Promise<void>> = []
    spyOn(globalThis, "clearTimeout").mockImplementation(() => {})
    const setTimeoutMock = spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: () => Promise<void>,
      delay?: number,
    ) => {
      expect(delay).toBe(MODEL_REFRESH_INTERVAL_MS)
      callbacks.push(callback)
      return callbacks.length as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout)
    const deferredResponse = createDeferredResponse()
    const fetchMock = mock(() => deferredResponse.promise)
    ;(globalThis as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    startModelRefreshLoop()

    expect(setTimeoutMock).toHaveBeenCalledTimes(1)
    expect(callbacks).toHaveLength(1)

    const refresh = callbacks[0]()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(setTimeoutMock).toHaveBeenCalledTimes(1)

    deferredResponse.resolve(
      new Response(JSON.stringify(createModels(existingModel, astra)), {
        headers: { "content-type": "application/json" },
      }),
    )
    await refresh

    expect(setTimeoutMock).toHaveBeenCalledTimes(2)
  })

  test("refreshes once when a requested model is missing", async () => {
    const fetchMock = mock(() =>
      Promise.resolve(
        new Response(JSON.stringify(createModels(existingModel, astra)), {
          headers: { "content-type": "application/json" },
        }),
      ),
    )
    ;(globalThis as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const selectedModel = await findEndpointModelWithRefresh("gpt-6-astra")

    expect(selectedModel?.id).toBe("gpt-6-astra")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test("does not refresh when the requested model is already cached", async () => {
    const fetchMock = mock(() => Promise.reject(new Error("unexpected fetch")))
    ;(globalThis as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const selectedModel = await findEndpointModelWithRefresh("gpt-existing")

    expect(selectedModel?.id).toBe("gpt-existing")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("does not repeatedly refresh the same missing model within one minute", async () => {
    const fetchMock = mock(() =>
      Promise.resolve(
        new Response(JSON.stringify(createModels(existingModel)), {
          headers: { "content-type": "application/json" },
        }),
      ),
    )
    ;(globalThis as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    expect(await findEndpointModelWithRefresh("gpt-unknown")).toBeUndefined()
    expect(await findEndpointModelWithRefresh("gpt-unknown")).toBeUndefined()

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe("Astra Responses routing", () => {
  test("discovers Astra from a stale cache and forwards max reasoning", async () => {
    let forwardedPayload: Record<string, unknown> | undefined
    const fetchMock = mock(
      (input: string | URL | Request, init?: RequestInit) => {
        const url = getRequestUrl(input)
        if (url.endsWith("/models")) {
          return Promise.resolve(
            new Response(JSON.stringify(createModels(existingModel, astra)), {
              headers: { "content-type": "application/json" },
            }),
          )
        }
        if (url.endsWith("/responses")) {
          if (typeof init?.body !== "string") {
            return Promise.reject(new Error("Expected a JSON request body"))
          }
          forwardedPayload = JSON.parse(init.body) as Record<string, unknown>
          return Promise.resolve(
            new Response(JSON.stringify(successfulResponse), {
              headers: { "content-type": "application/json" },
            }),
          )
        }
        return Promise.reject(new Error(`Unexpected request: ${url}`))
      },
    )
    ;(globalThis as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const response = await createResponsesApp().request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "gpt-6-astra",
        reasoning: { effort: "max" },
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(forwardedPayload?.model).toBe("gpt-6-astra")
    expect(forwardedPayload?.reasoning).toEqual({ effort: "max" })
  })

  test("keeps the unsupported-model response after a successful refresh", async () => {
    const fetchMock = mock(() =>
      Promise.resolve(
        new Response(JSON.stringify(createModels(existingModel)), {
          headers: { "content-type": "application/json" },
        }),
      ),
    )
    ;(globalThis as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const response = await createResponsesApp().request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "gpt-unknown",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(400)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await response.json()).toEqual({
      error: {
        message:
          "This model does not support the responses endpoint. Please choose a different model.",
        type: "invalid_request_error",
      },
    })
  })

  test("surfaces an upstream catalog failure instead of reporting unsupported", async () => {
    const fetchMock = mock(() =>
      Promise.resolve(new Response("catalog unavailable", { status: 503 })),
    )
    ;(globalThis as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const response = await createResponsesApp().request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "gpt-6-astra",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(503)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test("returns the same catalog failure to concurrent requests", async () => {
    const deferredResponse = createDeferredResponse()
    const fetchMock = mock(() => deferredResponse.promise)
    ;(globalThis as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const app = createResponsesApp()
    const firstResponsePromise = requestAstraResponse(app)
    const secondResponsePromise = requestAstraResponse(app)
    deferredResponse.resolve(
      new Response("catalog unavailable", { status: 503 }),
    )

    const responses = await Promise.all([
      firstResponsePromise,
      secondResponsePromise,
    ])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(responses.map((response) => response.status)).toEqual([503, 503])
    expect(
      await Promise.all(responses.map((response) => response.json())),
    ).toEqual([
      {
        error: {
          message: "catalog unavailable",
          type: "error",
        },
      },
      {
        error: {
          message: "catalog unavailable",
          type: "error",
        },
      },
    ])
  })
})

describe("Chat Completions refresh fallback", () => {
  test("forwards an unknown model when catalog refresh is unavailable", async () => {
    const fetchMock = mock((input: string | URL | Request) => {
      const url = getRequestUrl(input)
      if (url.endsWith("/models")) {
        return Promise.resolve(
          new Response("catalog unavailable", { status: 503 }),
        )
      }
      if (url.endsWith("/chat/completions")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              choices: [],
              created: 0,
              id: "chatcmpl-test",
              model: "gpt-unknown",
              object: "chat.completion",
            }),
            { headers: { "content-type": "application/json" } },
          ),
        )
      }
      return Promise.reject(new Error(`Unexpected request: ${url}`))
    })
    ;(globalThis as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const response = await createChatCompletionsApp().request(
      "/v1/chat/completions",
      {
        body: JSON.stringify({
          messages: [{ content: "hello", role: "user" }],
          model: "gpt-unknown",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      },
    )

    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
