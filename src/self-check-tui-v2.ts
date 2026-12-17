import { panelRow, runningToolOf } from "./tui"
import { spawnSync } from "node:child_process"
import { activePhase } from "./tui-v2"
import { formatDuration } from "./util"
import { completedV2Outcome, failedV2Outcome, isV2Abort, matchesToastLocation, normalizeV2Parts, parseTurboToast, phaseMeter, v2Done, v2PartsOf, v2Pending, v2Turn, v2TuiSetup } from "./tui-v2"

const assert = (condition: unknown, message: string) => {
  if (!condition) throw new Error(`FAIL: ${message}`)
}

// Done spans the whole turn; live counters only describe the current phase.
const step = (id: string, created: number, content: unknown[], extra: object = {}) => ({
  id, type: "assistant", agent: "a", model: { id: "m", providerID: "p" }, content, time: { created }, ...extra,
})
const reasoningPart = (text: string, created: number, completed?: number) => ({ type: "reasoning", text, time: { created, ...(completed === undefined ? {} : { completed }) } })
const turnMessages = [
  { id: "u", type: "user", text: "go", time: { created: 1_000 } },
  step("s1", 1_100, [reasoningPart("a".repeat(400), 1_200, 1_900), { type: "tool", id: "c1", name: "shell", time: { created: 1_950, ran: 2_000 }, state: { status: "completed", input: { command: "ls" } } }], { finish: "tool-calls", time: { created: 1_100, completed: 2_100 } }),
  step("s2", 500_000, [{ type: "text", text: "b".repeat(800) }], { finish: "stop", time: { created: 500_000, completed: 503_000 } }),
  { id: "i", type: "idle", outcome: "succeeded", time: { created: 503_100 } },
] as never[]
const turn = v2Turn(turnMessages)
assert(turn.start === 1_000 && turn.last?.id === "s2" && turn.outcome === "succeeded" && turn.live === undefined, "turn starts with the user request")
assert(v2Done(turn)?.ms === 502_100, "Done measures from user request to idle")
assert(v2Done({ ...turn, outcome: "interrupted" }) === undefined, "an aborted turn reports no Done")
assert(turn.live === undefined, "finished turn has no live step")
const afterPreviousTurn = v2Turn([...turnMessages, { id: "u2", type: "user", text: "next", time: { created: 600_000 } }] as never[])
assert(!afterPreviousTurn.last && afterPreviousTurn.outcome === undefined, "a new user message starts a fresh turn")
const liveTurn = v2Turn([{ id: "u", type: "user", text: "go", time: { created: 1 } }, step("s1", 2, [], { time: { created: 2, completed: 9 } }), step("s2", 10, [reasoningPart("live", 11)])] as never[])
assert(liveTurn.live?.id === "s2" && liveTurn.live?.content.length === 1, "live step is the one still streaming")
assert(activePhase(liveTurn).kind === "thinking", "thinking uses current reasoning part")
const steers = [
  { id: "u2", type: "user", text: "more", time: { created: 3 } },
  { id: "u3", type: "synthetic", text: "notification", time: { created: 4 } },
]
const start = { id: "u1", type: "user", text: "go", time: { created: 1 } }
const attempt = step("retry", 2, [], { error: { type: "provider.internal" }, time: { created: 2, completed: 5 } })
const retry = v2Turn([start, attempt, ...steers] as never[])
assert(retry.last?.id === "retry" && retry.userID === "u1" && !retry.live, "steers preserve the retry wait")
const finished = v2Turn([start, attempt, ...steers, step("next", 6, [], { time: { created: 6, completed: 8 } }),
  { type: "idle", outcome: "succeeded", time: { created: 9 } }] as never[])
assert(finished.last?.id === "next" && v2Done(finished)?.ms === 8, "retry and steers keep the original turn start")
const truncated = v2Turn([step("a", 2, [reasoningPart("live", 2)]), ...steers] as never[])
assert(truncated.start === 2 && activePhase(truncated).kind === "thinking", "steers cannot hide a live step in partial history")
const writing = v2Turn([step("old", 1, [reasoningPart("older", 2)]),
  step("live", 10, [reasoningPart("new", 11), { type: "text", text: "answer" }])] as never[])
assert(activePhase(writing).kind === "writing", "old reasoning cannot hide streamed text")
assert(activePhase(v2Turn([...turnMessages, step("next", 504_000, [])] as never[])).kind === "waiting", "new step waits despite earlier output")
assert(formatDuration(119_999) === "2m 0s", "minute rollover")
assert(isV2Abort({ type: "aborted", message: "Step interrupted" }), "V2 aborted error is a user abort, not a failure")
assert(!isV2Abort({ type: "provider.internal", message: "Service unavailable" }), "provider error is not a user abort")

