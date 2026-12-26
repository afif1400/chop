import assert from "node:assert/strict"
import { test } from "node:test"
import { createRequire } from "node:module"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import childProcess from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const require = createRequire(import.meta.url)
const { temporaryState, usageWindows } = require("./antigravity.cjs")
const roots = ["/Videos/First take", "/Videos/Second take"]

// Capture both sides of the CLI protocols without starting a real provider.
function start(t, provider, options = {}) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {},
  })
  const requests = []
  const updates = []
  const spawn = t.mock.method(childProcess, "spawn", () => child)
  child.stdin.on("data", (line) => requests.push(JSON.parse(line)))
  const file = require.resolve("./providers.cjs")
  delete require.cache[file]
  const job = require(file).launch({
    provider,
    writableRoots: roots,
    prompt: "Edit these clips",
    update: (patch) => updates.push(patch),
    ...options,
  })
  t.after(() => {
    job.stop()
    delete require.cache[file]
  })
  const send = (event) => child.stdout.write(JSON.stringify(event) + "\n")
  if (provider === "codex") {
    send({ id: 1, result: {} })
    send({ id: 2, result: { thread: { id: "parent" } } })
  }
  return {
    args: spawn.mock.calls[0].arguments[1],
    child,
    job,
    send,
    updates,
    requests,
    workers: () => updates.findLast((u) => u.workers)?.workers,
  }
}

test("Codex scopes resumed edits and separates parallel workers from the parent", async (t) => {
  const { send, requests, workers, job, updates } = start(t, "codex", {
    session: "parent",
  })
  const { method, params } = requests.find((r) => r.id === 2)
  assert.equal(method, "thread/resume")
  assert.equal(params.sandbox, "workspace-write")
  assert.deepEqual(params.config.sandbox_workspace_write.writable_roots, roots)
  assert.equal(params.config.features.multi_agent_v2, true)
  const first = "private-thread-1",
    second = "private-thread-2"
  const event = (item) =>
    send({ method: "item/completed", params: { threadId: "parent", item } })
  event({
    type: "subAgentActivity",
    agentThreadId: first,
    agentPath: "/root/opening_titles",
    kind: "started",
  })
  event({
    type: "collabAgentToolCall",
    tool: "spawnAgent",
    status: "completed",
    receiverThreadIds: [second],
    prompt: "private instructions",
  })
  assert.deepEqual(
    workers().map((w) => w.status),
    ["running", "running"]
  )
  send({
    method: "item/started",
    params: {
      threadId: first,
      item: { type: "commandExecution", command: "ffmpeg private.mp4" },
    },
  })
  assert.equal(workers()[0].activity, "Running FFmpeg")
  send({
    method: "item/agentMessage/delta",
    params: { threadId: second, delta: "private response" },
  })
  event({
    type: "collabAgentToolCall",
    tool: "wait",
    agentsStates: {
      [first]: { status: "completed", message: "private output" },
      [second]: { status: "errored" },
    },
  })
  event({
    type: "collabAgentToolCall",
    tool: "closeAgent",
    agentsStates: { [first]: { status: "shutdown" } },
  })
  event({ type: "subAgentActivity", agentThreadId: second, kind: "completed" })
  event({ type: "agentMessage", text: "One edit complete" })
  send({
    method: "turn/completed",
    params: { threadId: "parent", turn: { status: "completed" } },
  })
  assert.equal((await job.result).text, "One edit complete")
  assert.deepEqual(
    workers().map((w) => [w.label, w.status]),
    [
      ["Opening titles", "completed"],
      ["Agent 2", "failed"],
    ]
  )
  assert.doesNotMatch(JSON.stringify(updates), /private/)
})

