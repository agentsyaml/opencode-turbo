import type { Plugin as V2Plugin } from "@opencode/plugin/tui"
import { createElement, spread, useRenderer } from "@opentui/solid"
import { createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { isAbortError } from "./matcher"
import { hasPendingUserRequest, panelRow, runningToolOf, updateToolTokenCache, type ToolTokenCache, type PartLike, type PanelState } from "./tui"
import { estimateTokens } from "./util"
import { turboRpc } from "./v2-rpc"

type Message = ReturnType<V2Plugin.Context["data"]["session"]["message"]["list"]>[number]
type Assistant = Extract<Message, { type: "assistant" }>
type Idle = Extract<Message, { type: "idle" }>
type Content = Assistant["content"][number]
type LocationIdentity = { directory: string; workspaceID?: string }

export function v2PartsOf(message: Pick<Assistant, "content"> | undefined): Content[] {
  return message?.content ?? []
}

/** One user turn may span several assistant steps. */
export type V2Turn = {
  /** Include the wait before the first model step. */
  start?: number
  userID?: string
  live?: Assistant
  last?: Assistant
  outcome?: Idle["outcome"]
  idleAt?: number
}

export function v2Turn(messages: readonly Message[]): V2Turn {
  const ordered = [...messages].sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0))
  // V2 records steers as ordinary messages. Only idle separates executions.
  let first: Message | undefined
  let last: Assistant | undefined
  let idle: Idle | undefined
  for (const message of ordered) {
    if (message.type === "idle") {
      idle = message
      continue
    }
    if (message.type !== "user" && message.type !== "assistant" && message.type !== "synthetic") continue
    if (idle) {
      first = last = idle = undefined
    }
    first ??= message
    if (message.type === "assistant") last = message
  }
  return {
    start: first?.time.created,
    userID: first?.type === "assistant" ? undefined : first?.id,
    live: !idle && last?.time.completed === undefined ? last : undefined,
    last,
    outcome: idle?.outcome,
    idleAt: idle?.time?.created,
  }
}

export function v2Done(turn: V2Turn): { ms: number; at: string } | undefined {
  const ended = turn.idleAt ?? turn.last?.time.completed
  if (turn.live || !turn.last || turn.last.error || turn.start === undefined || ended === undefined ||
      ended < turn.start || !completedV2Outcome(turn.outcome)) return undefined
  return { ms: ended - turn.start, at: new Date(ended).toLocaleTimeString() }
}

export function isV2Abort(error: unknown): boolean {
  if (isAbortError(error)) return true
  return typeof error === "object" && error !== null && (error as { type?: unknown }).type === "aborted"
}

export function normalizeV2Parts(parts: Content[]): PartLike[] {
  return parts.map((part) => part.type === "tool" ? {
    ...part,
    tool: part.name,
    callID: part.id,
    state: part.state?.status === "streaming"
      ? { ...part.state, status: "pending", input: {} }
      : part.state,
  } as PartLike : part as PartLike)
}

export function v2Pending(permission: readonly unknown[] | undefined, forms: readonly unknown[] | undefined): boolean {
  return hasPendingUserRequest(permission, forms)
}
export function failedV2Outcome(outcome: Idle["outcome"] | undefined): boolean {
  return outcome === "failed"
}
export function completedV2Outcome(outcome: Idle["outcome"] | undefined): boolean {
  return outcome !== "failed" && outcome !== "interrupted"
}

export type TurboToast = { sessionID: string; title: string; message: string; variant: "info" | "success" | "warning" | "error"; duration: number; location: LocationIdentity }
type TuiLocation = NonNullable<V2Plugin.Context["location"]>
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
export function matchesToastLocation(envelope: unknown, payload: LocationIdentity, expected: TuiLocation): boolean {
  if (!isRecord(envelope) || typeof envelope.directory !== "string") return false
  return envelope.directory === payload.directory && payload.directory === expected.directory && payload.workspaceID === expected.workspaceID
}
export function parseTurboToast(value: unknown): TurboToast | undefined {
  if (!isRecord(value)) return undefined
  const toast = value
  if (typeof toast.sessionID !== "string" || !toast.sessionID || typeof toast.title !== "string" || typeof toast.message !== "string") return undefined
  if (!isRecord(toast.location) || typeof toast.location.directory !== "string" || !toast.location.directory) return undefined
  const directory = toast.location.directory
  const workspaceID = toast.location.workspaceID
  if (workspaceID !== undefined && typeof workspaceID !== "string") return undefined
  const variant = toast.variant
  if (variant !== "info" && variant !== "success" && variant !== "warning" && variant !== "error") return undefined
  if (typeof toast.duration !== "number" || !Number.isFinite(toast.duration) || toast.duration < 0) return undefined
  const location = workspaceID === undefined ? { directory } : { directory, workspaceID }
  return { sessionID: toast.sessionID, title: toast.title, message: toast.message, variant, duration: toast.duration, location }
}

export function phaseMeter() {
  let previous: string | undefined
  let start = 0
  let firstFrame = true
  function measure(key: string, now: number, total = 0) {
    if (key !== previous) {
      previous = key
      start = now
      firstFrame = true
    }
    if (firstFrame) return { elapsed: 0, tokens: 0 }
    return { elapsed: Math.floor((now - start) / 100) * 100, tokens: total }
  }
  return { measure, painted() { firstFrame = false } }
}