const tool = normalizeV2Parts([{
  type: "tool",
  id: "call-1",
  name: "edit",
  state: { status: "running", input: { content: "change" }, metadata: {} },
  time: { created: 100, ran: 200 },
}])[0]
const active = runningToolOf([tool] as never)
assert(active?.name === "edit" && active.callID === "call-1", "v2 running tool mapping")
const streaming = normalizeV2Parts([{ type: "tool", id: "call-1", name: "edit", time: { created: 100 }, state: { status: "streaming", input: "{" } }])
assert(!runningToolOf(streaming), "argument streaming is not execution")
assert(active?.tool === "edit" && panelRow({ tool: { name: active.name, elapsed: 1000 }, thinking: 0, waiting: false, working: false, textTokens: 0 }).includes("edit"), "v2 tool label")

const parts = v2PartsOf({ content: [{ type: "reasoning", text: "thought" }] })
assert(parts.length === 1 && parts[0].type === "reasoning", "assistant content mapping")
assert(v2PartsOf(undefined).length === 0, "missing assistant content")
assert(v2Pending([{ id: "permission" }], undefined), "permission requests block working")
assert(v2Pending(undefined, [{ id: "form" }]), "forms block working")
assert(!v2Pending(undefined, undefined), "pending inbox is not treated as human request")
const toast = { sessionID: "session-1", title: "Retrying", message: "attempt 1", variant: "warning", duration: 4000, location: { directory: "/repo", workspaceID: "worktree-a" } }
assert(parseTurboToast(toast)?.sessionID === "session-1", "valid RPC toast payload")
assert(!parseTurboToast({ ...toast, sessionID: "" }), "reject missing session id")
assert(!parseTurboToast({ ...toast, variant: "purple" }), "reject invalid toast variant")
assert(!parseTurboToast({ ...toast, duration: Infinity }), "reject invalid toast duration")
assert(!parseTurboToast({ ...toast, location: undefined }), "reject missing payload location")
assert(!parseTurboToast(null), "reject non-object toast")
assert(matchesToastLocation({ directory: "/repo" }, toast.location, { directory: "/repo", workspaceID: "worktree-a" }), "public envelope and full payload location match")
assert(!matchesToastLocation({ directory: "/repo" }, { directory: "/repo", workspaceID: "worktree-b" }, { directory: "/repo", workspaceID: "worktree-a" }), "different worktree rejects toast")
assert(!matchesToastLocation({ directory: "/other" }, toast.location, { directory: "/repo", workspaceID: "worktree-a" }), "envelope directory must match payload directory")
assert(matchesToastLocation({ directory: "/repo" }, { directory: "/repo" }, { directory: "/repo" }), "default location accepts matching directory")
assert(failedV2Outcome("failed") && !failedV2Outcome("succeeded") && !failedV2Outcome("interrupted"), "terminal idle outcomes are distinguished")
assert(completedV2Outcome("succeeded") && completedV2Outcome(undefined), "successful and legacy terminal states may show done")
assert(!completedV2Outcome("failed") && !completedV2Outcome("interrupted"), "failed or stopped turn never shows done")

const { measure: meter, painted } = phaseMeter()
let now = 5000
for (const phase of ["waiting", "thinking", "writing", "arguments", "tool-a", "tool-b", "tool-a", "request", "thinking"]) {
  const first = meter(phase, now, 500)
  assert(first.elapsed === 0 && first.tokens === 0, `${phase} starts at zero`)
  const duplicate = meter(phase, now + 100, 500)
  assert(duplicate.elapsed === 0 && duplicate.tokens === 0, `${phase} stays at zero until painted`)
  painted()
  assert(meter(phase, now + 100, 500).tokens === 500, `${phase} counts a single batch without another delta`)
  const next = meter(phase, now += 300, 524)
  assert(next.elapsed === 300 && next.tokens === 524, `${phase} includes its first batch exactly once`)
}

let claim: { append?: string; render?: (input: { sessionID: string }) => unknown } | undefined
let removed = false
let subscriptions = 0
let unsubscribed = 0
let receivedToast: ((event: { data: unknown; location: unknown }) => void) | undefined
const shown: unknown[] = []
const fakeContext = {
  location: { directory: "/repo", workspaceID: "worktree-a" },
  client: { rpc: () => ({ events: { on: (_name: string, listener: (event: { data: unknown; location: unknown }) => void) => { subscriptions++; receivedToast = listener; return () => { unsubscribed++ } } } }) },
  ui: {
    toast: { show: (value: unknown) => shown.push(value) },
    slot(value: { append?: string; render?: (input: { sessionID: string }) => unknown }) { claim = value; return () => { removed = true } },
  },
}
const cleanup = v2TuiSetup(fakeContext as never)
assert(claim?.append === "sidebar.content", "v2 sidebar slot registration")
assert(subscriptions === 1, "one global RPC toast subscription")
receivedToast?.({ data: toast, location: { directory: "/repo" } })
receivedToast?.({ data: { ...toast, location: { directory: "/repo", workspaceID: "worktree-b" } }, location: { directory: "/repo" } })
receivedToast?.({ data: { ...toast, variant: "purple" }, location: { directory: "/repo" } })
receivedToast?.({ data: toast, location: { directory: "/elsewhere" } })
receivedToast?.({ data: toast, location: undefined })
assert(shown.length === 1, "invalid RPC event is ignored")
if (typeof cleanup === "function") cleanup()
assert(removed && unsubscribed === 1, "v2 slot and RPC listener cleanup")

