// Antigravity speaks the Agent Client Protocol (JSON-RPC over stdio) through
// `agy acp`. Like the other CLIs, it owns credentials and conversation state.
const fs = require("node:fs")
const { homedir, tmpdir } = require("node:os")
const { isAbsolute, join, relative } = require("node:path")
const { pathToFileURL } = require("node:url")

// Antigravity's names for Chop's modes. Full access is a launch flag.
const modes = {
  ask: "default",
  edit: "accept-edits",
  quiet: "accept-edits",
  auto: "auto",
  full: "default",
}

function args({ mode, state }) {
  return [
    "acp",
    ...(mode === "full" ? ["--dangerously-skip-permissions"] : []),
    ...(state ? ["--gemini-dir", state] : []),
  ]
}

// Titles, previews and suggestions run against throwaway state, so they stay
// out of the user's conversation list. Sign-in lives in the system keychain.
// Keep the model settings, but never the rules that approve tools.
function temporaryState(home = homedir()) {
  const state = fs.mkdtempSync(join(tmpdir(), "chop-agy-"))
  try {
    const settings = JSON.parse(
      fs.readFileSync(
        join(home, ".gemini/antigravity-cli/settings.json"),
        "utf8"
      )
    )
    for (const key of ["permissions", "toolPermission", "agentMode"])
      delete settings[key]
    fs.mkdirSync(join(state, "antigravity-cli"))
    fs.writeFileSync(
      join(state, "antigravity-cli/settings.json"),
      JSON.stringify(settings),
      { mode: 0o600 }
    )
  } catch {
    // Most people have no settings file. The CLI starts with its defaults.
  }
  return state
}

// Describe a tool with the names the activity log already knows.
function describe({ name = "", kind, rawInput, locations }) {
  const input = rawInput ?? {}
  const path = input.Path ?? locations?.[0]?.path
  if (name === "invoke_subagent") return ["Agent", {}]
  if (name === "ask_question") return ["AskUserQuestion", {}]
  if (name === "call_mcp_tool")
    return ["mcpToolCall", { tool: input.ToolName ?? name }]
  if (/web_search|search_web/.test(name)) return ["WebSearch", {}]
  if (name === "generate_image")
    return ["mcpToolCall", { tool: "image_generation" }]
  if (kind === "execute") return ["Bash", { command: input.CommandLine }]
  if (kind === "edit")
    return [name === "write_file" ? "Write" : "Edit", { file_path: path }]
  if (kind === "delete" || kind === "move") return ["Edit", { file_path: path }]
  if (kind === "read") return ["Read", { file_path: path }]
  if (kind === "search") return ["Grep", {}]
  if (kind === "fetch") return ["WebFetch", {}]
  return [name, {}]
}

function approvalText({ name, title, kind, rawInput, locations }) {
  if (kind === "execute" && rawInput?.CommandLine)
    return [rawInput.CommandLine, rawInput.Cwd].filter(Boolean).join("\n")
  const paths = (locations ?? []).map((l) => l.path).filter(Boolean)
  return (
    (name || title || "Use a tool") +
    "\n" +
    (paths.length ? paths.join("\n") : JSON.stringify(rawInput ?? {}, null, 2))
  )
}

function real(path) {
  try {
    return fs.realpathSync(path)
  } catch {
    return undefined
  }
}
// Reading what the user attached needs no prompt. Resolve links first, so one
// inside a folder can't lead anywhere else.
function canRead({ kind, locations }, folders) {
  if (kind !== "read" || !locations?.length) return false
  const roots = folders.map(real).filter(Boolean)
  return locations.every(({ path }) => {
    const file = path && real(path)
    return (
      !!file &&
      roots.some((root) => {
        const inside = relative(root, file)
        return !inside.startsWith("..") && !isAbsolute(inside)
      })
    )
  })
}

// The CLI meters models in groups. Report the one this model draws from.
function usageWindows(report, model) {
  const groups = report?.command?.data?.groups
  if (!Array.isArray(groups)) return []
  const group =
    groups.find((g) => model && g.description?.includes(model)) ??
    (groups.length === 1 ? groups[0] : undefined)
  const minutes = { "5h": 300, weekly: 10080 }
  return (group?.buckets ?? [])
    .filter((b) => Number.isFinite(b.remaining_fraction) && minutes[b.window])
    .map((b) => ({
      usedPercent: 100 * (1 - b.remaining_fraction),
      windowDurationMins: minutes[b.window],
      resetsAt: Date.parse(b.reset_time) / 1000 || undefined,
    }))
    .sort((a, b) => a.windowDurationMins - b.windowDurationMins)
}

