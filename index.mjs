// Puter (puter.com) as a magpie / OpenCode provider.
//
// Puter has no OpenAI-compatible endpoint for account tokens (its
// /puterai/openai/v1 answers "only available to user sessions"), so this
// plugin speaks Puter's own driver protocol: POST /drivers/call with the
// account's auth token, and an NDJSON reply that is translated here into the
// OpenAI chat-completion SSE the AI SDK expects. The model catalog is Puter's
// public /puterai/chat/models/details; the account card is /metering/usage.
import {
  DRIVERS,
  PROVIDER,
  PuterError,
  authToken,
  chatOnce,
  configModel,
  decodeModels,
  fetchModels,
  metering,
  runtimeModel,
  streamChat,
  toPuterMessages,
  buildPuterBody,
  usageCard,
  whoami,
} from "./lib/puter.mjs"

const NAME = "Puter"
const NPM = "@ai-sdk/openai-compatible"

// The picker's starting list. provider.models replaces it with Puter's live
// catalog as soon as that answers; these stay for the first paint and for an
// offline start. They are the models this account's driver actually serves.
const DEFAULT_MODELS = [
  { id: "claude-sonnet-4.6", name: "Claude Sonnet 4.6", context: 1_000_000, maxOutput: 64_000, tools: true, reasoning: true, input: { text: true, image: true, pdf: true } },
  { id: "claude-opus-4.6", name: "Claude Opus 4.6", context: 1_000_000, maxOutput: 64_000, tools: true, reasoning: true, input: { text: true, image: true, pdf: true } },
  { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", context: 200_000, maxOutput: 32_000, tools: true, reasoning: true, input: { text: true, image: true, pdf: true } },
  { id: "gpt-5.1", name: "GPT-5.1", context: 128_000, maxOutput: 32_000, tools: true, reasoning: true, input: { text: true, image: true } },
  { id: "gpt-5.2-2025-12-11", name: "GPT-5.2", context: 128_000, maxOutput: 32_000, tools: true, reasoning: true, input: { text: true, image: true } },
  { id: "gpt-4.1", name: "GPT-4.1", context: 1_047_576, maxOutput: 32_000, tools: true, reasoning: false, input: { text: true, image: true } },
  { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", context: 1_048_576, maxOutput: 65_536, tools: true, reasoning: true, input: { text: true, image: true, audio: true, video: true, pdf: true } },
  { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", context: 1_048_576, maxOutput: 65_536, tools: true, reasoning: true, input: { text: true, image: true, audio: true, video: true, pdf: true } },
  { id: "gemini-3.5-flash", name: "Gemini 3.5 Flash", context: 1_048_576, maxOutput: 65_536, tools: true, reasoning: true, input: { text: true, image: true, audio: true, video: true, pdf: true } },
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", context: 1_000_000, maxOutput: 65_536, tools: true, reasoning: true, input: { text: true, image: true } },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", context: 1_000_000, maxOutput: 65_536, tools: true, reasoning: true, input: { text: true } },
  { id: "deepseek-flash", name: "DeepSeek Flash", context: 1_000_000, maxOutput: 65_536, tools: true, reasoning: true, input: { text: true, image: true } },
  { id: "glm-5.4", name: "GLM-5.4", context: 1_048_576, maxOutput: 65_536, tools: true, reasoning: true, input: { text: true, image: true } },
  { id: "glm-5.3-prime", name: "GLM-5.3 Prime", context: 1_000_000, maxOutput: 65_536, tools: true, reasoning: true, input: { text: true } },
  { id: "kimi-k3", name: "Kimi K3", context: 1_048_576, maxOutput: 65_536, tools: true, reasoning: true, input: { text: true, image: true, video: true } },
  { id: "kimi-k2.6", name: "Kimi K2.6", context: 262_144, maxOutput: 32_000, tools: true, reasoning: true, input: { text: true, image: true, video: true } },
  { id: "qwen3.8-max", name: "Qwen3.8 Max", context: 1_000_000, maxOutput: 65_536, tools: true, reasoning: true, input: { text: true, image: true, video: true } },
  { id: "qwen3.5-plus", name: "Qwen3.5 Plus", context: 1_000_000, maxOutput: 65_536, tools: true, reasoning: true, input: { text: true, image: true, video: true } },
  { id: "grok-4.5", name: "Grok 4.5", context: 500_000, maxOutput: 32_000, tools: true, reasoning: true, input: { text: true } },
  { id: "grok-4.3", name: "Grok 4.3", context: 1_000_000, maxOutput: 32_000, tools: true, reasoning: true, input: { text: true } },
  { id: "minimax-m2.5", name: "MiniMax M2.5", context: 204_800, maxOutput: 32_000, tools: true, reasoning: true, input: { text: true } },
  { id: "minimax-m3", name: "MiniMax M3", context: 1_048_576, maxOutput: 65_536, tools: true, reasoning: true, input: { text: true, image: true, video: true } },
  { id: "mistral-large-4", name: "Mistral Large 4", context: 1_000_000, maxOutput: 32_000, tools: true, reasoning: false, input: { text: true, image: true } },
  { id: "glm-5-3-flash-260828", name: "GLM-5.3 Flash", context: 1_024_000, maxOutput: 65_536, tools: true, reasoning: true, input: { text: true, image: true } },
]

const models = new Map(DEFAULT_MODELS.map((m) => [m.id, m]))

function remember(rows) {
  for (const m of rows) models.set(m.id, m)
}

function modelOf(id) {
  const key = String(id ?? "").replace(/^puter\//, "")
  return models.get(key) ?? { id: key, name: key, context: 0, maxOutput: 0, tools: true, input: { text: true } }
}

async function bodyText(input, init) {
  if (typeof init?.body === "string") return init.body
  if (init?.body instanceof Uint8Array) return new TextDecoder().decode(init.body)
  if (init?.body && typeof init.body === "object" && typeof init.body.getReader === "function") {
    const reader = init.body.getReader()
    const decoder = new TextDecoder()
    let out = ""
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      out += decoder.decode(value, { stream: true })
    }
    return out
  }
  if (input instanceof Request) return input.clone().text()
  return ""
}

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })

