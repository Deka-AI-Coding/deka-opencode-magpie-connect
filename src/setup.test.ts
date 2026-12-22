import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import plugin from "./index"

type Context = Parameters<typeof plugin.setup>[0]

const original = {
  key: process.env.MAGPIE_API_KEY,
  websearchKey: process.env.MAGPIE_WEBSEARCH_API_KEY,
  mcpKey: process.env.MAGPIE_MCP_API_KEY,
  cache: process.env.XDG_CACHE_HOME,
  tmp: process.env.TMPDIR,
}
let directory: string | undefined
const temporaryRoot = "/tmp/opencode/magpie-unit"

afterEach(async () => {
  if (original.key === undefined) delete process.env.MAGPIE_API_KEY
  else process.env.MAGPIE_API_KEY = original.key
  if (original.websearchKey === undefined) delete process.env.MAGPIE_WEBSEARCH_API_KEY
  else process.env.MAGPIE_WEBSEARCH_API_KEY = original.websearchKey
  if (original.mcpKey === undefined) delete process.env.MAGPIE_MCP_API_KEY
  else process.env.MAGPIE_MCP_API_KEY = original.mcpKey
  if (original.cache === undefined) delete process.env.XDG_CACHE_HOME
  else process.env.XDG_CACHE_HOME = original.cache
  if (original.tmp === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = original.tmp
  if (directory) await rm(directory, { recursive: true, force: true })
  directory = undefined
})

function harness() {
  let credential: { type: "key"; key: string } | undefined
  const methods: any[] = []
  const providers: any[] = []
  const searches: any[] = []
  const servers = new Map<string, any>()
  const counts = { provider: 0, search: 0, server: 0 }
  const transforms: Array<() => void> = []
  const queue: Array<{ data: { integrationID: string } }> = []
  let notify: (() => void) | undefined

  const record = (callback: (editor: any) => void, kind: "provider" | "search" | "server") => {
    const apply = () => callback({
      add: (input: any) => {
        if (kind === "provider") {
          const index = providers.findIndex((provider) => provider.info.id === input.info.id)
          if (index === -1) providers.push(input)
          else providers[index] = input
        } else {
          const index = searches.findIndex((search) => search.id === input.id)
          if (index === -1) searches.push(input)
          else searches[index] = input
        }
      },
      set: (name: string, input: unknown) => servers.set(name, input),
    })
    transforms.push(apply)
    apply()
  }

  const ctx = {
    options: { baseURL: "http://127.0.0.1:1/v1", mcp: true },
    integration: {
      transform: async (callback: (editor: any) => void) => callback({
        update: (id: string, update: (value: any) => void) => update({ id, name: id }),
        method: { update: (input: unknown) => methods.push(input) },
      }),
      connection: {
        active: async () => credential ? { id: "connection" } : undefined,
        resolve: async () => credential,
      },
    },
    provider: {
      transform: async (callback: (editor: any) => void) => record(callback, "provider"),
      reload: async () => {
        counts.provider++
        transforms.forEach((apply) => apply())
      },
    },
    websearch: {
      transform: async (callback: (editor: any) => void) => record(callback, "search"),
      reload: async () => {
        counts.search++
        transforms.forEach((apply) => apply())
      },
    },
    mcp: {
      transform: async (callback: (editor: any) => void) => record(callback, "server"),
      reload: async () => {
        counts.server++
        transforms.forEach((apply) => apply())
      },
    },
    event: {
      subscribe: (options: { signal: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          while (!options.signal.aborted) {
            if (queue.length) yield queue.shift()!
            else await new Promise<void>((resolve) => {
              notify = resolve
              options.signal.addEventListener("abort", resolve, { once: true })
            })
          }
        },
      }),
    },
  } as unknown as Context

  return {
    ctx,
    methods,
    providers,
    searches,
    servers,
    counts,
    login(key: string) {
      credential = { type: "key", key }
      queue.push({ data: { integrationID: "magpie" } })
      notify?.()
    },
  }
}

