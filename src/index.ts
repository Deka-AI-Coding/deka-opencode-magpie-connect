import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { Model, Plugin, Provider } from "@opencode/plugin"
import { searchMagpie } from "./websearch"

// One entry of Magpie's /v1/models (only the fields used here).
type Raw = {
  id: string
  magpie_label?: string
  display_name?: string
  context_length?: number
  max_output_tokens?: number
  modalities?: { input?: string[]; output?: string[] }
  reasoning?: boolean
  reasoning_levels?: string[]
}

const positive = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0
const strings = (a: unknown): a is string[] => Array.isArray(a) && a.length > 0 && a.every((s) => typeof s === "string")

export function toModels(providerID: string, raws: readonly Raw[]): Model.Info[] {
  const pid = Provider.ID.make(providerID)
  return raws.map((raw) => {
    const base = Model.Info.default(pid, Model.ID.make(raw.id))
    // some vendors list them upper-case (Zed's Gemini: LOW); Magpie reads any case
    const levels = raw.reasoning && strings(raw.reasoning_levels) ? [...new Set(raw.reasoning_levels.map((l) => l.toLowerCase()))] : []
    return {
      ...base,
      // newer Magpie leaves magpie_label ("Claude Opus 5.5 · Claude Code") out for a keyed or remote caller, and
      // the same model from two providers would look alike: its provider's id from the model id stands in
      name: raw.magpie_label ?? (raw.display_name && raw.id.includes("/") ? `${raw.display_name} · ${raw.id.split("/")[0]}` : raw.display_name ?? raw.id),
      capabilities: {
        ...base.capabilities,
        // Magpie rejects images for a model it marks blind, and OpenCode only sends what is declared
        input: strings(raw.modalities?.input) ? raw.modalities.input : ["text"],
        output: strings(raw.modalities?.output) ? raw.modalities.output : ["text"],
      },
      variants: levels.map((e) => ({ id: Model.VariantID.make(e), settings: { reasoningEffort: e } })),
      limit: {
        context: positive(raw.context_length) ? raw.context_length : base.limit.context,
        output: positive(raw.max_output_tokens) ? raw.max_output_tokens : base.limit.output,
      },
    }
  })
}

export function parseList(body: unknown): Raw[] {
  const data = (body as { data?: unknown })?.data
  if (!Array.isArray(data)) throw new Error("no data array in the models response")
  return data.filter((m): m is Raw => typeof m?.id === "string" && m.id !== "")
}

const home = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p)

// The gateway key, in the order the user chose:
// 1. MAGPIE_API_KEY on the server process (opencode service set env MAGPIE_API_KEY ...)
// 2. the key saved by `opencode auth login` / /connect (credential store)
// 3. the "keyFile" option, a file holding the key
async function resolveKey(
  ctx: { options: Record<string, unknown>; integration: { connection: { active(id: string): Promise<unknown>; resolve(c: unknown): Promise<{ key?: string } | undefined> } } },
  providerID: string,
): Promise<{ key: string; source: string }> {
  const env = process.env.MAGPIE_API_KEY?.trim()
  if (env) return { key: env, source: "MAGPIE_API_KEY" }

  // OpenCode's own account storage. setup registers this integration and its key
  // method before resolving the key, so `opencode auth login magpie --method key`
  // works without a separate providers.magpie declaration.
  try {
    const connection = await ctx.integration.connection.active(providerID)
    const credential = connection ? await ctx.integration.connection.resolve(connection) : undefined
    const key = credential?.key?.trim()
    if (key) return { key, source: "opencode auth" }
  } catch {
    // an unconnected provider throws here; fall through to the key file
  }

  const keyFile = ctx.options.keyFile
  if (typeof keyFile === "string" && keyFile !== "") {
    const key = (await readFile(home(keyFile), "utf8")).trim()
    if (key) return { key, source: keyFile }
  }

  throw new Error(
    `deka-opencode-magpie-connect: no Magpie key. Set MAGPIE_API_KEY (opencode service set env MAGPIE_API_KEY <key>), ` +
      `run "opencode auth login magpie --method key", or set the "keyFile" option.`,
  )
}