test("Claude distinguishes a background launch receipt from completion and ignores child replies", async (t) => {
  const { args, send, workers, job, updates } = start(t, "claude")
  assert.deepEqual(
    args.slice(args.indexOf("--add-dir") + 1, args.indexOf("--verbose")),
    roots
  )
  assert.ok(JSON.parse(args[args.indexOf("--agents") + 1])["chop-editor"])
  const block = { type: "tool_use", id: "worker1", name: "Agent" }
  send({ type: "stream_event", event: { content_block: block } })
  send({
    type: "assistant",
    session_id: "parent",
    message: {
      content: [
        {
          ...block,
          input: {
            description: "Opening",
            prompt: "private notes",
            run_in_background: true,
          },
        },
        {
          ...block,
          id: "worker2",
          name: "Task",
          input: { description: "Closing" },
        },
      ],
    },
  })
  send({
    type: "system",
    subtype: "task_started",
    tool_use_id: "worker1",
    task_id: "bg",
  })
  send({
    type: "user",
    message: {
      content: [
        { type: "tool_result", tool_use_id: "worker1" },
        { type: "tool_result", tool_use_id: "worker2", is_error: true },
      ],
    },
  })
  send({
    type: "assistant",
    session_id: "private session",
    parent_tool_use_id: "worker1",
    message: {
      model: "private model",
      content: [
        { type: "text", text: "private reply" },
        {
          type: "tool_use",
          name: "Read",
          input: { file_path: "private/index.html" },
        },
      ],
    },
  })
  assert.deepEqual(
    workers().map((w) => w.status),
    ["running", "failed"]
  )
  assert.equal(workers()[0].activity, "Reading the composition")
  send({
    type: "system",
    subtype: "task_notification",
    task_id: "bg",
    status: "completed",
  })
  send({ type: "result", subtype: "success", result: "Done" })
  assert.deepEqual(await job.result, { session: "parent", text: "Done" })
  assert.deepEqual(
    workers().map((w) => [w.label, w.status]),
    [
      ["Opening", "completed"],
      ["Closing", "failed"],
    ]
  )
  assert.doesNotMatch(JSON.stringify(updates), /private/)
})

test("Codex keeps ask mode read-only and stops active workers with the parent", async (t) => {
  const { send, job, workers, requests } = start(t, "codex", { mode: "ask" })
  const { params } = requests.find((r) => r.id === 2)
  assert.equal(params.sandbox, "read-only")
  assert.deepEqual(params.config.sandbox_workspace_write.writable_roots, [])
  send({
    method: "item/completed",
    params: {
      threadId: "parent",
      item: {
        type: "collabAgentToolCall",
        tool: "wait",
        agentsStates: {
          a: { status: "completed" },
          b: { status: "pendingInit" },
          c: { status: "running" },
        },
      },
    },
  })
  job.stop()
  assert.equal((await job.result).error, "Stopped")
  assert.deepEqual(
    workers().map((w) => w.status),
    ["completed", "stopped", "stopped"]
  )
})

test("Claude keeps manual approval for ask mode without extra directories", (t) => {
  const { args } = start(t, "claude", { mode: "ask" })
  assert.equal(args[args.indexOf("--permission-mode") + 1], "manual")
  assert.ok(!args.includes("--add-dir"))
})

test("steers preserve the visible prefix and split cumulative completions only once", async (t) => {
  const { send, job, requests, updates } = start(t, "codex")
  send({ id: 3, result: { turn: { id: "running" } } })
  const delta = (delta) =>
    send({
      method: "item/agentMessage/delta",
      params: { threadId: "parent", itemId: "reply", delta },
    })
  const accept = () =>
    send({ id: requests.at(-1).id, result: { turnId: "running" } })
  delta("Before")
  const first = job.steer("First")
  delta(" during")
  accept()
  assert.deepEqual(await first, { before: "Before" })
  assert.equal(updates.at(-1).text, " during")
  const second = job.steer("Second")
  accept()
  assert.deepEqual(await second, { before: " during" })
  delta(" after")
  send({
    method: "item/completed",
    params: {
      threadId: "parent",
      item: { type: "agentMessage", id: "reply", text: "Before during after" },
    },
  })
  send({
    method: "turn/completed",
    params: { threadId: "parent", turn: { status: "completed" } },
  })
  assert.equal((await job.result).text, " after")
})

