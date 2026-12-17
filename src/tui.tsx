// TUI status line for opencode-turbo.
//
// Renders ONE persistent status line into the sidebar via the `sidebar.content`
// slot, showing the current activity in priority order: running tool with
// elapsed time, thinking token count, writing token count (working included),
// waiting, and the last completed turn. One line only — the state never jumps
// between rows.
//
import type { Plugin as V2Plugin } from "@opencode/plugin/tui"
import { estimateTokens, formatDuration } from "./util"

export type PartLike = {
  id?: string
  callID?: string
  type?: string
  text?: string
  tool?: string
  name?: string
  state?: { status?: string; title?: string; input?: unknown; time?: { start?: number; end?: number } }
  time?: { start?: number; end?: number; created?: number; ran?: number; completed?: number }
}

export type MessageLike = {
  id?: string
  type?: string
  error?: unknown
  finish?: string
  time?: { created?: number; completed?: number }
}

/** Last assistant message. */
export function lastAssistantOf(messages: MessageLike[] | undefined): MessageLike | undefined {
  const list = messages ?? []
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i]
    if (m.type === "assistant") return m
  }
  return undefined
}

/** Whether the session has a permission or question request awaiting input. */
export function hasPendingUserRequest(permission: ReadonlyArray<unknown> | undefined, question: ReadonlyArray<unknown> | undefined): boolean {
  return (permission?.length ?? 0) > 0 || (question?.length ?? 0) > 0
}

/** Estimated token count of a message's reasoning parts. Pure, exported for self-check. */
export function thinkingTokensOf(parts: PartLike[] | undefined): number {
  const list = parts ?? []
  return list
    .filter((p) => p.type === "reasoning" && typeof p.text === "string")
    .reduce((sum, p) => sum + estimateTokens(p.text as string), 0)
}

/** Estimated token count of a message's text parts. Pure, exported for self-check. */
export function textTokensOf(parts: PartLike[] | undefined): number {
  const list = parts ?? []
  return list
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .reduce((sum, p) => sum + estimateTokens(p.text as string), 0)
}

// Tools whose input is file content worth counting: edit/write/patch. Command
// tools (bash, ...) get no token suffix — a command's token count is noise.
// The content is what the model is writing into files.
const CONTENT_TOOLS = new Set(["edit", "write", "patch"])

/** Estimated tokens of a raw tool input. Pure, exported for self-check. */
export function toolInputTokensOf(input: unknown): number | undefined {
  if (input === undefined || input === null) return undefined
  if (typeof input === "string") return input.length > 0 ? estimateTokens(input) : undefined
  // Pending tools carry an empty object until the args arrive — no tokens yet.
  let json: string | undefined
  try {
    json = JSON.stringify(input)
  } catch {
    return undefined
  }
  if (json === undefined || json === "{}") return undefined
  return estimateTokens(json)
}

/** Content tools only — command tools get no token count. Pure, exported for self-check. */
export function contentToolTokens(tool: string | undefined, input: unknown): number | undefined {
  if (!tool || !CONTENT_TOOLS.has(tool)) return undefined
  return toolInputTokensOf(input)
}

/** Estimated prompt tokens for an active oh-my-opencode-slim task/subagent dispatch. */
function delegationPrompt(tool: string | undefined, input: unknown): string | undefined {
  if (tool !== "task" && tool !== "subagent") return undefined
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined
  const args = input as { prompt?: unknown; task_id?: unknown }
  return typeof args.prompt === "string" && args.prompt.trim() !== "" ? args.prompt : undefined
}

export function delegationPromptTokensOf(tool: string | undefined, input: unknown): number | undefined {
  const prompt = delegationPrompt(tool, input)
  return prompt === undefined ? undefined : estimateTokens(prompt)
}

export type ToolTokenCache = {
  inputRef?: unknown
  prompt?: string
  tokens?: number
  tokenLabel?: "prompt"
  initialized?: boolean
}

/** Update cached tool estimates; also detects in-place changes to delegation prompts. */
export function updateToolTokenCache(cache: ToolTokenCache, tool: string | undefined, input: unknown): void {
  const prompt = delegationPrompt(tool, input)
  if (!cache.initialized || cache.inputRef !== input || cache.prompt !== prompt) {
    cache.inputRef = input
    cache.prompt = prompt
    cache.tokens = prompt === undefined ? contentToolTokens(tool, input) : estimateTokens(prompt)
    cache.tokenLabel = prompt === undefined ? undefined : "prompt"
    cache.initialized = true
  }
}

