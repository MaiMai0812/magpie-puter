// Puter's own API: the account token, the ai-chat driver, the public model
// catalog and the credit meter.
//
// Everything here is plain data in and out; index.mjs wires it to magpie.

export const PROVIDER = "puter"
export const API = "https://api.puter.com"
export const DRIVERS = `${API}/drivers/call`
export const MODELS_URL = `${API}/puterai/chat/models/details`
export const USAGE_URL = `${API}/metering/usage`
export const WHOAMI_URL = `${API}/whoami`

// Puter's catalog carries several upstreams. These are the ones whose models
// the ai-chat driver serves directly; openrouter/infron are aggregators (their
// entries are mostly aliases and a few are blocked per account) and
// openai-responses models are not chat-completion models, so they stay out of
// the default list. An option can put the aggregators back.
export const NATIVE_PROVIDERS = new Set([
  "alibaba",
  "byteplus",
  "claude",
  "deepseek",
  "gemini",
  "minimax",
  "mistral",
  "moonshotai",
  "openai-completion",
  "together-ai",
  "xai",
  "zai",
])

const textOf = (v) => {
  if (typeof v === "string") return v
  if (Array.isArray(v)) return v.map(textOf).filter(Boolean).join("")
  if (v && typeof v === "object") {
    if (typeof v.text === "string") return v.text
    if (typeof v.content === "string") return v.content
  }
  return ""
}

const num = (v) => {
  const n = typeof v === "number" ? v : Number(v)
  return Number.isFinite(n) ? n : undefined
}

export class PuterError extends Error {
  constructor(message, status = 502, code = "") {
    super(message)
    this.name = "PuterError"
    this.status = status
    this.code = code
  }
}

export function authToken(auth) {
  if (!auth) return ""
  for (const v of [auth.key, auth.access, auth.token, auth.metadata?.token]) {
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return ""
}

// ---- the model catalog -------------------------------------------------------

// decodeModels turns Puter's /puterai/chat/models/details rows into the few
// fields magpie needs. Rows are filtered to models that output text, whose
// provider the ai-chat driver serves, and whose id is unique.
export function decodeModels(body, options = {}) {
  const rows = Array.isArray(body) ? body : (body?.models ?? body?.data ?? [])
  if (!Array.isArray(rows)) return []
  const all = options.includeAggregators === true
  const seen = new Set()
  const out = []
  for (const row of rows) {
    if (!row || typeof row !== "object") continue
    const id = typeof row.id === "string" ? row.id.trim() : ""
    if (!id || seen.has(id)) continue
    const output = Array.isArray(row.modalities?.output) ? row.modalities.output : []
    if (!output.includes("text")) continue
    const provider = typeof row.provider === "string" ? row.provider : ""
    if (!all && !NATIVE_PROVIDERS.has(provider)) continue
    seen.add(id)
    const input = Array.isArray(row.modalities?.input) ? row.modalities.input : []
    const context = num(row.context) ?? num(row.maxInputTokens) ?? 0
    const maxOutput = num(row.max_tokens) ?? 0
    out.push({
      id,
      name: typeof row.name === "string" && row.name.trim() ? row.name.trim() : id,
      provider,
      context,
      maxOutput,
      tools: row.tool_call === true,
      reasoning: Array.isArray(row.capabilities) && row.capabilities.some((c) => /reason/i.test(String(c))),
      input: {
        text: input.includes("text"),
        image: input.includes("image"),
        audio: input.includes("audio"),
        video: input.includes("video"),
        pdf: input.includes("pdf"),
      },
      aliases: Array.isArray(row.aliases) ? row.aliases.filter((a) => typeof a === "string") : [],
      description: typeof row.description === "string" ? row.description : "",
    })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, "en"))
}

// configModel is what magpie's provider config carries for a model.
export function configModel(m) {
  return {
    name: m.name ?? m.id,
    limit: { context: m.context ?? 0, output: m.maxOutput ?? 0 },
    tool_call: m.tools !== false,
    attachment: !!m.input?.image,
    reasoning: !!m.reasoning,
  }
}

