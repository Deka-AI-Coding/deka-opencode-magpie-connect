deka-opencode-magpie-connect is an OpenCode V2 plugin for a Magpie gateway: it registers a provider whose models come from Magpie's `/v1/models`, so no model list has to be written into `opencode.jsonc` or kept up to date by hand. It uses Magpie's OpenAI-compatible Responses API (`/responses`) rather than Chat Completions. It also registers Magpie as a provider for OpenCode's native `web_search` tool.

Each model gets Magpie's label, context and output limits, input types (text, image, pdf, …) and reasoning levels (low … max, as OpenCode variants). The list is read when OpenCode starts and again every hour. If Magpie can't be reached, the last list saved in `$XDG_CACHE_HOME/deka-opencode-magpie-connect/<id>.json` is used.

Unlike built-in provider discovery (`discovery: { format: "openai" | "openrouter" }`), which only reads OpenAI/OpenRouter-shaped model lists, this plugin understands Magpie's own fields (`modalities`, `reasoning_levels`, `context_length`, `max_output_tokens`), so variants and image input survive.

## Authentication

The gateway key is resolved in this order:

1. **`MAGPIE_API_KEY`** on the server process. For the shared background server:

   ```bash
   opencode service set env MAGPIE_API_KEY <key>
   ```

2. **The stock OpenCode login**: a saved account for the `magpie` integration, created by

   ```bash
   opencode auth login magpie --method key
   # or /connect → magpie → Manually enter API Key in the TUI
   ```

   The plugin registers the `magpie` integration and its API-key method automatically, so no separate `providers.magpie` declaration is needed. The same saved credential is used for models, native web search, and the optional MCP hub.

   **A key is not required at startup.** The plugin and login methods still register when no credential exists; the provider stays inactive and no gateway request is made. After `/connect` or `opencode auth login magpie --method key`, the plugin resolves the new credential and activates without a restart.

3. **The `keyFile` option**: a file holding the key (`~` is expanded). A missing key file does not prevent keyless registration.

## Install

Add it to `opencode.jsonc`:

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/deka-opencode-magpie-connect",
      "options": {
        "baseURL": "https://magpie.example.com/v1",
        // optional: "keyFile" (fallback when MAGPIE_API_KEY and auth login are unset),
        // "id" (default "magpie"), "name" (default "Magpie"), "refreshMinutes" (default 60)
      },
    },
  ],
}
```

OpenCode picks up the change by itself (or run `opencode service restart`). Models appear as `magpie/<provider>/<model>`, e.g. `magpie/group/auto-strata#high`.

If `opencode.jsonc` already declares a `providers.magpie` entry (e.g. hand-written models or `discovery`), remove it: the plugin registers the same provider id, and duplicate declarations fight over it.

## Native web search

Magpie advertises search at `/mcp/magpie/web-search`, using MCP Streamable HTTP rather than a plain REST endpoint. The plugin implements that protocol internally and registers a native OpenCode websearch provider. It does **not** add an MCP server or a separate MCP search tool. The same `web_search` tool is also available through the hub at `/mcp/magpie/hub` (named `magpie-web-search__web_search` there); the plugin discovers the tool name via MCP `tools/list`, so `websearchURL` may point at either endpoint.

Select it in `opencode.jsonc`:

```jsonc
{
  "websearch": {
    "provider": "magpie"
  }
}
```

The stock `web_search` tool now uses Magpie's configured search backend and returns normal OpenCode results with titles, URLs and content. Search options default to eight results with high context. The endpoint defaults to `/mcp/magpie/web-search` on the `baseURL` origin; plugin options can customize it. `websearchEnv` names an environment variable checked first for the web-search key (default `MAGPIE_API_KEY`), falling back to the normal credential resolution.

```jsonc
{
  "plugins": [{
    "package": "/absolute/path/to/deka-opencode-magpie-connect",
    "options": {
      "baseURL": "https://magpie.example.com/v1",
      // optional: "websearch": false,
      // "websearchID": "magpie",
      // "websearchURL": "https://magpie.example.com/mcp/magpie/web-search", // or ".../mcp/magpie/hub"
      // "websearchEnv": "MAGPIE_WEBSEARCH_API_KEY"
    }
  }]
}
```

Magpie currently returns numbered text results, which the plugin converts to OpenCode's result shape. It also accepts structured results if Magpie supplies them in the future.

## Optional MCP hub

MCP registration is **disabled by default**. Set `"mcp": true` in the plugin options to register Magpie's remote hub as `magpie-hub`:

```jsonc
{
  "plugins": [{
    "package": "/absolute/path/to/deka-opencode-magpie-connect",
    "options": {
      "baseURL": "https://magpie.example.com/v1",
      "mcp": true
      // optional: "mcpName": "magpie-hub",
      // "mcpURL": "https://magpie.example.com/mcp/magpie/hub",
      // "mcpEnv": "MAGPIE_MCP_API_KEY"
    }
  }]
}
```

The hub URL defaults to `/mcp/magpie/hub` on the `baseURL` origin. It uses `mcpEnv` for its key (default `MAGPIE_API_KEY`), falling back to the same resolved gateway key as models and native web search. This is a real MCP server registration, separate from the native web-search provider above.

## Develop

```bash
bun test
```

## License

MIT. This project is based on [opencode-magpie-models](https://github.com/seanmamasde/opencode-magpie-models) by seanmamasde; the original MIT license is preserved verbatim in [LICENSE.opencode-magpie-models.md](LICENSE.opencode-magpie-models.md).