import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { Integration, Model, Plugin, Provider } from "@opencode/plugin"
import { authenticationHelp, resolveKey, sameAuth } from "./auth"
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
      websearchEnv?: unknown
      mcp?: unknown
      mcpName?: unknown
      mcpURL?: unknown
      mcpEnv?: unknown
    }
    if (typeof o.baseURL !== "string") throw new Error("deka-opencode-magpie-connect: option baseURL is required")
    const baseURL = o.baseURL.replace(/\/+$/, "")
    const id = typeof o.id === "string" ? o.id : "magpie"
    const integrationID = Integration.ID.make(id)
    const name = typeof o.name === "string" ? o.name : "Magpie"
    const websearch = o.websearch !== false
    const websearchID = typeof o.websearchID === "string" ? o.websearchID : "magpie"
    const websearchEnv =
      typeof o.websearchEnv === "string" && o.websearchEnv.trim() ? o.websearchEnv.trim() : "MAGPIE_API_KEY"
    const mcp = o.mcp === true
    const mcpName = typeof o.mcpName === "string" && o.mcpName ? o.mcpName : "magpie-hub"
    const mcpEnv = typeof o.mcpEnv === "string" && o.mcpEnv.trim() ? o.mcpEnv.trim() : "MAGPIE_API_KEY"

    // Registration must finish even when no key exists, otherwise OpenCode rolls
    // back the integration and /connect cannot be used to recover the plugin.
    await ctx.integration.transform((editor) => {
      editor.update(id, (integration) => {
        integration.name = name
      })
      editor.method.update({
        integrationID: id,
        method: { type: "key", label: "Magpie gateway API key" },
      })
      editor.method.update({
        integrationID: id,
        method: { type: "env", names: ["MAGPIE_API_KEY"] },
      })
    })

    const cacheFile = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "deka-opencode-magpie-connect", `${id}.json`)
    let auth = await resolveKey(ctx, id)
    let mcpAuth = mcp ? await resolveKey(ctx, id, mcpEnv) : undefined
    let list = await readFile(cacheFile, "utf8")
      .then((text) => parseList({ data: JSON.parse(text) }))
      .catch(() => [] as Raw[])
    let initialized = false

    if (!auth) {
      console.warn(`deka-opencode-magpie-connect: no Magpie key; provider is inactive until authenticated. ${authenticationHelp}`)
    }

    const fetchList = async (key: string) => {
      const res = await fetch(`${baseURL}/models`, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) throw new Error(`GET ${baseURL}/models: HTTP ${res.status}`)
      const next = parseList(await res.json())
      await mkdir(dirname(cacheFile), { recursive: true })
      await writeFile(cacheFile, JSON.stringify(next), { mode: 0o600 })
      return next
    }

    // Transforms are repeatable and read the latest state on every reload.
    await ctx.provider.transform((editor) => {
      editor.add({
        info: {
          ...Provider.Info.empty(Provider.ID.make(id)),
          integrationID,
          name,
          activation: auth ? "enabled" : "auto",
          package: "@opencode/ai/providers/openai-compatible/responses",
          settings: { baseURL, ...(auth ? { apiKey: auth.key } : {}) },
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
            // Resolve at use time so a login takes effect even before the event
            // refresh has finished. Never issue a request with an empty key.
            const credential = await resolveKey(ctx, id, websearchEnv)
            if (!credential) throw new Error(`deka-opencode-magpie-connect: no Magpie key. ${authenticationHelp}`)
            const results = await searchMagpie({ url: websearchURL, key: credential.key, query, signal })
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
          headers: mcpAuth ? { Authorization: `Bearer ${mcpAuth.key}` } : {},
          oauth: false,
          disabled: !mcpAuth,
        })
      })
    }

    const reload = async () => {
      await Promise.all([
        ctx.provider.reload(),
        ...(websearch ? [ctx.websearch.reload()] : []),
        ...(mcp ? [ctx.mcp.reload()] : []),
      ])
    }

    const refreshNow = async () => {
      const previous = auth
      const previousMcp = mcpAuth
      auth = await resolveKey(ctx, id)
      mcpAuth = mcp ? await resolveKey(ctx, id, mcpEnv) : undefined
      const authChanged = !sameAuth(previous, auth)
      const mcpAuthChanged = !sameAuth(previousMcp, mcpAuth)
      let listChanged = false

      if (auth) {
        try {
          const next = await fetchList(auth.key)
          listChanged = JSON.stringify(next) !== JSON.stringify(list)
          list = next
        } catch (e) {
          console.error(`deka-opencode-magpie-connect: ${e}; using the last saved list (key source: ${auth.source})`)
        }
      }

      if (authChanged || mcpAuthChanged || listChanged || !initialized) await reload()
      initialized = true
    }

    // Serialize credential events and timer refreshes so an older request cannot
    // overwrite newer authentication state.
    let queue = Promise.resolve()
    const refresh = () => {
      queue = queue.then(refreshNow, refreshNow).catch((e) => {
        console.error(`deka-opencode-magpie-connect: refresh failed: ${e}`)
      })
      return queue
    }

    // Start listening before the initial refresh, but never await the long-lived
    // stream itself. A login during startup is queued behind that refresh.
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["credential.updated", "credential.switched"],
          signal: controller.signal,
        })) {
          if (event.data.integrationID === id) await refresh()
        }
      } catch (e) {
        if (!controller.signal.aborted) console.error(`deka-opencode-magpie-connect: credential watch failed: ${e}`)
      }
    })()

    await refresh()

    // Also picks up keyFile and process-environment changes without a credential event.
    const minutes = typeof o.refreshMinutes === "number" && o.refreshMinutes > 0 ? o.refreshMinutes : 60
    const timer = setInterval(() => void refresh(), minutes * 60_000)
    return () => {
      controller.abort()
      clearInterval(timer)
    }
  },
})