// runtimeModel is what the provider.models hook returns: the full model record
// magpie's picker and request path use.
export function runtimeModel(m) {
  return {
    id: m.id,
    providerID: PROVIDER,
    name: m.name || m.id,
    api: { id: m.id, url: DRIVERS, npm: "@ai-sdk/openai-compatible" },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: m.context ?? 0, output: m.maxOutput ?? 0 },
    capabilities: {
      temperature: true,
      reasoning: !!m.reasoning,
      attachment: !!m.input?.image,
      toolcall: m.tools !== false,
      input: {
        text: true,
        image: !!m.input?.image,
        audio: !!m.input?.audio,
        video: !!m.input?.video,
        pdf: !!m.input?.pdf,
      },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: {},
    free: false,
  }
}

export async function fetchModels(fetchImpl = fetch, options = {}) {
  const res = await fetchImpl(MODELS_URL, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw new PuterError(`Puter model catalog: HTTP ${res.status}`, res.status)
  return decodeModels(await res.json(), options)
}

// ---- the account -------------------------------------------------------------

export async function whoami(token, fetchImpl = fetch) {
  const res = await fetchImpl(WHOAMI_URL, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  })
  const text = await res.text()
  let body = null
  try {
    body = JSON.parse(text)
  } catch {}
  if (!res.ok) throw new PuterError(`Puter whoami: HTTP ${res.status} ${text.slice(0, 300)}`, res.status)
  if (!body || typeof body !== "object") throw new PuterError("Puter whoami: not an account", 401)
  return body
}

export async function metering(token, fetchImpl = fetch) {
  const res = await fetchImpl(USAGE_URL, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  })
  const text = await res.text()
  let body = null
  try {
    body = JSON.parse(text)
  } catch {}
  if (!res.ok) throw new PuterError(`Puter usage: HTTP ${res.status} ${text.slice(0, 300)}`, res.status)
  if (!body || typeof body !== "object") throw new PuterError("Puter usage: not a reading", 502)
  return body
}

// usageCard turns the meter into magpie's account card. The balance is what
// Puter calls remaining credits; the monthly allowance and the purchased
// credits are kept in extra for the tooltip.
export function usageCard(body, user = "") {
  const allowance = body?.allowanceInfo ?? {}
  const remaining = num(allowance.remaining)
  const month = num(allowance.monthUsageAllowance)
  const purchased = num(allowance.addons?.purchasedCredits) ?? 0
  const consumed = num(allowance.addons?.consumedPurchaseCredits) ?? 0
  const used = num(body?.usage?.total)
  const unit = typeof allowance.unit === "string" ? allowance.unit : "credits"
  const card = {
    plan: "Puter",
    windows: [],
    extra: {
      puter: {
        unit,
        remaining,
        used,
        monthAllowance: month,
        purchasedCredits: purchased,
        consumedPurchaseCredits: consumed,
        autoRenew: true,
        period: "month",
        fetchedAt: new Date().toISOString(),
      },
    },
  }
  if (remaining !== undefined) card.balance = `${remaining.toFixed(2)} ${unit}`
  if (month > 0 && remaining !== undefined) {
    const spent = Math.max(0, month - Math.min(month, remaining))
    card.windows.push({
      name: "Monthly allowance",
      used: Math.min(1, spent / month),
      limit: month,
      display: `${spent.toFixed(2)} / ${month.toFixed(2)} ${unit}`,
    })
  }
  if (purchased > 0) {
    card.windows.push({
      name: "Purchased credits",
      used: purchased > 0 ? Math.min(1, consumed / purchased) : 0,
      limit: purchased,
      display: `${consumed.toFixed(2)} / ${purchased.toFixed(2)} ${unit}`,
    })
  }
  if (user) card.user = user
  return card
}

// ---- the chat request --------------------------------------------------------

function parseArguments(value) {
  if (value && typeof value === "object") return value
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value)
      return parsed && typeof parsed === "object" ? parsed : {}
    } catch {
      return {}
    }
  }
  return {}
}