test("usage indicators handle missing plan data and ignore child contexts", (t) => {
  const { send, updates } = start(t, "codex")
  send({ id: 90, error: { message: "Unavailable" } })
  send({
    method: "thread/tokenUsage/updated",
    params: { threadId: "child", tokenUsage: { last: { totalTokens: 35 } } },
  })
  send({
    method: "thread/tokenUsage/updated",
    params: {
      threadId: "parent",
      tokenUsage: { last: { totalTokens: 2100 }, modelContextWindow: 12000 },
    },
  })
  send({
    method: "account/rateLimits/updated",
    params: {
      rateLimits: { primary: { usedPercent: 14, windowDurationMins: 300 } },
    },
  })
  assert.deepEqual(
    updates.filter((u) => u.tokens),
    [{ tokens: 2100, contextSize: 12000 }]
  )
  assert.deepEqual(updates.at(-1).limits, [
    { label: "5h", used: 14, resetsAt: undefined },
  ])
})
test("Claude usage includes cached context and reported quota", (t) => {
  const { send, updates } = start(t, "claude")
  send({
    type: "assistant",
    message: {
      content: [],
      usage: {
        input_tokens: 100,
        cache_read_input_tokens: 900,
        output_tokens: 10,
      },
    },
  })
  send({
    type: "rate_limit_event",
    rate_limit_info: { utilization: 0.4, rateLimitType: "seven_day" },
  })
  assert.equal(updates.find((u) => u.tokens).tokens, 1010)
  assert.deepEqual(updates.at(-1).limits, [
    { label: "Weekly", used: 40, resetsAt: undefined },
  ])
  send({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "rejected",
      rateLimitType: "five_hour",
      resetsAt: 1798152600,
    },
  })
  assert.deepEqual(updates.at(-1).limits, [
    { label: "5h", used: 100, resetsAt: 1798152600000 },
  ])
  // Well below a limit, only the list of windows carries percentages.
  send({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed",
      rateLimitType: "five_hour",
      resetsAt: 1798241400,
      unifiedWindows: {
        seven_day: { utilization: 0.29, resetsAt: 1798531200 },
        five_hour: { utilization: 0.05, resetsAt: 1798241400 },
      },
    },
  })
  assert.deepEqual(updates.at(-1).limits, [
    { label: "5h", used: 5, resetsAt: 1798241400000 },
    { label: "Weekly", used: 29, resetsAt: 1798531200000 },
  ])
  const count = updates.length
  send({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } })
  assert.equal(updates.length, count)
})

test("each permission mode maps to the matching CLI settings", (t) => {
  const claude = (mode) => {
    const { args } = start(t, "claude", { mode })
    t.mock.restoreAll()
    return args[args.indexOf("--permission-mode") + 1]
  }
  assert.deepEqual(["ask", "edit", "quiet", "auto", "full"].map(claude), [
    "manual",
    "acceptEdits",
    "acceptEdits",
    "auto",
    "bypassPermissions",
  ])
  const codex = (mode) => {
    const { requests } = start(t, "codex", { mode })
    t.mock.restoreAll()
    const { params } = requests.find((r) => r.id === 2)
    return [params.sandbox, params.approvalPolicy, params.approvalsReviewer]
  }
  assert.deepEqual(codex("edit"), ["workspace-write", "on-request", "user"])
  assert.deepEqual(codex("quiet"), ["workspace-write", "never", "user"])
  assert.deepEqual(codex("auto"), [
    "workspace-write",
    "on-request",
    "auto_review",
  ])
  assert.deepEqual(codex("full"), ["danger-full-access", "never", "user"])
})

test("Claude keeps accepting edits when automatic review is unavailable", (t) => {
  const { send, requests } = start(t, "claude", { mode: "auto" })
  const init = { type: "system", subtype: "init", model: "test" }
  // The CLI reports the requested mode first, then the one it settled on.
  send({ ...init, permissionMode: "auto" })
  const status = { type: "system", subtype: "status" }
  send({ ...status, permissionMode: "default" })
  send({ ...status, permissionMode: "acceptEdits" })
  const changes = requests.filter((r) => r.type === "control_request")
  assert.deepEqual(
    changes.map((r) => r.request),
    [{ subtype: "set_permission_mode", mode: "acceptEdits" }]
  )
})

