/**
 * model-fallback: an OpenCode (V2) server plugin.
 *
 * Moves a session to another model when its model runs out of limit or is
 * unavailable, and retries the failed request on the new model at once
 * instead of waiting out OpenCode's retries of the failed one. The session
 * stays on the fallback model until you switch it back in the model picker.
 *
 * Setup, in ~/.config/opencode/opencode.json ("package" is the path of this
 * folder, absolute or relative to the config file):
 *
 *   "plugins": [
 *     {
 *       "package": "/path/to/this/folder",
 *       "options": {
 *         "chains": {
 *           "claude-agent": ["claude-agent/fable", "claude-agent/opus", "opencode-go/deepseek-*-flash#max"],
 *           "anthropic": ["anthropic/fable", "anthropic/opus", "opencode-go/deepseek-*-flash#max"]
 *         }
 *       }
 *     }
 *   ]
 *
 * Options
 * -------
 * chains  Required. An object of fallback chains. Each key is a provider ID
 *         and its value is the ordered list of models to move through when a
 *         model of that provider fails. The key "*" is the chain for
 *         providers that have no chain of their own. A session moves down
 *         from whichever entry it is on; a model that is not in its chain
 *         starts at the first entry. A model with no chain under its own
 *         provider continues any chain that lists it.
 *
 *         An entry is "provider/model" or "provider/model#effort":
 *         - model is an exact ID from `opencode models`, or
 *         - a Claude family name (fable, opus, sonnet, haiku): the provider's
 *           newest version of it (a model named exactly that, such as
 *           claude-agent/opus, is used as it is), or
 *         - a pattern with "*", such as deepseek-*-flash: the highest
 *           matching version.
 *         - #effort picks that effort (variant). Without it the model runs at
 *           its default effort, and the entry stands for the model at any
 *           effort when finding where a session is in its chain.
 *         Entries whose model is missing, disabled or lacks the effort are
 *         skipped.
 *
 * log     Optional. Path of the file that records every switch, or false to
 *         record nothing. Default:
 *         ~/.local/share/opencode/log/model-fallback.log
 *
 * Behaviour
 * ---------
 * - Switches on rate limits, usage or quota limits, billing and credit caps,
 *   overload and server errors (HTTP 429, 402, 5xx, or an error that says
 *   so). Does not switch on sign-in errors (HTTP 401) or bad requests.
 * - Only the session's own model counts: a failed title or other side request
 *   on a different model does not move the session.
 * - A model that failed in a session is not picked again in that session for
 *   10 minutes, so two chains can't bounce a session back and forth.
 * - When no entry is left, OpenCode handles the error as usual.
 * - Changes to the options apply when the config is saved; no restart.
 *
 * The retry-hook approach and the entry parser are adapted from
 * opencode-fallback-model by vimtor (MIT):
 * https://github.com/vimtor/opencode-plugins/tree/main/packages/opencode-fallback-model
 *
 * Source: https://github.com/apoorvdarshan/opencode-fallback-chains (MIT)
 */