const rendererProbe = `
  import { testRender } from "@opentui/solid"
  import { createSignal } from "solid-js"
  import { reactiveTextNode } from ${JSON.stringify(new URL("./tui-v2.tsx", import.meta.url).href)}
  const [line, setLine] = createSignal("initial status")
  const renderer = await testRender(() => reactiveTextNode(line))
  try {
    await renderer.flush()
    if (!renderer.captureCharFrame().includes("initial status")) throw new Error("initial status was not rendered")
    setLine("updated status")
    await renderer.flush()
    if (!renderer.captureCharFrame().includes("updated status")) throw new Error("reactive status did not update")
  } finally { renderer.renderer.destroy() }

  const { v2TuiSetup } = await import(${JSON.stringify(new URL("./tui-v2.tsx", import.meta.url).href)})
  let render, refresh, content = [], extra = [], status = "running", requests = []
  const empty = { list: () => [], sync: async () => {} }
  const session = { status: () => status, get: () => ({}), permission: { ...empty, list: () => requests }, form: empty,
    message: { ...empty, list: () => [${JSON.stringify(start)}, { type: "assistant", id: "a", content, time: { created: 2 } }, ...extra] } }
  function steer() {
    extra.push({ type: "user", id: "steer-" + extra.length, text: "more", time: { created: 3 + extra.length } })
  }
  const stop = await v2TuiSetup({ location: {}, client: { rpc: () => ({ events: { on: () => () => {} } }) },
    ui: { slot(s) { render = s.render; return () => {} } }, theme: { text: {} },
    data: { session, listen(f) { refresh = f; return () => {} } } })
  const panel = await testRender(() => render({ sessionID: "s" }))
  async function frame(parts, expected) {
    content = parts
    refresh()
    // Two notifications can arrive before OpenTUI paints a single frame.
    refresh()
    // flush waits for visual idle and can include the next 100ms timer tick.
    await panel.renderOnce()
    const actual = panel.captureCharFrame().trim()
    if (!actual.includes(expected)) throw new Error(actual + " expected " + expected)
  }
  try {
    await panel.flush()
    const thought = { type: "reasoning", text: "abcd", time: { created: 1 } }
    await frame([thought], "Thinking · 0ms · 0 tokens")
    await panel.renderOnce()
    if (!panel.captureCharFrame().includes("1 token")) throw new Error("first batch missing on second frame")
    steer()
    await frame([{ ...thought, text: "abcdefghijkl" }], "3 tokens")
    steer()
    await frame([thought, { type: "text", text: "older output" }], "Working · 0ms · 0 tokens")
    steer()
    await frame([thought, { type: "text", text: "older output" }], "3 tokens")
    const call = { type: "tool", name: "edit", id: "one", time: { created: 1, ran: 2 },
      state: { status: "running", input: { content: "previous input" } } }
    await frame([{ ...call, state: { status: "streaming", input: "abcd" } }], "Working · 0ms · 0 tokens")
    steer()
    await frame([{ ...call, state: { status: "streaming", input: "a" } }], "1 token")
    await frame([call], "edit · 0ms · 0 tokens")
    await new Promise(resolve => setTimeout(resolve, 150))
    await panel.flush()
    if (!panel.captureCharFrame().includes("7 tokens")) throw new Error("single-batch input missing on timer refresh")
    steer()
    await frame([call], "7 tokens")
    await frame([{ ...call, id: "two" }], "edit · 0ms · 0 tokens")
    await frame([call], "edit · 0ms · 0 tokens")
    content = [{ ...call, id: "three" }]
    refresh()
    await panel.flush()
    if (!panel.captureCharFrame().includes("7 tokens")) throw new Error("same-label tool transition stalled")
    await frame([thought], "Thinking · 0ms · 0 tokens")
    await frame([], "Waiting · 0ms")
    requests = [{}]
    await frame([thought], "Waiting")
    steer()
    await frame([thought], "Waiting")
    requests = []
    await frame([thought], "Thinking · 0ms · 0 tokens")
    status = "idle"
    const end = { type: "idle", outcome: "interrupted", time: { created: 1001 } }
    extra.push(end)
    await frame([thought], "idle")
    end.outcome = "failed"
    await frame([thought], "Failed")
    end.outcome = "succeeded"
    await frame([thought], "Done · 1.0s")
    extra.push({ type: "user", id: "next", time: { created: 1002 } })
    status = "running"
    await frame([thought], "Waiting · 0ms")
  } finally { panel.renderer.destroy(); stop() }
`
const rendered = spawnSync(process.execPath, ["--conditions=browser", "-e", rendererProbe], { encoding: "utf8" })
assert(rendered.status === 0, `OpenTUI reactive renderer check: ${rendered.stderr || rendered.stdout}`)

console.log("ok: V2 TUI adapter checks")