function textPart(text, extra) {
  return { type: "text", text: String(text ?? ""), ...(extra ? { extra_content: extra } : {}) }
}

function contentParts(content) {
  if (typeof content === "string") return [textPart(content)]
  if (!Array.isArray(content)) return []
  const out = []
  for (const part of content) {
    if (typeof part === "string") {
      out.push(textPart(part))
      continue
    }
    if (!part || typeof part !== "object") continue
    if (part.type === "text" && typeof part.text === "string") out.push(textPart(part.text, part.extra_content))
    else if (part.type === "image_url") {
      const url = part.image_url?.url ?? part.image_url ?? part.url
      if (typeof url === "string") out.push({ type: "image_url", image_url: { url } })
    } else if (part.type === "image") {
      const url = part.url ?? (part.data ? `data:${part.mediaType ?? "image/png"};base64,${part.data}` : undefined)
      if (typeof url === "string") out.push({ type: "image_url", image_url: { url } })
    } else if (part.type === "tool_result") {
      out.push(part)
    } else if (part.type === "tool_use") {
      out.push(part)
    }
  }
  return out
}

// toPuterMessages converts the OpenAI chat body the AI SDK sends into the
// message shape Puter's ai-chat driver takes: assistant tool calls are
// tool_use blocks, tool messages are their own user message carrying one
// tool_result block, and a call without a result (or a result without a call)
// is dropped rather than sent as an orphan.
export function toPuterMessages(messages, system) {
  const source = Array.isArray(messages) ? messages : []
  const calls = new Map()
  const results = new Set()
  for (const message of source) {
    if (!message || typeof message !== "object") continue
    if (message.role === "assistant") {
      for (const call of message.tool_calls ?? []) {
        const id = String(call?.id ?? "")
        const name = call?.function?.name ?? call?.name
        if (id && name) calls.set(id, name)
      }
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type === "tool-call" || block?.type === "tool_use") {
          const id = String(block.id ?? block.toolCallId ?? "")
          if (id && (block.name ?? block.toolName)) calls.set(id, block.name ?? block.toolName)
        }
      }
    }
    if (message.role === "tool") {
      const id = String(message.tool_call_id ?? message.toolCallId ?? message.source?.callId ?? "")
      if (id) results.add(id)
    }
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type === "tool-result" || block?.type === "tool_result") {
        const id = String(block.toolCallId ?? block.tool_use_id ?? block.id ?? "")
        if (id) results.add(id)
      }
    }
  }

  const wire = []
  if (typeof system === "string" && system.trim()) wire.push({ role: "system", content: system })
  const emitted = new Set()
  const pushResult = (id, content, isError) => {
    if (!id || !calls.has(id) || !results.has(id) || emitted.has(id)) return
    emitted.add(id)
    wire.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content: textOf(content), ...(isError === undefined ? {} : { is_error: !!isError }) }],
    })
  }

  for (const message of source) {
    if (!message || typeof message !== "object") continue
    if (message.role === "system" || message.role === "developer") continue
    if (message.role === "tool") {
      pushResult(String(message.tool_call_id ?? message.toolCallId ?? message.source?.callId ?? ""), message.content, message.isError)
      continue
    }
    if (message.role !== "assistant" && message.role !== "user") continue

    if (message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length) {
      const blocks = []
      const text = textOf(message.content)
      if (text) blocks.push(textPart(text))
      for (const call of message.tool_calls) {
        const id = String(call?.id ?? "")
        const name = call?.function?.name ?? call?.name
        if (!id || !name || !results.has(id)) continue
        blocks.push({ type: "tool_use", id, name, input: parseArguments(call?.function?.arguments ?? call?.arguments ?? call?.input) })
      }
      if (blocks.length) wire.push({ role: "assistant", content: blocks })
      continue
    }

    const blocks = contentParts(message.content)
    const native = []
    for (const block of blocks) {
      if (block.type === "tool_result") {
        if (native.length) wire.push({ role: message.role, content: native.splice(0) })
        pushResult(String(block.tool_use_id ?? block.toolCallId ?? ""), block.content ?? block.result, block.is_error)
      } else if (block.type === "tool_use") {
        const id = String(block.id ?? "")
        if (id && calls.has(id) && results.has(id)) native.push(block)
      } else {
        native.push(block)
      }
    }
    if (native.length) wire.push({ role: message.role, content: native })
  }
  return wire
}