/** Streaming arguments are model output, not tool execution. */
export function runningToolOf(parts: PartLike[] | undefined) {
  const list = parts ?? []
  const part = [...list]
    .reverse()
    .find((p) => p.type === "tool" && p.state?.status === "running" && p.time?.completed === undefined)
  if (!part) return undefined
  // The tool input carries the requested max timeout (ms) when the model set
  // one; absent or 0 means "no explicit limit" — show nothing rather than "/ 0s".
  const input = part.state?.input
  const timeout =
    typeof input === "object" && input !== null && typeof (input as { timeout?: unknown }).timeout === "number" &&
    (input as { timeout: number }).timeout > 0
      ? (input as { timeout: number }).timeout
      : undefined
  return {
    name: part.state?.title ?? part.tool ?? part.name ?? "tool",
    callID: part.callID ?? part.id ?? "",
    tool: part.tool,
    input,
    timeout,
  }
}

/** Completion info of an assistant message. Pure, exported for self-check. */
export function completionOf(message: MessageLike | undefined): { ms: number; at: string } | undefined {
  const completed = message?.time?.completed
  if (!completed || message?.error) return undefined
  const ms = message.time?.created ? completed - message.time.created : 0
  return { ms, at: new Date(completed).toLocaleTimeString() }
}

// ── Line mapping ────────────────────────────────────────────────────────────

// Braille spinner frames for the Working state — a moving icon proves the
// panel is alive, visually distinct from Waiting's static hourglass.
const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"

export interface PanelState {
  tool?: { name: string; elapsed: number; tokens?: number; tokenLabel?: "prompt"; timeout?: number }
  thinking: number
  thinkingElapsed?: number
  waiting: boolean
  waitElapsed?: number
  working: boolean
  workElapsed?: number
  workingSpin?: number
  textTokens: number
  done?: { ms: number; at: string }
  failed?: boolean
}

/**
 * One status line for the current state, in priority order:
 * tool > thinking > writing (working included) > waiting > done > idle.
 * Pure and exported so every display phase is command-verifiable.
 */
export function panelRow(state: PanelState): string {
  const count = (n: number, label = "") => `${n.toLocaleString()} ${label}token${n === 1 ? "" : "s"}`
  const { tool, thinking, thinkingElapsed, waiting, waitElapsed, working, workElapsed, workingSpin, textTokens, done, failed } = state
  if (tool) {
    const tokensSuffix = tool.tokens !== undefined
      ? tool.tokenLabel === "prompt"
        ? ` · ~${count(tool.tokens, "prompt ")}`
        : ` · ${count(tool.tokens)}`
      : ""
    // Whole-second limits read cleaner than "30.0s"; elapsed keeps its sub-second precision.
    const timeoutSuffix = tool.timeout !== undefined ? ` / ${formatDuration(tool.timeout).replace(/\.0s$/, "s")}` : ""
    return `🔧 ${tool.name} · ${formatDuration(tool.elapsed)}${timeoutSuffix}${tokensSuffix}`
  }
  if (thinkingElapsed !== undefined || thinking > 0) {
    const suffix = thinkingElapsed !== undefined ? ` · ${formatDuration(thinkingElapsed)}` : ""
    return `🤔 Thinking${suffix} · ${count(thinking)}`
  }
  if (working) {
    const suffix = workElapsed !== undefined ? ` · ${formatDuration(workElapsed)}` : ""
    const spin = SPINNER[(workingSpin ?? 0) % SPINNER.length]
    return `${spin} Working${suffix} · ${count(textTokens)}`
  }
  if (waiting) {
    const suffix = waitElapsed !== undefined ? ` · ${formatDuration(waitElapsed)}` : ""
    return `⏳ Waiting${suffix}`
  }
  if (done) return `✅ Done · ${formatDuration(done.ms)} · ${done.at}`
  if (failed) return "❌ Failed"
  return "🤖 idle"
}

const plugin: V2Plugin.Definition = {
  id: "opencode-turbo",
  async setup(context) {
    return (await import("./tui-v2")).v2TuiSetup(context)
  },
}

export default plugin