test("allowing a command for the thread returns its rules once", (t) => {
  const { args, send, job, updates, requests } = start(t, "claude", {
    mode: "auto",
    allowed: ["Bash(ffprobe *)"],
  })
  assert.equal(args[args.indexOf("--allowedTools") + 1], "Bash(ffprobe *)")
  const ask = (permission_suggestions, tool_name = "Bash") => {
    send({
      type: "control_request",
      request_id: "1",
      request: {
        subtype: "can_use_tool",
        tool_name,
        input: {},
        permission_suggestions,
      },
    })
    return updates.at(-1)
  }
  const rule = {
    type: "addRules",
    behavior: "allow",
    rules: [{ toolName: "Bash", ruleContent: "python3 -" }],
  }
  const { rules, requestId } = ask([{ ...rule, destination: "localSettings" }])
  assert.deepEqual(rules, ["Bash(python3 -)"])
  assert.deepEqual(job.answer(requestId, "thread"), rules)
  // Never write to the user's own Claude settings.
  assert.deepEqual(requests.at(-1).response.response.updatedPermissions, [
    { ...rule, destination: "session" },
  ])
  // A mode change or an unexplained command can only be allowed once.
  for (const suggested of [[{ type: "setMode", mode: "auto" }], undefined]) {
    const next = ask(suggested)
    assert.equal(next.rules, undefined)
    const count = requests.length
    job.answer(next.requestId, "thread")
    assert.equal(requests.length, count)
    assert.equal(job.answer(next.requestId, true), undefined)
    const { behavior, updatedPermissions } = requests.at(-1).response.response
    assert.equal(behavior, "allow")
    assert.equal(updatedPermissions, undefined)
  }
})

test("Claude takes messages mid-turn and waits for ones it reads late", async (t) => {
  const { send, job, requests, updates } = start(t, "claude")
  const lifecycle = (state, id = requests.at(-1).uuid) =>
    send({ type: "command_lifecycle", command_uuid: id, state })
  const event = (event) => send({ type: "stream_event", event })
  const say = (text) =>
    send({ type: "assistant", message: { content: [{ type: "text", text }] } })
  const steer = async (text) => {
    const sent = job.steer(text)
    await new Promise(setImmediate)
    assert.equal(requests.at(-1).message.content, text)
    assert.equal(requests.at(-1).priority, "next")
    return sent
  }
  lifecycle("started")
  send({ type: "system", subtype: "init", model: "test" })
  say("Checking the clips.")
  // Finished text stays above the message.
  const first = steer("Use the second take")
  await new Promise(setImmediate)
  lifecycle("queued")
  assert.deepEqual(await first, { before: "Checking the clips." })
  lifecycle("started")
  event({ type: "message_start" })
  event({ type: "content_block_start", content_block: { type: "text" } })
  event({
    type: "content_block_delta",
    delta: { type: "text_delta", text: "Do" },
  })
  // A reply still being written stays whole, and its result is not the end.
  const second = steer("Add captions")
  await new Promise(setImmediate)
  lifecycle("queued")
  assert.deepEqual(await second, { before: "" })
  say("Done.")
  send({ type: "result", subtype: "success", result: "Done." })
  lifecycle("started")
  say("Captions added.")
  assert.equal(updates.at(-1).text, "Done.\n\nCaptions added.")
  send({
    type: "result",
    subtype: "success",
    result: "Captions added.",
    session_id: "parent",
  })
  assert.deepEqual(await job.result, {
    text: "Done.\n\nCaptions added.",
    session: "parent",
  })
})