const errorResponse = (message, status = 502, code = "") =>
  json({ error: { message: String(message ?? "Puter request failed"), type: "upstream_error", param: null, code: code || null } }, status)

export const PuterPlugin = async ({ client } = {}, options = {}) => {
  const log = async (level, message) => {
    try {
      await client?.app?.log?.({ body: { service: PROVIDER, level, message } })
    } catch {}
  }

  const includeAggregators = options?.includeAggregators === true || options?.includeAggregators === "true"

  const usage = async (getAuth) => {
    const auth = await getAuth()
    const token = authToken(auth)
    if (!token) return { windows: [], error: "not signed in" }
    try {
      const [me, meter] = await Promise.all([whoami(token), metering(token)])
      const card = usageCard(meter, me?.username ?? "")
      return { ...card, signIn: "kept" }
    } catch (e) {
      if (e?.status === 401 || e?.status === 403) {
        return { windows: [], error: "the Puter token was refused — sign in again", signIn: "expired" }
      }
      return { windows: [], error: e?.message ?? String(e) }
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const was = cfg.provider[PROVIDER] ?? {}
      // Magpie paints config.models on the first call; provider.models is only
      // consulted when the picker refreshes, so a fresh install would show the
      // 24 built-ins until the user hit refresh. Pull the public catalog here
      // (no token needed) and fall back to the built-ins when Puter is down.
      let rows = null
      try {
        const live = await fetchModels(fetch, { includeAggregators })
        if (live.length) {
          remember(live)
          rows = live
        }
      } catch {}
      const built = Object.fromEntries((rows ?? DEFAULT_MODELS).map((m) => [m.id, configModel(m)]))
      cfg.provider[PROVIDER] = {
        name: NAME,
        npm: NPM,
        api: DRIVERS,
        ...was,
        models: rows ? { ...(was.models ?? {}), ...built } : { ...built, ...(was.models ?? {}) },
      }
    },

    auth: {
      provider: PROVIDER,

      usage,

      methods: [
        {
          type: "api",
          label: "Puter auth token (localStorage.puter.auth.token.v2)",
          prompts: [
            {
              type: "password",
              key: "token",
              message: "Puter auth token — in puter.com's devtools run localStorage.puter.auth.token.v2, or copy it from DSH's puter.json",
              placeholder: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
              validate: (v) => (String(v ?? "").trim() ? undefined : "the Puter auth token is required"),
            },
          ],
          async authorize(inputs) {
            const token = String(inputs?.token ?? "").trim()
            if (!token) return { type: "failed", error: "the Puter auth token is required" }
            let me
            try {
              me = await whoami(token)
            } catch (e) {
              return { type: "failed", error: e?.message ?? String(e) }
            }
            const username = String(me?.username ?? "").trim()
            const uuid = String(me?.uuid ?? "").trim()
            return {
              type: "success",
              key: token,
              access: token,
              accountId: uuid ? `puter-${uuid}` : `puter-${username || "account"}`,
              username: username || undefined,
              source: "token",
              metadata: { token, username, uuid },
            }
          },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth()
        const token = authToken(auth)
        if (!token) return {}
        return {
          baseURL: DRIVERS,
          apiKey: token,
          async fetch(input, init = {}) {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
            let path = ""
            try {
              path = new URL(url).pathname
            } catch {
              return errorResponse("Puter: bad request URL", 400)
            }
            if (!/\/chat\/completions\/?$/.test(path)) {
              return errorResponse(`Puter: only chat completions are served (${path})`, 404)
            }
            let chat
            try {
              chat = JSON.parse(await bodyText(input, init))
            } catch {
              return errorResponse("Puter: the request body is not a chat completion", 400)
            }
            if (!chat || typeof chat !== "object" || Array.isArray(chat)) {
              return errorResponse("Puter: the request body is not a chat completion", 400)
            }
            const model = modelOf(chat.model)
            try {
              if (chat.stream === false) {
                const answer = await chatOnce(chat, token, model)
                return json(answer)
              }
              return await streamChat(chat, token, model)
            } catch (e) {
              const status = e instanceof PuterError && e.status >= 400 ? e.status : 502
              await log("error", `puter: ${e?.message ?? e}`)
              return errorResponse(e?.message ?? e, status, e?.code)
            }
          },
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider) {
        const have = provider?.models ?? {}
        try {
          const rows = await fetchModels(fetch, { includeAggregators })
          if (!rows.length) return have
          remember(rows)
          return Object.fromEntries(rows.map((m) => [m.id, runtimeModel(m)]))
        } catch {
          // a catalog Puter couldn't give is a failure, not the few configured:
          // magpie keeps the list it already had
          return have
        }
      },
    },
  }
}

export const _internal = {
  DEFAULT_MODELS,
  PROVIDER,
  DRIVERS,
  decodeModels,
  toPuterMessages,
  buildPuterBody,
  usageCard,
}

export default { id: PROVIDER, server: PuterPlugin }