export default Plugin.define({
  id: "deka-opencode-magpie-connect",
  async setup(ctx) {
    const o = ctx.options as {
      baseURL?: unknown
      keyFile?: unknown
      id?: unknown
      name?: unknown
      refreshMinutes?: unknown
      websearch?: unknown
      websearchID?: unknown
      websearchURL?: unknown
      mcp?: unknown
      mcpName?: unknown
      mcpURL?: unknown
    }
    if (typeof o.baseURL !== "string") throw new Error("deka-opencode-magpie-connect: option baseURL is required")
    const baseURL = o.baseURL.replace(/\/+$/, "")
    const id = typeof o.id === "string" ? o.id : "magpie"
    const name = typeof o.name === "string" ? o.name : "Magpie"
    const websearch = o.websearch !== false
    const websearchID = typeof o.websearchID === "string" ? o.websearchID : "magpie"
    const mcp = o.mcp === true
    const mcpName = typeof o.mcpName === "string" && o.mcpName ? o.mcpName : "magpie-hub"

    // Register the login integration before resolving credentials. Method update
    // creates the integration when it does not exist yet, as OpenCode's built-in
    // provider plugins do. This makes both `/connect` and `opencode auth login
    // magpie --method key` available with only the plugin configured.
    await ctx.integration.transform((editor) => {
      editor.update(id, (integration) => {
        integration.name = name
      })
      editor.method.update({
        integrationID: id,
        method: { type: "key", label: "Magpie gateway API key" },
      })
      if (!process.env.MAGPIE_API_KEY?.trim()) {
        editor.method.update({
          integrationID: id,
          method: { type: "env", names: ["MAGPIE_API_KEY"] },
        })
      }
    })

    const { key, source } = await resolveKey(ctx, id)
    const cacheFile = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "deka-opencode-magpie-connect", `${id}.json`)

    const fetchList = async () => {
      const res = await fetch(`${baseURL}/models`, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) throw new Error(`GET ${baseURL}/models: HTTP ${res.status}`)
      const list = parseList(await res.json())
      await mkdir(dirname(cacheFile), { recursive: true })
      await writeFile(cacheFile, JSON.stringify(list), { mode: 0o600 })
      return list
    }

    let list: Raw[]
    try {
      list = await fetchList()
    } catch (e) {
      console.error(`deka-opencode-magpie-connect: ${e}; using the last saved list (key source: ${source})`)
      list = await readFile(cacheFile, "utf8").then(JSON.parse, () => [])
    }

    await ctx.provider.transform((editor) => {
      editor.add({
        info: {
          ...Provider.Info.empty(Provider.ID.make(id)),
          integrationID: id,
          name,
          activation: "enabled",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL, apiKey: key },
        },
        models: toModels(id, list),
      })
    })

    if (websearch) {
      // baseURL normally ends in /v1; Magpie's MCP endpoints live at the origin root.
      // websearchURL overrides this for a gateway with a non-standard layout.
      const websearchURL =
        typeof o.websearchURL === "string"
          ? o.websearchURL
          : new URL("/mcp/magpie/web-search", baseURL).toString()
      await ctx.websearch.transform((editor) => {
        editor.add({
          id: websearchID,
          name: `${name} Web Search`,
          execute: async ({ query }, { signal }) => {
            const results = await searchMagpie({ url: websearchURL, key, query, signal })
            return results.map((result) => ({
              url: result.url,
              ...(result.title ? { title: result.title } : {}),
              ...(result.content ? { content: result.content } : {}),
              time: result.time,
            }))
          },
        })
      })
    }

    if (mcp) {
      const mcpURL =
        typeof o.mcpURL === "string" ? o.mcpURL : new URL("/mcp/magpie/hub", baseURL).toString()
      await ctx.mcp.transform((editor) => {
        editor.set(mcpName, {
          type: "remote",
          url: mcpURL,
          headers: { Authorization: `Bearer ${key}` },
          oauth: false,
          disabled: false,
        })
      })
    }

    // The background service lives for days: pick up models Magpie adds meanwhile.
    const minutes = typeof o.refreshMinutes === "number" && o.refreshMinutes > 0 ? o.refreshMinutes : 60
    const timer = setInterval(async () => {
      try {
        const next = await fetchList()
        if (JSON.stringify(next) === JSON.stringify(list)) return
        list = next
        await ctx.provider.reload()
      } catch (e) {
        console.error(`deka-opencode-magpie-connect: refresh failed: ${e}`)
      }
    }, minutes * 60_000)
    return () => clearInterval(timer)
  },
})