export function toPuterTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return undefined
  const out = []
  for (const tool of tools) {
    const fn = tool?.function ?? tool
    const name = fn?.name
    if (!name) continue
    out.push({
      type: "function",
      function: {
        name,
        description: fn.description ?? "",
        parameters: fn.parameters ?? fn.input_schema ?? fn.inputSchema ?? { type: "object", properties: {} },
      },
    })
  }
  return out.length ? out : undefined
}

export function toPuterToolChoice(choice) {
  if (!choice) return undefined
  if (choice === "auto") return { type: "auto" }
  if (choice === "none") return { type: "none" }
  if (choice === "required" || choice === "any") return { type: "any" }
  if (choice?.type === "function" && choice.function?.name) return { type: "tool", name: choice.function.name }
  if (choice?.name) return { type: "tool", name: choice.name }
  return undefined
}

export function buildPuterBody(chat, token, model = {}) {
  const messages = toPuterMessages(chat.messages, chat.system)
  const args = {
    model: String(chat.model ?? model.id ?? ""),
    messages,
    stream: chat.stream !== false,
    streamToolInput: true,
    fallback: false,
    refusalFallback: false,
  }
  const tools = toPuterTools(chat.tools)
  if (tools) {
    args.tools = tools
    const choice = toPuterToolChoice(chat.tool_choice)
    if (choice) args.tool_choice = choice
    args.parallel_tool_calls = chat.parallel_tool_calls !== false
  }
  const max = num(chat.max_tokens ?? chat.max_completion_tokens)
  if (max !== undefined && max > 0) {
    args.max_tokens = model.maxOutput > 0 ? Math.min(Math.floor(max), model.maxOutput) : Math.floor(max)
  }
  if (num(chat.temperature) !== undefined) args.temperature = chat.temperature
  if (num(chat.top_p) !== undefined) args.top_p = chat.top_p
  if (chat.reasoning_effort) args.reasoning_effort = chat.reasoning_effort
  if (chat.reasoning && typeof chat.reasoning === "object") args.reasoning = chat.reasoning
  return {
    auth_token: token,
    interface: "puter-chat-completion",
    driver: "ai-chat",
    test_mode: false,
    method: "complete",
    args,
  }
}

// ---- the reply ---------------------------------------------------------------

const chunkBase = (model) => ({
  id: `chatcmpl-puter-${Date.now().toString(36)}`,
  object: "chat.completion.chunk",
  created: Math.floor(Date.now() / 1000),
  model,
})

function sse(data) {
  return `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`
}

function openAiError(message, status = 502, code = "") {
  return new Response(
    JSON.stringify({
      error: {
        message: String(message ?? "Puter request failed"),
        type: "upstream_error",
        param: null,
        code: code || null,
      },
    }),
    { status, headers: { "content-type": "application/json" } },
  )
}

function frameText(text) {
  return { type: "text", text }
}

function frameReasoning(text) {
  return { type: "reasoning", reasoning: text }
}

