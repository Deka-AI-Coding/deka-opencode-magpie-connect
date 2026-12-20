deka-opencode-magpie-connect is an OpenCode V2 plugin for a Magpie gateway: it registers a provider whose models come from Magpie's `/v1/models`, so no model list has to be written into `opencode.jsonc` or kept up to date by hand.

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

   `opencode auth login` offers a provider when its id exists in the config or as a registered integration. If the picker doesn't list `magpie`, declare it first in `opencode.jsonc` (any provider entry with that id works, even with no models), log in, then let the plugin's registration take over.

3. **The `keyFile` option**: a file holding the key (`~` is expanded).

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

## Develop

```bash
bun test
```

## License

MIT