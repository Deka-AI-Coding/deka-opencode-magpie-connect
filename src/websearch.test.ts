import { expect, test } from "bun:test"
import { findWebSearchTool, parseSearchText, parseToolResult } from "./websearch"

test("parses Magpie's numbered title, URL and content response", () => {
  const results = parseSearchText(
    "1. First result — https://example.com/one\nFirst page content.\n\n" +
      "2. Second result — https://example.com/two\nSecond page content.",
  )
  expect(results).toEqual([
    {
      title: "First result",
      url: "https://example.com/one",
      content: "First page content.",
      time: {},
    },
    {
      title: "Second result",
      url: "https://example.com/two",
      content: "Second page content.",
      time: {},
    },
  ])
})

test("returns no results for an empty response", () => {
  expect(parseSearchText("No results found.")).toEqual([])
})

test("prefers structured results when Magpie supplies them", () => {
  expect(
    parseToolResult({
      structuredContent: {
        results: [{ url: "https://example.com", title: "Example", content: "Text", time: { published: 123 } }],
      },
      content: [{ type: "text", text: "ignored" }],
    }),
  ).toEqual([{ url: "https://example.com", title: "Example", content: "Text", time: { published: 123 } }])
})

test("surfaces MCP tool errors", () => {
  expect(() =>
    parseToolResult({ isError: true, content: [{ type: "text", text: "search unavailable" }] }),
  ).toThrow("search unavailable")
})

test("discovers web_search in the standalone server and hub tool names", () => {
  expect(findWebSearchTool([{ name: "web_search" }, { name: "web_fetch" }])).toBe("web_search")
  expect(findWebSearchTool([{ name: "magpie-web-search__web_search" }, { name: "magpie-web-search__web_fetch" }])).toBe(
    "magpie-web-search__web_search",
  )
  expect(findWebSearchTool([{ name: "web_fetch" }])).toBeUndefined()
  expect(findWebSearchTool(undefined)).toBeUndefined()
})