// translate turns Puter's NDJSON frames into the OpenAI chat-completion SSE
// the AI SDK reads. It is an async generator so both the streaming and the
// non-streaming path share one parser.
export async function* translateFrames(stream, model, onUsage) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let roleSent = false
  const tools = new Map() // puter id -> { index, name, arguments, sent }
  let nextToolIndex = 0
  let finish = ""
  let usage = null

  const emit = (delta, finishReason = null) => ({
    ...chunkBase(model),
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })

  function* handle(frame) {
    if (!frame || typeof frame !== "object") return
    const type = frame.type
    if (type === "text" && typeof frame.text === "string") {
      if (!roleSent) {
        roleSent = true
        yield emit({ role: "assistant", content: "" })
      }
      yield emit({ content: frame.text })
      return
    }
    if (type === "reasoning" && typeof frame.reasoning === "string") {
      if (!roleSent) {
        roleSent = true
        yield emit({ role: "assistant", content: "" })
      }
      yield emit({ reasoning_content: frame.reasoning })
      return
    }
    if (type === "reasoning_detail") {
      // The driver also reports structured reasoning; the text stream above
      // already carries it, so this stays out of the answer.
      return
    }
    if (type === "tool_use_start") {
      const id = String(frame.id ?? `call_${nextToolIndex}`)
      const name = String(frame.name ?? "")
      if (!id || !name) return
      if (!roleSent) {
        roleSent = true
        yield emit({ role: "assistant", content: "" })
      }
      const index = nextToolIndex++
      tools.set(id, { index, name, arguments: "", sent: false })
      yield emit({ tool_calls: [{ index, id, type: "function", function: { name, arguments: "" } }] })
      return
    }
    if (type === "tool_input_delta") {
      const id = String(frame.id ?? "")
      const tool = tools.get(id)
      if (!tool) return
      const piece = String(frame.partialJson ?? frame.partial_json ?? "")
      if (!piece) return
      tool.arguments += piece
      tool.sent = true
      yield emit({ tool_calls: [{ index: tool.index, function: { arguments: piece } }] })
      return
    }
    if (type === "tool_use") {
      const id = String(frame.id ?? "")
      let tool = tools.get(id)
      if (!tool) {
        if (!id || !frame.name) return
        if (!roleSent) {
          roleSent = true
          yield emit({ role: "assistant", content: "" })
        }
        const index = nextToolIndex++
        tool = { index, name: String(frame.name), arguments: "", sent: false }
        tools.set(id, tool)
        yield emit({ tool_calls: [{ index, id, type: "function", function: { name: tool.name, arguments: "" } }] })
      }
      if (!tool.sent && frame.input !== undefined) {
        const args = JSON.stringify(frame.input ?? {})
        tool.arguments = args
        tool.sent = true
        yield emit({ tool_calls: [{ index: tool.index, function: { arguments: args } }] })
      }
      return
    }
    if (type === "usage") {
      const raw = frame.usage ?? {}
      const prompt = num(raw.prompt) ?? num(raw.input_tokens) ?? num(raw.prompt_tokens) ?? 0
      const completion = num(raw.completion) ?? num(raw.output_tokens) ?? num(raw.completion_tokens) ?? 0
      usage = {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: prompt + completion,
        ...(num(raw.input_cache_read) !== undefined ? { prompt_tokens_details: { cached_tokens: num(raw.input_cache_read) } } : {}),
      }
      if (typeof frame.stopReason === "string" && frame.stopReason) finish = frame.stopReason
      if (typeof frame.finish_reason === "string" && frame.finish_reason) finish = frame.finish_reason
      return
    }
    if (type === "error") {
      const message = frame.message ?? frame.error ?? "Puter stream error"
      const err = new PuterError(String(message), 502, String(frame.code ?? ""))
      throw err
    }
    if (frame.error && !type) {
      const message = typeof frame.error === "string" ? frame.error : frame.error?.message
      if (message) throw new PuterError(String(message), 502, String(frame.code ?? ""))
    }
  }

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let at
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at).trim()
        buffer = buffer.slice(at + 1)
        if (!line) continue
        const payload = line.startsWith("data:") ? line.slice(5).trim() : line
        if (!payload || payload === "[DONE]") continue
        let frame
        try {
          frame = JSON.parse(payload)
        } catch {
          continue
        }
        yield* handle(frame)
      }
    }
    const tail = buffer.trim()
    if (tail) {
      const payload = tail.startsWith("data:") ? tail.slice(5).trim() : tail
      if (payload && payload !== "[DONE]") {
        try {
          yield* handle(JSON.parse(payload))
        } catch {}
      }
    }
  } finally {
    try {
      await reader.cancel()
    } catch {}
  }

  if (onUsage) onUsage(usage)
  if (tools.size) finish = "tool_calls"
  if (!finish) finish = "stop"
  if (!roleSent) {
    yield emit({ role: "assistant", content: "" })
  }
  yield {
    ...chunkBase(model),
    choices: [{ index: 0, delta: {}, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  }
  if (usage) {
    yield { ...chunkBase(model), choices: [], usage }
  }
  yield "[DONE]"
}

// callPuter posts one chat to the ai-chat driver.
export async function callPuter(chat, token, model = {}, fetchImpl = fetch) {
  const body = buildPuterBody(chat, token, model)
  const res = await fetchImpl(DRIVERS, {
    method: "POST",
    headers: {
      "content-type": "text/plain;actually=json",
      accept: "application/x-ndjson",
      "user-agent": "magpie-puter/0.1.0",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10 * 60_000),
  })
  if (!res.ok) {
    const text = await res.text()
    let detail = text
    try {
      const parsed = JSON.parse(text)
      detail = parsed.message ?? parsed.error?.message ?? parsed.error ?? text
    } catch {}
    throw new PuterError(`Puter: HTTP ${res.status} ${String(detail).slice(0, 500)}`, res.status)
  }
  return res
}

// streamChat returns an OpenAI-compatible SSE response for a chat body.
export async function streamChat(chat, token, model = {}, fetchImpl = fetch) {
  let res
  try {
    res = await callPuter(chat, token, model, fetchImpl)
  } catch (e) {
    return openAiError(e?.message ?? e, e?.status && e.status >= 400 ? e.status : 502, e?.code)
  }
  if (!res.body) return openAiError("Puter returned no stream", 502)
  const modelId = String(chat.model ?? model.id ?? "")
  const encoder = new TextEncoder()
  const iterator = translateFrames(res.body, modelId)
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await iterator.next()
        if (done) {
          controller.close()
          return
        }
        controller.enqueue(encoder.encode(typeof value === "string" ? sse(value) : sse(value)))
      } catch (e) {
        controller.enqueue(encoder.encode(sse({ error: { message: String(e?.message ?? e), type: "upstream_error" } })))
        controller.close()
      }
    },
    async cancel() {
      try {
        await iterator.return?.()
      } catch {}
    },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  })
}