test("registers without a key and activates after a credential event", async () => {
  delete process.env.MAGPIE_API_KEY
  await mkdir(temporaryRoot, { recursive: true })
  directory = await mkdtemp(join(temporaryRoot, "setup-"))
  process.env.XDG_CACHE_HOME = join(directory, "cache")
  process.env.TMPDIR = directory
  const h = harness()
  let requests = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    requests++
    return Response.json({ data: [{ id: "test/model" }] })
  }
  try {
    const cleanup = await plugin.setup(h.ctx)
    expect(requests).toBe(0)
    expect(h.methods.map((method) => method.method.type)).toEqual(["key", "env"])
    expect(h.providers).toHaveLength(1)
    expect(h.providers[0].info.package).toBe("@opencode/ai/providers/openai-compatible/responses")
    expect(h.providers[0].info.activation).toBe("auto")
    expect(h.providers[0].info.settings.apiKey).toBeUndefined()
    expect(h.searches).toHaveLength(1)
    expect(h.servers.get("magpie-hub").disabled).toBeTrue()
    expect(h.servers.get("magpie-hub").headers).toEqual({})

    h.login("secret")
    for (let attempt = 0; attempt < 100 && requests === 0; attempt++) {
      await Bun.sleep(5)
    }
    for (let attempt = 0; attempt < 100 && h.counts.provider < 2; attempt++) {
      await Bun.sleep(5)
    }
    expect(requests).toBe(1)
    expect(h.providers[0].info.activation).toBe("enabled")
    expect(h.providers[0].info.settings.apiKey).toBe("secret")
    expect(h.providers[0].models.map((model: any) => model.id)).toEqual(["test/model"])
    expect(h.servers.get("magpie-hub").disabled).toBeFalse()
    expect(h.servers.get("magpie-hub").headers.Authorization).toBe("Bearer secret")
    expect(h.counts.provider).toBeGreaterThanOrEqual(2)
    expect(h.counts.search).toBeGreaterThanOrEqual(2)
    expect(h.counts.server).toBeGreaterThanOrEqual(2)
    await cleanup?.()
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("uses separate env-var config for web search and MCP", async () => {
  delete process.env.MAGPIE_API_KEY
  process.env.MAGPIE_WEBSEARCH_API_KEY = "search-key"
  process.env.MAGPIE_MCP_API_KEY = "mcp-key"
  await mkdir(temporaryRoot, { recursive: true })
  directory = await mkdtemp(join(temporaryRoot, "setup-env-"))
  process.env.XDG_CACHE_HOME = join(directory, "cache")
  process.env.TMPDIR = directory
  const h = harness()
  h.ctx.options = {
    baseURL: "http://127.0.0.1:1/v1",
    mcp: true,
    websearchEnv: "MAGPIE_WEBSEARCH_API_KEY",
    mcpEnv: "MAGPIE_MCP_API_KEY",
  }
  const originalFetch = globalThis.fetch
  const authorizations: string[] = []
  globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers)
    authorizations.push(headers.get("authorization") ?? "")
    const url = String(input)
    if (url.endsWith("/models")) return Response.json({ data: [] })
    const message = JSON.parse(String(init?.body ?? "{}"))
    if (message.method === "initialize") return Response.json({ jsonrpc: "2.0", id: 1, result: {} })
    if (message.method === "notifications/initialized") return new Response("", { status: 202 })
    return Response.json({
      jsonrpc: "2.0",
      id: 2,
      result: { content: [{ type: "text", text: "No results found." }] },
    })
  }
  try {
    const cleanup = await plugin.setup(h.ctx)
    expect(h.servers.get("magpie-hub").disabled).toBeFalse()
    expect(h.servers.get("magpie-hub").headers.Authorization).toBe("Bearer mcp-key")
    await h.searches[0].execute({ query: "magpie" }, { signal: new AbortController().signal })
    expect(authorizations).toContain("Bearer search-key")
    await cleanup?.()
  } finally {
    globalThis.fetch = originalFetch
  }
})
