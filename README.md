# opencode-fallback-chains

An [OpenCode](https://opencode.ai) V2 plugin that moves a session to another model when its model hits a limit or is unavailable, then retries the failed request on the new model straight away.

Each provider gets its own chain of fallbacks. A Claude subscription and an Anthropic API key are two accounts with separate limits, so each can have its own route.

OpenCode has no built-in fallback yet ([#48991](https://github.com/anomalyco/opencode/issues/48991)). This plugin fills the gap until it does.

## Install

Requires OpenCode V2. Tested with OpenCode 2.5.1.

Clone the repository anywhere, for example next to your OpenCode config:

```sh
git clone https://github.com/apoorvdarshan/opencode-fallback-chains \
  ~/.config/opencode/server-plugins/opencode-fallback-chains
```

Add it to `plugins` in `~/.config/opencode/opencode.json`. `package` is the folder's path, absolute or relative to the config file:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "./server-plugins/opencode-fallback-chains",
      "options": {
        "chains": {
          "claude-agent": ["claude-agent/fable", "claude-agent/opus", "opencode-go/deepseek-*-flash#max"],
          "anthropic": ["anthropic/fable", "anthropic/opus", "opencode-go/deepseek-*-flash#max"]
        }
      }
    }
  ]
}
```

OpenCode loads the plugin when the config is saved, with no restart. `opencode plugin list` then shows `model-fallback`.

## How a chain works

`chains` maps a provider ID to an ordered list of models. When a model of that provider fails, the session moves to the next entry below the one it is on. With the config above:

| The session is on | It moves to |
| --- | --- |
| `claude-agent/fable`, any effort | `claude-agent/opus` at its default effort |
| `claude-agent/opus`, any effort | the newest `opencode-go/deepseek-*-flash` at `max` effort |
| `claude-agent/sonnet` (not in the chain) | `claude-agent/fable`, the first entry |
| a model of a provider with no chain | nothing; OpenCode reports the error |

The `anthropic` chain works the same way on its own, so a session never moves between the two Claude accounts.

## Options

| Option | Meaning |
| --- | --- |
| `chains` | Required. An object whose keys are provider IDs and whose values are ordered lists of entries. The key `"*"` is the chain for providers that have no chain of their own. A model with no chain under its own provider continues any chain that lists it. |
| `log` | Optional. Path of the file that records every switch, or `false` to record nothing. Default: `~/.local/share/opencode/log/model-fallback.log`. |

An entry is `provider/model` or `provider/model#effort`:

| Entry | Resolves to |
| --- | --- |
| `openai/gpt-6.2-sol` | That exact model. Use IDs from `opencode models`. |
| `anthropic/opus` | A Claude family name (`fable`, `opus`, `sonnet`, `haiku`): the provider's newest version of it. A model named exactly that, such as `claude-agent/opus`, is used as it is. |
| `opencode-go/deepseek-*-flash` | A pattern with `*`: the highest matching version. |
| `...#max` | That effort (variant). Without `#effort` the model runs at its default effort, and the entry stands for the model at any effort when finding where a session is in its chain. |

Entries whose model is missing, disabled or lacks the effort are skipped.

## When it switches

It switches on errors that another model can get past:

- HTTP 429, 402 and 5xx responses
- errors that mention a rate, usage or quota limit, a billing or credit cap, overload, capacity or unavailability

It does not switch on sign-in errors (HTTP 401), bad requests or anything else. OpenCode handles those as usual.

## Good to know

- The session stays on the fallback model. Switch back in the model picker when the original works again.
- Switching models drops the provider's prompt cache, so the retried request costs more.
- Only the session's own model counts. If a request on a different model fails, such as a side request, the session is not moved.
- A model that failed in a session is not picked again in that session for 10 minutes, so two chains can't bounce a session back and forth.
- When no entry is left, OpenCode reports the error as usual.

## Log

Every switch is one line in the log file, and on the OpenCode server's standard error:

```text
2026-12-10T15:41:48.054Z switch session=ses_... agent=build from=claude-agent/fable#max to=claude-agent/opus status=429 type=provider.rate-limit message="Rate limit exceeded"
```

When a chain runs out, the line starts with `exhausted` instead of `switch`. The log holds error messages from providers, never prompts or responses.

## Compared with opencode-fallback-model

This plugin uses the same retry-hook approach as [opencode-fallback-model](https://github.com/vimtor/opencode-plugins/tree/main/packages/opencode-fallback-model) by vimtor, and its entry parser is adapted from that plugin. If one list for every model is enough for you, use that one: it installs from npm and updates itself.

| | opencode-fallback-model | opencode-fallback-chains |
| --- | --- | --- |
| Chains | One list for every model | One per provider, plus an optional `"*"` default |
| Switches on | Any failed request | Limits, billing caps, overload and server errors only |
| Model references | Exact IDs | Exact IDs, Claude family names and `*` patterns |
| Log | Standard error | Standard error and its own file |
| Install | npm | Clone this repository |

## Tests

```sh
npm test            # 17 unit tests, Node.js only
npm run test:e2e    # 5 end-to-end checks, needs the opencode CLI
```

The end-to-end script runs an isolated OpenCode (its own XDG directories and a private server) against a local mock provider. It never reaches a real provider or your OpenCode data. It uses `opencode` from your `PATH`, or the CLI bundled with OpenCode Desktop (Rune) on macOS when there is none; set `OPENCODE_BIN` to test another build. Run both before changing the plugin.

## License

MIT. Portions are adapted from opencode-fallback-model by vimtor, also MIT.
