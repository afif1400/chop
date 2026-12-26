const { execFile, spawn } = require("node:child_process")
const { readFile, realpath } = require("node:fs/promises")
const { tmpdir } = require("node:os")
const { join } = require("node:path")
const { createInterface } = require("node:readline")
const { parse } = require("smol-toml")

async function load(path, decode = JSON.parse) {
  try {
    return decode(await readFile(path, "utf8")) || {}
  } catch {
    return {}
  }
}
function setting(value) {
  return typeof value === "string" ? value.trim() : ""
}

// Only send model identifiers and effort levels across the renderer boundary.
exports.modelSettings = async function modelSettings(home, env = process.env) {
  const codex = env.CODEX_HOME || join(home, ".codex")
  const claude = env.CLAUDE_CONFIG_DIR || join(home, ".claude")
  const [config, cache, settings] = await Promise.all([
    load(join(codex, "config.toml"), parse),
    load(join(codex, "models_cache.json")),
    load(join(claude, "settings.json")),
  ])
  const profile = config.profiles?.[config.profile]
  const models = (Array.isArray(cache.models) ? cache.models : [])
    .filter((m) => m?.visibility === "list" && setting(m.slug))
    .map((m) => ({
      slug: m.slug,
      defaultEffort: setting(m.default_reasoning_level),
      levels: Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels
            .map((l) => setting(l?.effort))
            .filter(Boolean)
        : [],
    }))
  return {
    models,
    codex: {
      model: setting(profile?.model ?? config.model),
      effort: setting(
        profile?.model_reasoning_effort ?? config.model_reasoning_effort
      ),
    },
    claude: {
      model: setting(
        env.ANTHROPIC_MODEL || settings.env?.ANTHROPIC_MODEL || settings.model
      ),
      effort: setting(
        env.CLAUDE_CODE_EFFORT_LEVEL ||
          settings.env?.CLAUDE_CODE_EFFORT_LEVEL ||
          settings.effortLevel
      ),
    },
  }
}

// The CLI names the exact model behind each alias in its startup handshake.
// This never sends a prompt or uses the plan. Older CLIs simply answer less.
function handshake(command, env) {
  return new Promise((resolve) => {
    const child = spawn(
      command,
      [
        "-p",
        "--verbose",
        "--strict-mcp-config",
        "--no-session-persistence",
        "--settings",
        JSON.stringify({ disableAllHooks: true }),
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
      ],
      { cwd: tmpdir(), env, stdio: ["pipe", "pipe", "ignore"] }
    )
    const finish = (models = []) => {
      clearTimeout(timer)
      resolve(models)
      child.kill()
    }
    const timer = setTimeout(finish, 8000)
    child.once("error", () => finish())
    child.once("close", () => finish())
    child.stdin.on("error", () => {})
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        const message = JSON.parse(line)
        if (message.type !== "control_response") return
        const { models } = message.response.response
        finish(
          models
            .filter((m) => setting(m?.value))
            .map((m) => ({
              slug: m.value,
              resolved: setting(m.resolvedModel),
              older: m.overflow === true,
              levels: Array.isArray(m.supportedEffortLevels)
                ? m.supportedEffortLevels.filter(setting)
                : [],
            }))
        )
      } catch {
        finish()
      }
    })
    child.stdin.write(
      JSON.stringify({
        type: "control_request",
        request_id: "models",
        request: { subtype: "initialize" },
      }) + "\n"
    )
  })
}

// Antigravity lists every effort as its own model. Offer them as one model
// with levels, but only when the slug and the label agree on the level.
const efforts = ["none", "low", "medium", "high", "xhigh", "max"]
function splitLabel(text) {
  const [, label, level] = /^(.+?)\s*\(([a-z]+)\)$/i.exec(text) || []
  const effort = level?.toLowerCase()
  return efforts.includes(effort) ? { label, effort } : { label: text }
}
function parseAgyModels(text) {
  const models = new Map()
  for (const line of text.split("\n")) {
    const [id, name] = line.split("\t").map((part) => part.trim())
    if (!name || !/^[a-z0-9][a-z0-9._:/-]{0,119}$/i.test(id)) continue
    const { label, effort } = splitLabel(name)
    const grouped = effort && id.endsWith("-" + effort)
    const slug = grouped ? id.slice(0, -effort.length - 1) : id
    const model = models.get(slug) || {
      slug,
      label: grouped ? label : name,
      levels: [],
    }
    if (grouped && !model.levels.includes(effort)) model.levels.push(effort)
    models.set(slug, model)
  }
  for (const { levels } of models.values())
    levels.sort((a, b) => efforts.indexOf(a) - efforts.indexOf(b))
  return [...models.values()]
}
exports.parseAgyModels = parseAgyModels

// The CLI saves the default by its label, such as "Gemini Neon (High)".
exports.agyDefault = async function agyDefault(home, models) {
  const settings = await load(
    join(home, ".gemini/antigravity-cli/settings.json")
  )
  const name = setting(settings.model)
  const exact = models.find((m) => !m.levels.length && m.label === name)
  if (exact) return { model: exact.slug, effort: "" }
  const { label, effort } = splitLabel(name)
  const model = models.find(
    (m) => m.label === label && m.levels.includes(effort)
  )
  return model ? { model: model.slug, effort } : { model: "", effort: "" }
}

// Listing models doesn't send a prompt or use the plan.
function listAgy(command, env) {
  return new Promise((resolve) => {
    const child = execFile(
      command,
      ["models"],
      { cwd: tmpdir(), env, timeout: 10000, killSignal: "SIGKILL" },
      (error, stdout) => resolve(error ? [] : parseAgyModels(stdout))
    )
    child.stdin?.on("error", () => {})
    child.stdin?.end()
  })
}

const known = new Map()
// Updating the CLI changes its real path, which refreshes the list at once.
async function cached(name, home, env, list) {
  const path = [
    env.PATH,
    join(home, ".local/bin"),
    join(home, ".bun/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ].join(":")
  let command
  for (const folder of path.split(":")) {
    command = await realpath(join(folder, name)).catch(() => undefined)
    if (command) break
  }
  if (!command) return []
  const now = Date.now()
  let entry = known.get(name)
  if (entry?.command !== command || now - entry.time > 3600000) {
    const childEnv = { ...env, PATH: path }
    delete childEnv.ELECTRON_RUN_AS_NODE
    delete childEnv.CLAUDECODE
    const fresh = { command, time: now, models: list(command, childEnv) }
    entry = fresh
    known.set(name, fresh)
    // Retry soon if the CLI was busy updating or signed out.
    void fresh.models.then((models) => {
      if (!models.length) fresh.time = now - 3600000 + 60000
    })
  }
  return entry.models
}
exports.claudeModels = (home, env = process.env) =>
  cached("claude", home, env, handshake)
exports.agyModels = (home, env = process.env) =>
  cached("agy", home, env, listAgy)