test("Claude versions that can't confirm a message leave it with the user", async (t) => {
  const { send, job, requests } = start(t, "claude")
  send({ type: "system", subtype: "init", model: "test" })
  const count = requests.length
  assert.equal(await job.steer("Hello"), false)
  assert.equal(requests.length, count)
  // A message Claude refuses is not lost, and the finished reply is kept.
  const other = start((t.mock.restoreAll(), t), "claude")
  const [{ uuid }] = other.requests
  other.send({
    type: "command_lifecycle",
    command_uuid: uuid,
    state: "started",
  })
  other.send({ type: "system", subtype: "init", model: "test" })
  const steer = other.job.steer("Too late")
  await new Promise(setImmediate)
  other.send({ type: "result", subtype: "success", result: "Finished" })
  other.send({
    type: "command_lifecycle",
    command_uuid: other.requests.at(-1).uuid,
    state: "discarded",
  })
  assert.equal(await steer, false)
  assert.equal((await other.job.result).text, "Finished")
})

// Answers and notifications in the shapes `agy acp` 1.6.4 sends.
function antigravity(t, options = {}, offered = {}) {
  const job = start(t, "agy", { cwd: "/Videos/Main", ...options })
  const { requests, send } = job
  const methods = () => requests.map((r) => r.method).filter(Boolean)
  const find = (method) => requests.findLast((r) => r.method === method)
  const reply = (method, result) =>
    send({ jsonrpc: "2.0", id: find(method).id, result })
  const update = (update, sessionId = "parent") =>
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update },
    })
  const say = (text, messageId = "step-1") =>
    update({
      sessionUpdate: "agent_message_chunk",
      messageId,
      content: { type: "text", text },
    })
  const end = (prompt, stopReason = "end_turn") =>
    send({ jsonrpc: "2.0", id: prompt.id, result: { stopReason } })
  const option = (id, currentValue, values) => ({
    id,
    currentValue,
    options: values.map(([value, name]) => ({ value, name })),
  })
  const levels = option("thought_level", "high", [["low"], ["high"]])
  const model = (value) =>
    option("model", value, [
      ["gemini-4-neon", "Gemini Neon"],
      ["gemini-pro-orchestrator", "Orchestrator (Carbon)"],
    ])
  function open() {
    reply("initialize", { protocolVersion: 1 })
    reply(options.session ? "session/resume" : "session/new", {
      ...(!options.session && { sessionId: "parent" }),
      configOptions: [model("gemini-4-neon"), levels],
      modes: {
        availableModes: (
          offered.modes ?? ["default", "accept-edits", "auto", "plan"]
        ).map((id) => ({ id })),
      },
    })
    if (options.model)
      reply("session/set_config_option", {
        configOptions: [
          model(options.model),
          ...(options.model === "gemini-pro-orchestrator" ? [] : [levels]),
        ],
      })
    if (find("session/set_config_option")?.params.configId === "thought_level")
      reply("session/set_config_option", {})
    if (find("session/set_mode")) reply("session/set_mode", {})
  }
  let asked = 0
  function permission(toolCall) {
    send({
      jsonrpc: "2.0",
      id: "ask-" + ++asked,
      method: "session/request_permission",
      params: {
        sessionId: "parent",
        toolCall,
        options: [
          { optionId: "yes", name: "Allow", kind: "allow_once" },
          { optionId: "no", name: "Deny", kind: "reject_once" },
        ],
      },
    })
    return () =>
      requests.find((r) => r.id === "ask-" + asked && r.result)?.result.outcome
        .optionId
  }
  return { ...job, methods, find, reply, update, say, end, open, permission }
}
const run = (CommandLine) => ({
  toolCallId: "c",
  name: "run_command",
  kind: "execute",
  rawInput: { CommandLine },
})