// chatOnce collects the same frames into one chat.completion body, for a
// client that asked stream:false.
export async function chatOnce(chat, token, model = {}, fetchImpl = fetch) {
  const res = await callPuter(chat, token, model, fetchImpl)
  const content = []
  const reasoning = []
  const calls = new Map()
  let usage = null
  let finish = "stop"
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  const handle = (frame) => {
    if (!frame || typeof frame !== "object") return
    if (frame.type === "text") content.push(String(frame.text ?? ""))
    else if (frame.type === "reasoning") reasoning.push(String(frame.reasoning ?? ""))
    else if (frame.type === "tool_use") {
      calls.set(String(frame.id ?? ""), { id: String(frame.id ?? ""), type: "function", function: { name: String(frame.name ?? ""), arguments: JSON.stringify(frame.input ?? {}) } })
    } else if (frame.type === "usage") {
      const raw = frame.usage ?? {}
      const prompt = num(raw.prompt) ?? 0
      const completion = num(raw.completion) ?? 0
      usage = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
      if (frame.stopReason) finish = frame.stopReason
    } else if (frame.type === "error") {
      throw new PuterError(String(frame.message ?? frame.error ?? "Puter stream error"), 502)
    }
  }
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let at
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at).trim()
      buffer = buffer.slice(at + 1)
      if (!line) continue
      const payload = line.startsWith("data:") ? line.slice(5).trim() : line
      if (!payload || payload === "[DONE]") continue
      try {
        handle(JSON.parse(payload))
      } catch (e) {
        if (e instanceof PuterError) throw e
      }
    }
  }
  if (calls.size) finish = "tool_calls"
  const message = { role: "assistant", content: content.join("") || null }
  if (reasoning.length) message.reasoning_content = reasoning.join("")
  if (calls.size) message.tool_calls = [...calls.values()]
  return {
    id: `chatcmpl-puter-${Date.now().toString(36)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: String(chat.model ?? model.id ?? ""),
    choices: [{ index: 0, message, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  }
}
