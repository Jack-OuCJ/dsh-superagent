import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { isAgentLoopRequest, type GenerateOptions, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'

type Emit = (kind: string, fields: object) => void
interface Step { turn: number; step: number }
interface Retry extends Step { retryId: string; ordinal: number }
interface RetryEvent {
  type: 'llm/retry' | 'llm/retry-started'
  data: Step & { retryId: string; retry: number; delayMs?: number }
}
interface Attempt {
  key: Step & { attempt: string; model?: string }
  signal?: AbortSignal
  streamId?: string
  first?: boolean
  usage?: TokenUsage
  finish?: string
  code?: string
}

export function modelId(value: unknown) {
  if (typeof value === 'string' && value.length <= 160 && /^[a-zA-Z0-9][\w.-]*(?:[/:][a-zA-Z0-9][\w.-]*)*$/.test(value)) return value
}

export function providerId(value: unknown) {
  if (typeof value === 'string' && /^[a-zA-Z0-9][\w.-]{0,79}$/.test(value)) return value
}

export function effortId(value: unknown) {
  if (typeof value === 'string' && ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(value)) return value
}

function composition(content: SessionEvent<'assistant/message'>['data']['message']['content'] | undefined) {
  if (!Array.isArray(content) || !content.length) return
  let toolCount = 0
  for (const block of content) {
    if (typeof block?.type !== 'string' || !block.type) return
    if (block.type === 'tool-call') toolCount++
  }
  return { onlyTools: toolCount === content.length, toolCount }
}

function tokens(usage?: TokenUsage) {
  return usage && {
    input: usage.inputTokens, output: usage.outputTokens, cacheRead: usage.cacheReadTokens,
    cacheWrite: usage.cacheWriteTokens, reasoning: usage.reasoningTokens,
  }
}

/** One live loop per Session. No request, message, raw chunk or failure text is retained. */
export class WorkflowModel {
  private step?: Step
  private current?: Attempt
  private waiting?: Retry
  private elapsed?: Retry

  begin(request: GenerateOptions, emit: Emit) {
    const { signal } = request
    const model = modelId(request.model)
    if (!isAgentLoopRequest(request)) {
      emit('aux.start', { role: 'aux', main: false, model })
      return false
    }
    if (!this.step) {
      emit('gap', { reason: 'missing_step' })
      return false
    }
    const key = { ...this.elapsed, ...this.step, attempt: randomUUID(), model }
    this.elapsed = undefined
    this.current = { key, signal }
    emit('attempt.start', { ...key, provider: providerId(request.provider), reasoningEffort: effortId(request.reasoningEffort) })
    return true
  }

  // Only a first response needs an immediate write. Later deltas do no I/O at all.
  frame(frame: AssistantStreamFrame) {
    const live = this.current
    if (!live) return
    if (frame.type === 'start') {
      if (live.key.turn === frame.turn && live.key.step === frame.step) live.streamId = frame.attemptId
      return
    }
    if (frame.attemptId !== live.streamId || frame.type !== 'chunk') return
    const { chunk } = frame
    if (chunk.type === 'usage') live.usage = chunk.usage
    if (chunk.type === 'finish') {
      const reason = chunk.reason
      live.finish = reason.kind
      if (reason.kind === 'error' || reason.kind === 'aborted') {
        const { status, code } = reason.failure
        live.code = status === 429 || code === 'HTTP_429' ? '429' : /^[A-Z0-9_]{1,48}$/.test(code) ? code : undefined
      }
    }
    if (live.first) return
    if ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && chunk.text
      || chunk.type === 'tool-call-delta' && (chunk.name || chunk.argumentsDelta)) {
      live.first = true
      return { ...live.key, streamId: live.streamId, at: new Date(frame.time).toISOString() }
    }
  }

  observe(event: SessionEvent | RetryEvent, emit: Emit) {
    if (event.type === 'llm/retry' || event.type === 'llm/retry-started') {
      const { turn, step, retryId, retry: ordinal } = event.data
      const retry = { turn, step, retryId, ordinal }
      if (event.type === 'llm/retry') {
        this.waiting = retry
        emit('retry.plan', { ...retry, plannedMs: event.data.delayMs })
      } else {
        this.waiting = undefined
        this.elapsed = retry
        emit('retry.end', { ...retry, status: 'elapsed' })
      }
    } else if (event.type === 'turn/end') {
      if (this.waiting?.turn === event.data.turn && event.data.reason.kind === 'aborted') {
        emit('retry.end', { ...this.waiting, status: 'cancelled' })
      }
      this.waiting = this.elapsed = undefined
    } else if (event.type === 'step/start') {
      this.waiting = this.elapsed = undefined
      this.step = { turn: event.data.turn, step: event.data.step }
    } else if (event.type === 'step/end') {
      this.current = this.step = undefined
    } else if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
      const live = this.current
      if (!live || live.key.turn !== event.data.turn || live.key.step !== event.data.step) return
      this.current = undefined
      const message = event.type === 'assistant/message' ? event.data : undefined
      const status = message?.interrupted || live.signal?.aborted || live.finish === 'aborted' ? 'cancelled'
        : !message || live.finish === 'error' ? 'failed' : live.finish === 'max-tokens' ? 'truncated' : 'success'
      emit('attempt.end', {
        ...live.key, streamId: live.streamId, settlementSeq: event.seq, status, code: live.code,
        ...tokens(message?.usage ?? live.usage),
        ...status === 'success' ? composition(message?.message?.content) : undefined,
      })
    }
  }
}