test("Antigravity starts a scoped session with the chosen model, effort and guidance", async (t) => {
  const agent = antigravity(t, {
    model: "gemini-4-neon",
    effort: "low",
    guidance: "Edit videos",
  })
  assert.deepEqual(agent.args, ["acp"])
  agent.open()
  assert.deepEqual(agent.methods(), [
    "initialize",
    "session/new",
    "session/set_config_option",
    "session/set_config_option",
    "session/set_mode",
    "session/prompt",
  ])
  const { cwd, additionalDirectories, _meta } = agent.find("session/new").params
  assert.equal(cwd, "/Videos/Main")
  assert.deepEqual(additionalDirectories, roots)
  // It also learns how the player times clips.
  assert.match(
    _meta.antigravity.systemPrompt.append,
    /^Edit videos\n\n.*data-start.*animation-delay/
  )
  assert.equal(agent.find("session/set_mode").params.modeId, "accept-edits")
  assert.equal(
    agent.updates.findLast((u) => u.resolvedModel).resolvedModel,
    "Gemini Neon"
  )
  const prompt = agent.find("session/prompt")
  assert.equal(prompt.params.prompt[0].text, "Edit these clips")
  agent.update({ sessionUpdate: "usage_update", used: 13000, size: 1000000 })
  // Child sessions never write into the parent's reply.
  agent.update(
    {
      sessionUpdate: "agent_message_chunk",
      messageId: "x",
      content: { type: "text", text: "Private child reply" },
    },
    "child"
  )
  agent.say("Looking at the clips.")
  agent.say("\n\nCut ", "step-2")
  agent.say("[index.html](file:///Videos/Main/index.html)", "step-2")
  agent.end(prompt)
  assert.deepEqual(await agent.job.result, {
    text: "Cut [index.html](index.html)",
    session: "parent",
  })
  assert(agent.updates.some((u) => u.tokens === 13000 && u.contextSize === 1e6))
  assert(!JSON.stringify(agent.updates).includes("Private"))
})

test("Antigravity resumes its session and skips efforts a model lacks", (t) => {
  const agent = antigravity(t, {
    session: "parent",
    model: "gemini-pro-orchestrator",
    effort: "high",
  })
  agent.open()
  assert.equal(agent.find("session/resume").params.sessionId, "parent")
  assert.equal(
    agent.requests.filter((r) => r.method === "session/set_config_option")
      .length,
    1
  )
  assert.equal(agent.find("session/prompt").params.sessionId, "parent")
})

test("Antigravity permission modes map to its own", (t) => {
  const mode = (mode, offered) => {
    const agent = antigravity(t, { mode }, offered)
    t.mock.restoreAll()
    agent.open()
    return [
      agent.find("session/set_mode").params.modeId,
      agent.args.includes("--dangerously-skip-permissions"),
      agent.find("session/new").params.additionalDirectories.length,
    ]
  }
  assert.deepEqual(mode("ask"), ["default", false, 0])
  assert.deepEqual(mode("edit"), ["accept-edits", false, 2])
  assert.deepEqual(mode("quiet"), ["accept-edits", false, 2])
  assert.deepEqual(mode("auto"), ["auto", false, 2])
  assert.deepEqual(mode("full"), ["default", true, 2])
  // Some accounts don't offer Auto.
  assert.deepEqual(mode("auto", { modes: ["default", "accept-edits"] }), [
    "accept-edits",
    false,
    2,
  ])
})

test("Antigravity continues after a declined request, which ends its turn", async (t) => {
  const agent = antigravity(t)
  agent.open()
  const first = agent.find("session/prompt")
  const allowed = agent.permission(run("ffprobe clip.mp4"))
  const { approval, requestId, rules } = agent.updates.at(-1)
  assert.equal(approval, "ffprobe clip.mp4")
  assert.equal(rules, undefined)
  // It only offers approval for one request at a time.
  agent.job.answer(requestId, "thread")
  assert.equal(allowed(), undefined)
  agent.job.answer(requestId, true)
  assert.equal(allowed(), "yes")
  const declined = agent.permission(run("rm clip.mp4"))
  agent.job.answer(agent.updates.at(-1).requestId, false)
  assert.equal(declined(), "no")
  agent.end(first)
  const second = agent.find("session/prompt")
  assert.notEqual(second.id, first.id)
  assert.match(second.params.prompt[0].text, /user declined/)
  agent.say("I left the clip in place.")
  agent.end(second)
  assert.equal((await agent.job.result).text, "I left the clip in place.")
})