export function reactiveTextNode(read: () => string, fg?: V2Plugin.Context["theme"]["text"]["muted"]) {
  const node = createElement("text")
  spread(node, () => ({ ...(fg === undefined ? {} : { fg }), children: read }))
  return node
}

export function activePhase(turn: V2Turn) {
  const part = turn.live?.content.at(-1)
  if (part?.type === "tool" && part.state.status === "streaming") return { kind: "arguments", text: part.state.input, id: part.id }
  if (part?.type === "reasoning" && part.time?.completed === undefined)
    return { kind: "thinking", text: part.text }
  if (part?.type === "text") return { kind: "writing", text: part.text }
  return { kind: "waiting", text: "" }
}

function StatusLine(props: { context: V2Plugin.Context; sessionID: () => string }) {
  const [tick, setTick] = createSignal(0, { equals: false })
  const { measure, painted } = phaseMeter()
  // Data, sync and timer updates can all run before the terminal paints.
  const renderer = useRenderer()
  const afterPaint = () => {
    painted()
    setTick(Date.now())
  }
  onCleanup(() => renderer.off("frame", afterPaint))
  let cache: ToolTokenCache & { key?: string } = {}
  let disposed = false
  const compute = (): PanelState => {
    const { context } = props
    const sessionID = props.sessionID()
    tick()
    const now = performance.now()
    const turn = v2Turn(context.data.session.message.list(sessionID))
    const permission = context.data.session.permission.list(sessionID)
    const location = context.data.session.get(sessionID)?.location ?? context.location
    const forms = context.data.session.form.list(sessionID, location)
    const pending = v2Pending(permission, forms)
    const status = context.data.session.status(sessionID)
    const generating = turn.outcome === undefined && (status === "running" || !!turn.live)
    const found = !pending && generating ? runningToolOf(normalizeV2Parts(v2PartsOf(turn.last))) : undefined
    const phase = activePhase(turn)
    const kind = pending ? "request" : !generating ? "idle" : found ? "tool" : phase.kind
    const key = JSON.stringify([sessionID, turn.userID, turn.last?.id, kind, found?.callID ?? (kind === "arguments" ? phase.id : undefined)])
    if (cache.key !== key) {
      cache = { key }
      renderer.off("frame", afterPaint)
      renderer.once("frame", afterPaint)
      // Two distinct phases can have the same zero-state label.
      renderer.requestRender()
    }
    if (found) updateToolTokenCache(cache, found.tool, found.input)
    const working = kind === "writing" || kind === "arguments"
    const waiting = kind === "waiting" || kind === "request"
    const total = working || kind === "thinking" ? estimateTokens(phase.text) : cache.tokens
    const { elapsed, tokens } = measure(key, now, total)
    const ended = v2Done(turn)
    const done = !pending && status === "idle" ? ended : undefined
    const terminalFailure = failedV2Outcome(turn.outcome) ||
      (turn.outcome === undefined && !!turn.last?.error && !isV2Abort(turn.last.error))
    return {
      tool: found && { name: found.name, elapsed, timeout: found.timeout,
        tokens: cache.tokens === undefined ? undefined : tokens, tokenLabel: cache.tokenLabel },
      thinking: kind === "thinking" ? tokens : 0,
      thinkingElapsed: kind === "thinking" ? elapsed : undefined,
      waiting, waitElapsed: elapsed, working, workElapsed: elapsed,
      workingSpin: Math.floor(elapsed / 100) % 10, textTokens: working ? tokens : 0,
      done, failed: !pending && status === "idle" && terminalFailure,
    }
  }
  const line = createMemo(() => {
    try { return panelRow(compute()) } catch { return "🤖 idle" }
  })
  const refresh = async () => {
    const sessionID = props.sessionID()
    await Promise.allSettled([
      props.context.data.session.message.sync(sessionID),
      props.context.data.session.permission.sync(sessionID),
      props.context.data.session.form.sync(sessionID, props.context.data.session.get(sessionID)?.location ?? props.context.location),
    ])
    if (!disposed && props.sessionID() === sessionID) setTick(Date.now())
  }
  createEffect(() => {
    props.sessionID()
    void refresh()
  })
  const timer = setInterval(() => setTick(Date.now()), 100)
  timer.unref?.()
  const stopEvents = props.context.data.listen(() => setTick(Date.now()))
  onCleanup(() => { disposed = true; clearInterval(timer); stopEvents() })
  return reactiveTextNode(line, props.context.theme.text.muted)
}

export const v2TuiSetup: V2Plugin.Definition["setup"] = (context) => {
  const location = context.location ?? context.data.location.default()
  const stopToast = context.client.rpc(turboRpc).events.on("toast", ({ data, location: eventLocation }) => {
    const toast = parseTurboToast(data)
    if (toast && matchesToastLocation(eventLocation, toast.location, location)) context.ui.toast.show(toast)
  })
  const stopSlot = context.ui.slot({
    append: "sidebar.content",
    render: (slot) => <StatusLine context={context} sessionID={() => slot.sessionID} />,
  })
  return () => { stopToast(); stopSlot() }
}