import { Plugin } from "@opencode/plugin"
import { appendFile, mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const COOLDOWN_MS = 10 * 60 * 1000
const MAX_TRACKED_SESSIONS = 1000
const FAMILY = /^[a-z]+$/
const VERSION = String.raw`\d+(?:[-.]\d+)*`

const LIMIT_ERROR =
  /rate.?limit|too many requests|quota|usage.?limit|limit (?:reached|exceeded|hit)|exceeded (?:your|the)|billing|credit balance|insufficient.?(?:credit|fund|balance|quota)|payment.?required|spend(?:ing)?.?(?:cap|limit)|overload|capacity|unavailable|server.?error|internal.?error|bad gateway|gateway time-?out/i
const SIGN_IN_ERROR = /invalid.?(?:api.?)?key|unauthori[sz]ed|authentication|sign.?in|log.?in|not logged in/i

export default Plugin.define({
  id: "model-fallback",
  async setup(ctx) {
    const chains = parseChains(ctx.options?.chains)
    if (chains.size === 0) {
      console.error("model-fallback: no valid chains in options.chains; the plugin is idle")
      return
    }
    const logPath = resolveLogPath(ctx.options?.log)
    const failures = new Map()

    await ctx.session.hook("retry", async (event) => {
      try {
        await handle(event)
      } catch (error) {
        await log(`error session=${event.sessionID} ${quote(error?.message ?? String(error))}`)
      }
    })

    async function handle(event) {
      if (!shouldSwitch(event.error)) return
      const current = toRef(event.model)
      if (await isSideRequest(event.sessionID, current)) return

      const failed = remember(event.sessionID, current, Date.now())
      const chain = chains.get(current.providerID) ?? chainListing(current) ?? chains.get("*")
      if (!chain) return

      const available = (await ctx.model.list()).data
      const next = pickNext(chain, current, available, failed)
      const reason = describe(event.error)
      if (!next) {
        await log(`exhausted session=${event.sessionID} agent=${event.agent} model=${format(current)} ${reason}`)
        return
      }
      await ctx.session.switchModel({ sessionID: event.sessionID, model: next })
      event.decision = { retry: true, delay: 0 }
      await log(
        `switch session=${event.sessionID} agent=${event.agent} from=${format(current)} to=${format(next)} ${reason}`,
      )
    }

    // A failed title or other side request runs on a different model from the
    // session's own; it must not move the session.
    async function isSideRequest(sessionID, current) {
      try {
        const session = await ctx.session.get({ sessionID })
        const model = session?.model ?? session?.data?.model
        if (!model?.providerID || !model?.id) return false
        return String(model.providerID) !== current.providerID || String(model.id) !== current.id
      } catch {
        return false
      }
    }

    function chainListing(current) {
      for (const chain of chains.values()) {
        if (chain.some((entry) => standsFor(entry, current))) return chain
      }
    }

    function remember(sessionID, ref, now) {
      let models = failures.get(sessionID)
      if (!models) {
        models = new Map()
        failures.set(sessionID, models)
        if (failures.size > MAX_TRACKED_SESSIONS) failures.delete(failures.keys().next().value)
      }
      for (const [key, at] of models) {
        if (now - at > COOLDOWN_MS) models.delete(key)
      }
      models.set(modelKey(ref), now)
      return models
    }

    async function log(line) {
      console.error(`model-fallback: ${line}`)
      if (!logPath) return
      try {
        await mkdir(dirname(logPath), { recursive: true })
        await appendFile(logPath, `${new Date().toISOString()} ${line}\n`)
      } catch {
        // The log is a convenience; never fail a request over it.
      }
    }
  },
})

function shouldSwitch(error) {
  const status = typeof error?.status === "number" ? error.status : undefined
  const text = `${error?.type ?? ""} ${error?.message ?? ""}`
  if (status === 401) return false
  if (status === 429 || status === 402 || (status !== undefined && status >= 500)) return true
  if (SIGN_IN_ERROR.test(text)) return false
  return LIMIT_ERROR.test(text)
}

// Walks down from the session's place in the chain to the first entry that
// resolves to a usable model other than the current one.
function pickNext(chain, current, available, failed) {
  const index = chain.findIndex((entry) => standsFor(entry, current))
  for (const entry of chain.slice(index + 1)) {
    if (standsFor(entry, current)) continue
    const ref = resolve(entry, available)
    if (!ref) continue
    if (modelKey(ref) === modelKey(current)) continue
    if (failed.has(modelKey(ref))) continue
    return ref
  }
}

// Whether a chain entry stands for the model a session is on.
function standsFor(entry, current) {
  if (entry.providerID !== current.providerID) return false
  if (entry.variant && entry.variant !== current.variant) return false
  if (entry.model === current.id) return true
  if (entry.model.includes("*")) return globPattern(entry.model).test(current.id)
  if (FAMILY.test(entry.model)) return new RegExp(`^claude-${entry.model}-${VERSION}(?:-fast)?$`).test(current.id)
  return false
}

// Turns a chain entry into a concrete, available model reference.
function resolve(entry, available) {
  const all = available.filter((model) => String(model.providerID) === entry.providerID)
  const pool = all.filter((model) => model.enabled !== false)
  let model
  if (entry.model.includes("*")) {
    const pattern = globPattern(entry.model)
    model = newest(pool.filter((item) => pattern.test(String(item.id))))
  } else {
    // An exact ID wins, and when that model is disabled the entry is skipped
    // rather than quietly resolved to a sibling version.
    const exact = all.find((item) => String(item.id) === entry.model)
    if (exact) {
      model = exact.enabled !== false ? exact : undefined
    } else if (FAMILY.test(entry.model)) {
      const pattern = new RegExp(`^claude-${entry.model}-${VERSION}$`)
      model = newest(pool.filter((item) => pattern.test(String(item.id))))
    }
  }
  if (!model) return
  if (entry.variant && !variantIDs(model).includes(entry.variant)) return
  return { providerID: entry.providerID, id: String(model.id), ...(entry.variant ? { variant: entry.variant } : {}) }
}

function newest(models) {
  return [...models].sort((a, b) => compareVersions(String(b.id), String(a.id)) || String(a.id).length - String(b.id).length)[0]
}

function compareVersions(a, b) {
  const left = (a.match(/\d+/g) ?? []).map(Number)
  const right = (b.match(/\d+/g) ?? []).map(Number)
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? -1) - (right[index] ?? -1)
    if (difference !== 0) return difference
  }
  return 0
}

