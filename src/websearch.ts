export type SearchResult = {
  url: string
  title?: string
  content?: string
  time: { published?: number }
}

type McpResponse = {
  response: Response
  body?: {
    result?: {
      content?: Array<{ type?: string; text?: string }>
      structuredContent?: unknown
      isError?: boolean
      tools?: Array<{ name?: string }>
    }
    error?: { message?: string }
  }
}

const jsonHeaders = (key: string, sessionID?: string) => ({
  authorization: `Bearer ${key}`,
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  ...(sessionID ? { "mcp-session-id": sessionID } : {}),
})

function responseBody(text: string, contentType: string | null) {
  if (!text.trim()) return undefined
  if (!contentType?.includes("text/event-stream")) return JSON.parse(text)

  // MCP Streamable HTTP may wrap a JSON-RPC response in an SSE data event.
  const events = text
    .split(/\r?\n\r?\n/)
    .map((event) =>
      event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n"),
    )
    .filter(Boolean)
  const last = events.at(-1)
  if (!last) throw new Error("Magpie returned an empty MCP event stream")
  return JSON.parse(last)
}

async function post(
  url: string,
  key: string,
  message: Record<string, unknown>,
  sessionID: string | undefined,
  signal: AbortSignal,
): Promise<McpResponse> {
  const response = await fetch(url, {
    method: "POST",
    headers: jsonHeaders(key, sessionID),
    body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    signal,
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`Magpie web search: HTTP ${response.status}: ${text.slice(0, 500)}`)
  const body = responseBody(text, response.headers.get("content-type"))
  if (body?.error) throw new Error(`Magpie web search: ${body.error.message ?? "MCP error"}`)
  return { response, body }
}

function structuredResults(value: unknown): SearchResult[] | undefined {
  const results = (value as { results?: unknown })?.results
  if (!Array.isArray(results)) return undefined
  return results.flatMap((result): SearchResult[] => {
    if (typeof result?.url !== "string") return []
    const published = result.time?.published ?? result.published
    return [
      {
        url: result.url,
        ...(typeof result.title === "string" ? { title: result.title } : {}),
        ...(typeof result.content === "string" ? { content: result.content } : {}),
        time: typeof published === "number" ? { published } : {},
      },
    ]
  })
}

// Magpie currently returns web_search as text: "1. Title — https://…\ncontent".
// Keep the parser here so a future structuredContent response can bypass it.
export function parseSearchText(text: string): SearchResult[] {
  if (!text.trim() || /^\s*no results\b/i.test(text)) return []
  const header = /(?:^|\n)(\d+)\.\s+(.+?)\s+[—–-]\s+(https?:\/\/\S+)\s*(?:\n|$)/g
  const matches = [...text.matchAll(header)]
  return matches.map((match, index) => {
    const start = match.index + match[0].length
    const end = matches[index + 1]?.index ?? text.length
    return {
      title: match[2].trim(),
      url: match[3].replace(/[),.;]+$/, ""),
      content: text.slice(start, end).trim(),
      time: {},
    }
  })
}

export function parseToolResult(result: McpResponse["body"]["result"]): SearchResult[] {
  const text = (result?.content ?? [])
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
  if (result?.isError) throw new Error(`Magpie web search failed: ${text || "unknown MCP tool error"}`)

  const structured = structuredResults(result?.structuredContent)
  if (structured) return structured
  const results = parseSearchText(text)
  if (!results.length && text.trim() && !/^\s*no results\b/i.test(text))
    throw new Error("Magpie web search returned an unrecognized response format")
  return results
}

export function findWebSearchTool(tools: unknown): string | undefined {
  if (!Array.isArray(tools)) return undefined
  const names = tools.flatMap((tool): string[] =>
    typeof (tool as { name?: unknown })?.name === "string" ? [(tool as { name: string }).name] : [],
  )
  return (
    names.find((name) => name === "web_search") ??
    names.find((name) => name.endsWith("__web_search")) ??
    names.find((name) => /(?:^|__)web_search$/.test(name))
  )
}

export async function searchMagpie(input: {
  url: string
  key: string
  query: string
  signal?: AbortSignal
  timeoutMs?: number
}): Promise<SearchResult[]> {
  const timeoutMs = input.timeoutMs ?? 60_000
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout

  // Magpie exposes search over MCP Streamable HTTP, not a plain REST endpoint.
  // This client is internal to OpenCode's native websearch provider; no MCP
  // server or MCP tool is registered with OpenCode.
  const initialized = await post(
    input.url,
    input.key,
    {
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "deka-opencode-magpie-connect", version: "0.2.0" },
      },
    },
    undefined,
    signal,
  )
  const sessionID = initialized.response.headers.get("mcp-session-id") ?? undefined

  await post(input.url, input.key, { method: "notifications/initialized" }, sessionID, signal)

  // The standalone /mcp/magpie/web-search server exposes "web_search", while
  // the /mcp/magpie/hub router names the same tool "magpie-web-search__web_search".
  // Discover the name so websearchURL can point at either endpoint.
  let toolName = "web_search"
  try {
    const listed = await post(input.url, input.key, { id: 2, method: "tools/list", params: {} }, sessionID, signal)
    toolName = findWebSearchTool(listed.body?.result?.tools) ?? toolName
  } catch {
    // Older MCP servers may not support tools/list; try the standalone tool name.
  }

  const called = await post(
    input.url,
    input.key,
    {
      id: 3,
      method: "tools/call",
      params: {
        name: toolName,
        arguments: { query: input.query, count: 8, search_context_size: "high" },
      },
    },
    sessionID,
    signal,
  )
  return parseToolResult(called.body?.result)
}
