import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Credential } from "@opencode/plugin"

export type ResolvedKey = { key: string; source: string }

export const authenticationHelp =
  "Set MAGPIE_API_KEY (opencode service set env MAGPIE_API_KEY <key>), " +
  'run "opencode auth login magpie --method key", or set the "keyFile" option.'

const home = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p)

type AuthContext = {
  options: Record<string, unknown>
  integration: {
    connection: {
      active(id: string): Promise<unknown>
      resolve(c: unknown): Promise<Credential.Value | undefined>
    }
  }
}

// The gateway key, in the order the user chose:
// 1. the feature's configured API-key environment variable (when given)
// 2. MAGPIE_API_KEY on the server process (opencode service set env MAGPIE_API_KEY ...)
// 3. the key saved by `opencode auth login` / /connect (credential store)
// 4. the "keyFile" option, a file holding the key
// Missing credentials are normal during setup. Returning undefined lets the plugin
// finish registration so /connect and `opencode auth login magpie` remain available.
export async function resolveKey(
  ctx: AuthContext,
  providerID: string,
  envName = "MAGPIE_API_KEY",
): Promise<ResolvedKey | undefined> {
  const envNames = envName && envName !== "MAGPIE_API_KEY" ? [envName, "MAGPIE_API_KEY"] : ["MAGPIE_API_KEY"]
  for (const name of envNames) {
    const env = process.env[name]?.trim()
    if (env) return { key: env, source: name }
  }

  try {
    const connection = await ctx.integration.connection.active(providerID)
    const credential = connection ? await ctx.integration.connection.resolve(connection) : undefined
    const key = credential?.type === "key" ? credential.key.trim() : undefined
    if (key) return { key, source: "opencode auth" }
  } catch {
    // an unconnected provider throws here; fall through to the key file
  }

  const keyFile = ctx.options.keyFile
  if (typeof keyFile === "string" && keyFile !== "") {
    try {
      const key = (await readFile(home(keyFile), "utf8")).trim()
      if (key) return { key, source: keyFile }
    } catch (e) {
      // A missing or unreadable optional file must not prevent keyless registration.
      if ((e as { code?: string }).code !== "ENOENT") {
        console.error(`deka-opencode-magpie-connect: could not read keyFile ${keyFile}: ${e}`)
      }
    }
  }

  return undefined
}

export function sameAuth(a: ResolvedKey | undefined, b: ResolvedKey | undefined): boolean {
  return a?.key === b?.key && a?.source === b?.source
}