test("Antigravity gives up when automatic declines leave nothing to do", async (t) => {
  const agent = antigravity(t, { mode: "quiet" })
  agent.open()
  for (let i = 0; i < 4; i++) {
    const answer = agent.permission(run("curl example.com"))
    assert.equal(answer(), "no")
    agent.end(agent.find("session/prompt"))
  }
  assert.equal(
    agent.requests.filter((r) => r.method === "session/prompt").length,
    4
  )
  assert.match((await agent.job.result).error, /declined/)
  assert(!agent.updates.some((u) => u.approval))
})

test("Antigravity reads attached folders without asking, but not through links", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "chop-agy-test-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const name of ["linked", "private"]) {
    mkdirSync(join(dir, name))
    writeFileSync(join(dir, name, "notes.txt"), name)
  }
  symlinkSync(join(dir, "private"), join(dir, "linked/escape"))
  const agent = antigravity(t, { mode: "ask", readable: [join(dir, "linked")] })
  agent.open()
  const read = (path, kind = "read") => {
    const answer = agent.permission({
      name: kind === "read" ? "read_file" : "write_file",
      kind,
      locations: [{ path: join(dir, path) }],
    })()
    if (!answer) agent.job.answer(agent.updates.at(-1).requestId, true)
    return answer
  }
  assert.equal(read("linked/notes.txt"), "yes")
  assert.equal(read("linked/notes.txt", "edit"), undefined)
  assert.equal(read("linked/escape/notes.txt"), undefined)
  assert.equal(read("linked/../private/notes.txt"), undefined)
  assert.equal(read("linked/missing.txt"), undefined)
})

test("Antigravity takes messages mid-turn under a new prompt", async (t) => {
  const agent = antigravity(t)
  const early = agent.job.steer("Use the second take")
  agent.open()
  await new Promise(setImmediate)
  const [first, second] = agent.requests.filter(
    (r) => r.method === "session/prompt"
  )
  assert.equal(second.params.prompt[0].text, "Use the second take")
  agent.say("Checking the clips.")
  agent.end(first)
  assert.deepEqual(await early, { before: "Checking the clips." })
  assert.equal(agent.updates.at(-1).text, "")
  // One the CLI refuses stays with the user, and the turn goes on.
  const refused = agent.job.steer("/compact")
  await new Promise(setImmediate)
  const third = agent.find("session/prompt")
  assert.equal(third.params.prompt[0].text, "User message:\n/compact")
  agent.send({ id: third.id, error: { code: -32602, message: "Refused" } })
  assert.equal(await refused, false)
  agent.say("Used the second take.", "step-4")
  agent.end(second)
  assert.deepEqual(await agent.job.result, {
    text: "Used the second take.",
    session: "parent",
  })
  assert.equal(await agent.job.steer("Too late"), false)
})

test("Antigravity activity hides tool input and follows its subagents to the end", async (t) => {
  const agent = antigravity(t)
  agent.open()
  const tool = (id, status, name, kind, rawInput) =>
    agent.update({
      sessionUpdate:
        status === "in_progress" ? "tool_call" : "tool_call_update",
      toolCallId: id,
      name,
      kind,
      status,
      rawInput,
    })
  const secret = "ffmpeg -i clip.mp4 token=do-not-log"
  tool("1", "in_progress", "run_command", "execute", { CommandLine: secret })
  tool("1", "failed", "run_command", "execute", { CommandLine: secret })
  tool("2", "in_progress", "write_file", "edit", {
    Path: "/Videos/Main/index.html",
  })
  tool("2", "completed", "write_file", "edit", {
    Path: "/Videos/Main/index.html",
  })
  const steps = agent.updates.findLast((u) => u.steps).steps
  assert.deepEqual(
    steps.map((s) => [s.label, !!s.failed, !!s.ended]),
    [
      ["Running FFmpeg", true, true],
      ["Updating the composition", false, true],
    ]
  )
  for (const status of ["in_progress", "completed"])
    tool("3", status, "invoke_subagent", "other", {
      Role: "Opening clip",
      Prompt: "private instructions",
    })
  // A finished launch isn't a finished agent.
  assert.deepEqual(agent.workers(), [
    { id: "1", label: "Opening clip", status: "running", activity: undefined },
  ])
  agent.say("Done.")
  agent.end(agent.find("session/prompt"))
  await agent.job.result
  assert.equal(agent.workers()[0].status, "completed")
  assert(!/do-not-log|private/.test(JSON.stringify(agent.updates)))
})