// Antigravity times clips as a plain web page would, which hides every clip
// after the first. HyperFrames runs an animation from its clip's data-start.
const timing =
  "Chop plays index.html with the HyperFrames runtime, not as a plain web page. The runtime shows each clip from its data-start for its data-duration, so never hide, show or schedule clips with CSS or scripts. It also runs a clip's CSS animations from that clip's data-start. Never repeat the start time in animation-delay. Use a delay only for a pause within the clip."

const declinedByUser =
  "The user declined that request. Don't try it another way. Continue with the rest of the task, or say what you couldn't do."
const declinedAutomatically =
  "That request isn't allowed here and was declined automatically. Don't try it another way. Finish with what you already have."

function agy({
  guidance,
  log,
  workers,
  model,
  effort,
  mode,
  roots,
  readable = [],
  write,
  session,
  cwd,
  prompt,
  update,
  finish,
  approve,
  usage,
  interactive,
}) {
  let sessionId
  let nextId = 0
  const replies = new Map()
  const send = (message) => write({ jsonrpc: "2.0", ...message })
  function request(method, params, done, failed) {
    const id = ++nextId
    replies.set(id, { done, failed })
    send({ id, method, params })
    return id
  }

  let ready
  const started = new Promise((resolve) => (ready = resolve))
  // The prompt whose answer ends the turn. Steering replaces it.
  let current
  let steering
  let messageId
  let text = ""
  let thinking = false
  let declined
  let retries = 0
  const agents = new Set()

  // Files the agent links to are inside this video. Show them as Chop's own
  // relative links, which open in Finder.
  const prefixes = [...new Set([cwd, real(cwd)].filter(Boolean))].flatMap(
    (dir) => [pathToFileURL(dir).href + "/", "file://" + dir + "/"]
  )
  const shown = () =>
    prefixes.reduce((all, prefix) => all.replaceAll(prefix, ""), text).trim()

  // A leading slash would run one of the CLI's own commands.
  const block = (content) => [
    {
      type: "text",
      text: /^\s*\//.test(content) ? "User message:\n" + content : content,
    },
  ]
  function ask(content) {
    const previous = current
    declined = undefined
    const id = request(
      "session/prompt",
      { sessionId, prompt: block(content) },
      (result) => (id === current ? ended(result) : steered(id)),
      (error) => {
        if (steering?.id !== id) return finish(failure(error))
        // The original turn is still running. Leave the message with the user.
        current = previous
        steering.resolve(false)
        steering = undefined
      }
    )
    current = id
    return id
  }
  // Sending another prompt ends the first one and carries the work on under
  // the second. Text up to here belongs above the user's message.
  function steered() {
    if (!steering) return
    const before = shown()
    text = ""
    messageId = undefined
    update({ text })
    steering.resolve({ before })
    steering = undefined
  }
  function ended({ stopReason }) {
    // The first prompt can finish on its own just as the next one arrives.
    steered()
    if (stopReason === "cancelled") return finish("Stopped")
    if (stopReason === "refusal")
      return finish("Antigravity declined to answer this request.")
    // The CLI ends the turn at a declined tool, before it says anything.
    if (declined) {
      if (declined === declinedByUser || retries++ < 3) {
        ask(declined)
        return
      }
      return finish("Antigravity stopped after its requests were declined.")
    }
    // It keeps the turn open for its subagents without reporting on each.
    for (const key of agents) workers.track(key, "completed")
    finish(null, shown(), sessionId)
  }

  function failure(error) {
    if (error.code === -32000 || /authentication required/i.test(error.message))
      return "Sign in to Antigravity, then try again."
    return error.message || "Antigravity could not complete the turn."
  }

  const option = (options, id) => options?.find((o) => o.id === id)
  function opened(result) {
    sessionId = result.sessionId ?? session
    let options = result.configOptions
    const available = result.modes?.availableModes?.map((m) => m.id)
    const wanted = modes[mode] ?? modes.edit
    // Some accounts don't offer Auto. Accept edits and ask about the rest.
    const modeId =
      available && !available.includes(wanted) ? modes.edit : wanted
    const configure = (configId, value, next, failed) =>
      request(
        "session/set_config_option",
        { sessionId, configId, value },
        (changed) => {
          options = changed?.configOptions ?? options
          next()
        },
        failed
      )
    const setMode = () =>
      request("session/set_mode", { sessionId, modeId }, () => {
        const chosen = option(options, "model")
        const name = chosen?.options?.find(
          (o) => o.value === chosen.currentValue
        )?.name
        update({ resolvedModel: name, activity: "Reading your request" })
        usage?.(name)
        ask(prompt)
        ready()
      })
    const setEffort = () => {
      const levels = option(options, "thought_level")?.options
      if (effort && levels?.some((l) => l.value === effort))
        configure("thought_level", effort, setMode)
      else setMode()
    }
    if (model)
      configure("model", model, setEffort, (error) =>
        finish(
          error.code === -32602
            ? "Antigravity doesn’t offer the model “" +
                model +
                "”. Choose another one."
            : failure(error)
        )
      )
    else setEffort()
  }

  function permission({ id, params }) {
    const { toolCall = {}, options = [] } = params
    const answer = (ok) => {
      const choice = options.find(
        (o) => o.kind === (ok ? "allow_once" : "reject_once")
      )
      send({
        id,
        result: {
          outcome: choice
            ? { outcome: "selected", optionId: choice.optionId }
            : { outcome: "cancelled" },
        },
      })
    }
    if (canRead(toolCall, [cwd, ...roots, ...readable])) return answer(true)
    let asking = true
    approve(approvalText(toolCall), (ok) => {
      if (!ok) declined = asking ? declinedAutomatically : declinedByUser
      answer(ok)
    })
    asking = false
  }

  function tool(call) {
    const { toolCallId: id, status, name, rawInput } = call
    const ended = status === "completed" || status === "failed"
    if (!ended || call.sessionUpdate === "tool_call")
      log.start(id, ...describe(call))
    if (ended) log.end(id, status === "failed")
    if (name !== "invoke_subagent") return
    // Launching is all this tool reports. The agent itself is still working.
    if (status === "failed") {
      agents.delete(id)
      workers.track(id, "failed", rawInput?.Role)
    } else if (!agents.has(id)) {
      agents.add(id)
      workers.track(id, "running", rawInput?.Role)
    }
  }

  function changed(change) {
    const kind = change.sessionUpdate
    if (kind === "usage_update") {
      if (change.used > 0)
        update({ tokens: change.used, contextSize: change.size })
      return
    }
    // Resuming can replay details of earlier turns.
    if (!current) return
    if (kind === "agent_thought_chunk") {
      if (!thinking) update({ activity: "Thinking" })
      thinking = true
      return
    }
    if (kind === "agent_message_chunk") {
      if (change.content?.type !== "text") return
      if (change.messageId !== messageId) {
        messageId = change.messageId
        text = ""
      }
      text += change.content.text
      thinking = false
      declined = undefined
      return update({ text: shown(), activity: "Responding" })
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      thinking = false
      return tool(change)
    }
    if (kind === "plan" && Array.isArray(change.entries)) {
      const plan = change.entries.slice(0, 32).map(({ content, status }) => ({
        step: String(content).slice(0, 320),
        status: status === "in_progress" ? "inProgress" : status,
      }))
      update({ plan })
    }
  }

  return {
    start() {
      request(
        "initialize",
        {
          protocolVersion: 1,
          clientInfo: { name: "chop", title: "Chop", version: "0.1.0" },
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        },
        () =>
          request(
            session ? "session/resume" : "session/new",
            {
              ...(session && { sessionId: session }),
              cwd,
              additionalDirectories: roots,
              mcpServers: [],
              _meta: {
                antigravity: {
                  systemPrompt: {
                    append: interactive ? guidance + "\n\n" + timing : guidance,
                  },
                },
              },
            },
            opened
          )
      )
    },
    async steer(instruction) {
      await started
      if (!current || steering) return false
      return new Promise((resolve) => {
        // Register first. The reply can't arrive before this returns.
        steering = { resolve }
        steering.id = ask(instruction)
      })
    },
    stop() {
      if (current) send({ method: "session/cancel", params: { sessionId } })
    },
    closed() {
      current = undefined
      ready()
      steering?.resolve(false)
      steering = undefined
    },
    receive(message) {
      const { id, method, params, result, error } = message
      if (method === "session/request_permission") return permission(message)
      if (method === "session/update") {
        if (params.sessionId === sessionId) changed(params.update)
        return
      }
      if (method) {
        if (id != null)
          send({ id, error: { code: -32601, message: "Unsupported request" } })
        return
      }
      const reply = replies.get(id)
      if (!reply) return
      replies.delete(id)
      if (!error) return reply.done(result ?? {})
      if (reply.failed) reply.failed(error)
      else finish(failure(error))
    },
  }
}

module.exports = {
  agy,
  args,
  temporaryState,
  usageWindows,
}