function globPattern(glob) {
  const escaped = glob.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  return new RegExp(`^${escaped.join(".*")}$`)
}

function variantIDs(model) {
  if (!Array.isArray(model.variants)) return []
  return model.variants.map((variant) => String(typeof variant === "string" ? variant : variant?.id))
}

function parseChains(value) {
  const chains = new Map()
  if (!value || typeof value !== "object" || Array.isArray(value)) return chains
  for (const [providerID, list] of Object.entries(value)) {
    if (!Array.isArray(list)) {
      console.error(`model-fallback: chains.${providerID} is not a list; ignored`)
      continue
    }
    const entries = list.flatMap((item) => {
      const entry = parseEntry(item)
      if (!entry) console.error(`model-fallback: chains.${providerID} entry ${JSON.stringify(item)} is not "provider/model#effort"; ignored`)
      return entry ?? []
    })
    if (entries.length > 0) chains.set(providerID, entries)
  }
  return chains
}

function parseEntry(value) {
  if (typeof value !== "string") return
  const input = value.trim()
  const slash = input.indexOf("/")
  if (slash <= 0) return
  const hash = input.indexOf("#", slash + 1)
  const model = input.slice(slash + 1, hash === -1 ? undefined : hash)
  const variant = hash === -1 ? undefined : input.slice(hash + 1)
  if (!model || variant === "") return
  return { providerID: input.slice(0, slash), model, ...(variant ? { variant } : {}) }
}

function resolveLogPath(option) {
  if (option === false) return
  if (typeof option === "string" && option.trim()) {
    const path = option.trim()
    return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path
  }
  const data = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(data, "opencode", "log", "model-fallback.log")
}

function toRef(model) {
  return {
    providerID: String(model.providerID),
    id: String(model.id),
    ...(model.variant ? { variant: String(model.variant) } : {}),
  }
}

function modelKey(ref) {
  return `${ref.providerID}/${ref.id}`
}

function format(ref) {
  return `${modelKey(ref)}${ref.variant ? `#${ref.variant}` : ""}`
}

function describe(error) {
  const parts = []
  if (typeof error?.status === "number") parts.push(`status=${error.status}`)
  if (error?.type) parts.push(`type=${error.type}`)
  if (error?.message) parts.push(`message=${quote(String(error.message).slice(0, 300))}`)
  return parts.join(" ")
}

function quote(text) {
  return JSON.stringify(String(text).replace(/\s+/g, " "))
}