test("Antigravity cancels its turn and explains sign-in and model errors", async (t) => {
  const stopped = antigravity(t)
  t.mock.restoreAll()
  stopped.open()
  stopped.job.stop()
  assert.equal(stopped.find("session/cancel").params.sessionId, "parent")
  assert.equal((await stopped.job.result).error, "Stopped")

  const fail = async (options, method, code) => {
    const agent = antigravity(t, options)
    t.mock.restoreAll()
    agent.reply("initialize", {})
    if (method !== "session/new")
      agent.reply("session/new", { sessionId: "parent", configOptions: [] })
    agent.send({
      id: agent.find(method).id,
      error: { code, message: "Authentication required" },
    })
    return (await agent.job.result).error
  }
  assert.match(await fail({}, "session/new", -32000), /^Sign in to Antigravity/)
  assert.match(
    await fail({ model: "old-model" }, "session/set_config_option", -32602),
    /doesn’t offer the model “old-model”/
  )
})

test("Antigravity plan usage comes from the chosen model's group", () => {
  const bucket = (window, remaining_fraction, reset_time) => ({
    window,
    remaining_fraction,
    reset_time,
  })
  const report = {
    command: {
      data: {
        groups: [
          {
            description: "Models within this group: Gemini Neon, Gemini Helium",
            buckets: [
              bucket("weekly", 0.9, "2026-12-31T21:31:55Z"),
              bucket("5h", 0.75),
              bucket("5h"),
            ],
          },
          {
            description: "Models within this group: Claude Opus 5.5",
            buckets: [bucket("weekly", 0.5)],
          },
        ],
      },
    },
  }
  const windows = usageWindows(report, "Gemini Neon")
  assert.deepEqual(
    windows.map((w) => [Math.round(w.usedPercent), w.windowDurationMins]),
    [
      [25, 300],
      [10, 10080],
    ]
  )
  assert.equal(windows[1].resetsAt, Date.parse("2026-12-31T21:31:55Z") / 1000)
  assert.equal(usageWindows(report, "Claude Opus 5.5")[0].usedPercent, 50)
  assert.deepEqual(usageWindows(report, "Unknown"), [])
  assert.deepEqual(usageWindows({}, "Gemini Neon"), [])
})

test("Antigravity one-off requests use temporary state and drop approval rules", async (t) => {
  const agent = antigravity(t, {
    mode: "ask",
    interactive: false,
    guidance: "Name this thread",
  })
  const state = agent.args[agent.args.indexOf("--gemini-dir") + 1]
  assert(existsSync(state))
  agent.open()
  assert.equal(
    agent.find("session/new").params._meta.antigravity.systemPrompt.append,
    "Name this thread"
  )
  agent.say("Surf clips cut to the beat")
  agent.end(agent.find("session/prompt"))
  assert.equal((await agent.job.result).text, "Surf clips cut to the beat")
  agent.child.emit("close")
  for (let i = 0; existsSync(state) && i < 100; i++)
    await new Promise((resolve) => setTimeout(resolve, 10))
  assert(!existsSync(state))

  const home = mkdtempSync(join(tmpdir(), "chop-agy-home-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, ".gemini/antigravity-cli"), { recursive: true })
  writeFileSync(
    join(home, ".gemini/antigravity-cli/settings.json"),
    JSON.stringify({
      model: "Gemini Neon (High)",
      toolPermission: "always-proceed",
      permissions: { allow: ["command(*)"] },
    })
  )
  const copy = temporaryState(home)
  t.after(() => rmSync(copy, { recursive: true, force: true }))
  assert.deepEqual(
    JSON.parse(readFileSync(join(copy, "antigravity-cli/settings.json"))),
    { model: "Gemini Neon (High)" }
  )
})
