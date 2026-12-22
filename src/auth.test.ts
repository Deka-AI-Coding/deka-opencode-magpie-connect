import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { resolveKey, sameAuth } from "./auth"

const originalKey = process.env.MAGPIE_API_KEY
const originalTmp = process.env.TMPDIR
const temporaryRoot = "/tmp/opencode/magpie-unit"
const temporary: string[] = []

afterEach(async () => {
  if (originalKey === undefined) delete process.env.MAGPIE_API_KEY
  else process.env.MAGPIE_API_KEY = originalKey
  if (originalTmp === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = originalTmp
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

function context(keyFile?: string) {
  const connection: {
    active: (id: string) => Promise<unknown>
    resolve: (connection: unknown) => Promise<{ type: "key"; key: string } | undefined>
  } = {
    active: async () => undefined,
    resolve: async () => undefined,
  }
  return {
    options: keyFile ? { keyFile } : {},
    integration: { connection },
  }
}

describe("resolveKey", () => {
  test("returns undefined instead of throwing when no credential is configured", async () => {
    delete process.env.MAGPIE_API_KEY
    expect(await resolveKey(context(), "magpie")).toBeUndefined()
  })

  test("a missing optional keyFile does not prevent keyless registration", async () => {
    delete process.env.MAGPIE_API_KEY
    expect(await resolveKey(context("/definitely/missing/magpie-key"), "magpie")).toBeUndefined()
  })

  test("reads a saved OpenCode credential", async () => {
    delete process.env.MAGPIE_API_KEY
    const ctx = context()
    ctx.integration.connection.active = async () => ({ id: "connection" })
    ctx.integration.connection.resolve = async () => ({ type: "key", key: " saved-key \n" })
    expect(await resolveKey(ctx, "magpie")).toEqual({ key: "saved-key", source: "opencode auth" })
  })

  test("uses a configured feature env var and falls back to MAGPIE_API_KEY", async () => {
    process.env.MAGPIE_WEBSEARCH_API_KEY = " in-use "
    process.env.MAGPIE_API_KEY = " base "
    try {
      expect(await resolveKey(context(), "magpie", "MAGPIE_WEBSEARCH_API_KEY")).toEqual({
        key: "in-use",
        source: "MAGPIE_WEBSEARCH_API_KEY",
      })
      expect(await resolveKey(context(), "magpie", "MAGPIE_MISSING_KEY")).toEqual({
        key: "base",
        source: "MAGPIE_API_KEY",
      })
      delete process.env.MAGPIE_API_KEY
      expect(await resolveKey(context(), "magpie", "MAGPIE_MISSING_KEY")).toBeUndefined()
    } finally {
      delete process.env.MAGPIE_WEBSEARCH_API_KEY
      delete process.env.MAGPIE_API_KEY
    }
  })

  test("reads a keyFile and compares authentication state", async () => {
    delete process.env.MAGPIE_API_KEY
    process.env.TMPDIR = temporaryRoot
    await mkdir(temporaryRoot, { recursive: true })
    const directory = await mkdtemp(join(temporaryRoot, "auth-"))
    temporary.push(directory)
    const keyFile = join(directory, "key")
    await writeFile(keyFile, " file-key \n", { mode: 0o600 })
    const resolved = await resolveKey(context(keyFile), "magpie")
    expect(resolved).toEqual({ key: "file-key", source: keyFile })
    expect(sameAuth(resolved, { key: "file-key", source: keyFile })).toBeTrue()
    expect(sameAuth(resolved, undefined)).toBeFalse()
  })
})
