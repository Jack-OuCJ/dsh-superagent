/** What the Executor and its workers report about the Assignments that run tickets. */
import { key } from './ids.ts'
import { askItem, resolveItem, ticketItems } from './items.ts'
import { UserError } from './errors.ts'
import { deliveredSinceReport, holdsAutomatic, latestAssignment, liveTicket, runningAssignment } from './model.ts'
import type { ItemSpec, ReportState, Ticket } from './model.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Replies } from './replies.ts'
import { holdsInputs, humanFollowup, type Tickets } from './tickets.ts'

const pendingReply = (ticket: Ticket) => ticket.inputs.some(input => humanFollowup(input) && ticket.undelivered.includes(input.id))
/** Preserve the history but retire superseded wakes, including those queued by older versions. */
function retireAutomatic(ticket: Ticket) {
  ticket.undelivered = ticket.undelivered.filter(id => {
    const input = ticket.inputs.find(item => item.id === id)
    return humanFollowup(input) || input?.kind === 'policy-changed'
  })
  if (!pendingReply(ticket)) delete ticket.delivery
}

/** What an Assignment reports: a worker's report, or the Executor's own (`waiting` after an idle turn, `failed` after an error). */
export interface WorkerReport {
  state: ReportState
  summary: string
  /** Open question for a person: a string asks it, `null` clears an open one, and `undefined` keeps the current one. */
  question?: string | null
  item?: ItemSpec
  withdraw?: string
  /** An Executor request for a manual retry expires when a person resumes work. */
  retryRequested?: boolean
  /** The person's message whose request raised the question; routes the question to the channel where it was written. */
  askedBy?: string
  /** The person's question this report answers, which the worker thereby takes up; authorizes the main Session to send an answer reply. */
  answers?: string
}
const RECOVERY_NOTE = 'The host restarted during this ticket. Inspect the current worktree, git history and GitHub state before continuing. Do not repeat an already completed external operation. Finish the original assignment and report its status.'

/**
 * Assignments records what the Executor and its workers report about the Assignments that run tickets: one started, Inputs
 * reached it or failed to, its worker's Session took Inputs into a step, a turn of its worker ended, a host restart
 * interrupted it, and a worker's report with its question for a person. It depends on
 * Tickets to restart or end a ticket and on Replies to withdraw a question a report replaced; the Engine routes the
 * Executor's lifecycle callbacks and its workers' reports here.
 */
export class Assignments extends EnginePart {
  constructor(options: EngineOptions, private readonly tickets: Tickets, private readonly replies: Replies) { super(options) }

  /** Marks a non-ended assignment running, queues delivery of waiting undelivered inputs on an open ticket, and emits `assignment.started`. */
  started(ticketId: string, assignmentId: string): void {
    const ticket = this.require(ticketId)
    const assignment = ticket.assignments.find(item => item.id === assignmentId)
    if (!assignment || assignment.state === 'ended') return
    assignment.state = 'running'; assignment.startedAt ??= this.now()
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    if (liveTicket(ticket) && ticket.undelivered.length) this.options.executor.deliver(ticket, assignment)
    this.emit('assignment.started', { ticketId, assignmentId })
  }
  /**
   * Marks `inputIds` delivered on the ticket's running assignment and clears any prior `delivery` failure; ignored if no
   * longer running. Its worker reads each once its Session takes it into a step (see `read`).
   */
  delivered(ticketId: string, assignmentId: string, inputIds: string[]): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    // An in-flight delivery may finish after a question or handoff retired its Input.
    const delivered = new Set(inputIds.filter(id => ticket.undelivered.includes(id)))
    if (!delivered.size) return
    ticket.undelivered = ticket.undelivered.filter(id => !delivered.has(id)); ticket.updatedAt = this.now()
    const assignment = runningAssignment(ticket)!
    assignment.deliveredAt = ticket.updatedAt
    for (const input of ticket.inputs) {
      if (input.kind !== 'trigger' || !delivered.has(input.id)) continue
      if (humanFollowup(input)) delete assignment.questionHandoff
      input.readAt ??= null; input.deliveredTo = assignmentId
    }
    delete ticket.delivery
    this.repo.tickets.save(ticket)
  }
  /** Retire a superseded automatic wake without claiming it reached the Session. */
  discarded(ticketId: string, assignmentId: string, inputId: string): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket || !ticket.undelivered.includes(inputId) || humanFollowup(ticket.inputs.find(item => item.id === inputId))) return
    ticket.undelivered = ticket.undelivered.filter(id => id !== inputId)
    if (!ticket.undelivered.length) delete ticket.delivery
    this.repo.tickets.save(ticket)
  }
  /** Records when the worker's Session of an open ticket took `inputIds` into a step, from which its model reads them. */
  read(ticketId: string, inputIds: string[]): void {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) return
    for (const input of ticket.inputs) if (input.kind === 'trigger' && inputIds.includes(input.id)) input.readAt ||= this.now()
    this.repo.tickets.save(ticket)
  }
  turnEnded(ticketId: string, assignmentId: string): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    runningAssignment(ticket)!.idleAt = this.now()
    this.repo.tickets.save(ticket)
  }
  deliveryFailed(ticketId: string, assignmentId: string, error: string): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket || (holdsInputs(ticket) && !pendingReply(ticket))) return
    ticket.delivery = { error: error.slice(0, 300), at: this.now() }
    this.repo.tickets.save(ticket)
  }
  /**
   * Restart interrupted work with a recovery note. Keep an idle or held Assignment instead: a question or a hold awaiting
   * a person takes precedence over delivery timestamps, which can include earlier context in the same millisecond.
   */
  interrupted(ticketId: string, assignmentId: string): void {
    const ticket = this.running(ticketId, assignmentId)
    const running = ticket && runningAssignment(ticket)
    if (!ticket || !running) return
    const report = running.report
    const busy = deliveredSinceReport(running)
    if (holdsInputs(ticket)) {
      if (ticket.undelivered.length) {
        retireAutomatic(ticket)
        this.repo.tickets.save(ticket)
        if (pendingReply(ticket)) this.options.executor.deliver(ticket, running)
      }
      return
    }
    const settled = !busy && (report?.state === 'waiting' || report?.state === 'ready' || holdsAutomatic(report?.state))
    if (!settled) this.tickets.restart(ticket, running, 'hostRestarted', RECOVERY_NOTE)
    else if (ticket.undelivered.length) this.options.executor.deliver(ticket, running)
  }
  /**
   * Records a worker status report on an open ticket's current assignment, updating `attention`, `answers`, held automated
   * inputs, and ending the ticket when `dropped` or when `ready` and not waiting on followed threads (`followsDone`).
   * @throws UserError for an unknown or ended ticket, an ended assignment, a question combined with a ready result or answer,
   * or a question/answer referencing a non-human or unreached trigger.
   */
  report(ticketId: string, report: WorkerReport): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    const result = report.state === 'ready' || report.state === 'handoff'
    if (report.question && (result || report.answers)) throw new UserError('questionWithResult')
    if (report.askedBy && !report.question) throw new UserError('askerWithoutQuestion')
    const person = (id: string, channel: boolean) => {
      const trigger = this.repo.triggers.get(id)
      return !!trigger?.human && (!channel || !!trigger.channel) && this.reaches(ticket, trigger, false)
    }
    if (report.askedBy && !person(report.askedBy, true)) throw new UserError('notAsker')
    if (report.answers && !person(report.answers, false)) throw new UserError('notAnswerable')
    const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
    if (!assignment) throw new UserError('unknownAssignment')
    if (assignment.state === 'ended') throw new UserError('assignmentEnded')
    const at = this.now()
    const local = !!this.options.dispatcherOf?.(this.source(ticket))
    if (report.item && (!local || !report.question) || report.withdraw && (!local || report.question)) throw new Error('Invalid Dispatcher item report')
    if (report.withdraw) {
      resolveItem(ticket, report.withdraw, at)
      this.replies.withdrawAttention(report.withdraw)
    }
    const previous = ticket.attention
    if (local && previous) ticket.items = ticketItems(ticket)
    const ask = (question: string) => ({ id: key('attention', ticketId, question, at), question,
      ...report.retryRequested ? { retryRequested: true as const } : {}, ...report.askedBy ? { triggerId: report.askedBy } : {} })
    const replace = report.question !== previous?.question || !!report.retryRequested !== !!previous?.retryRequested
    const item = local && report.question && !report.retryRequested
      ? askItem(ticket, report.question, report.item, at, 'worker', report.askedBy) : undefined
    const asked = item ? { ...ask(item.question), id: item.id } : report.question && replace ? ask(report.question) : previous
    const attention = report.question === null || result ? undefined : asked
    if (local && previous?.retryRequested && attention?.id !== previous.id && !ticket.answering?.some(entry => entry.item.id === previous.id)) {
      resolveItem(ticket, previous.id, at)
    }
    if (attention?.retryRequested) {
      // Keep the old question's delivery receipt and position in the source queue.
      if (previous && !previous.retryRequested) ticket.deferredAttention = previous
    } else if (ticket.deferredAttention) {
      this.replies.withdrawAttention(ticket.deferredAttention.id)
      delete ticket.deferredAttention
    }
    if (!attention) delete assignment.questionHandoff
    else if (report.question) assignment.questionHandoff = true
    if (attention) ticket.attention = attention
    else delete ticket.attention
    if (local && attention) ticket.items = ticketItems(ticket)
    // A Dispatcher relay can still be delivered after a second question; ordinary channels replace their route.
    if (previous && (!local || previous.retryRequested) && previous.id !== attention?.id && previous.id !== ticket.deferredAttention?.id) this.replies.withdrawAttention(previous.id)
    assignment.report = { state: report.state, summary: report.summary, at,
      ...local && report.question && attention && { itemId: attention.id } }
    ticket.updatedAt = at
    if (report.answers && !ticket.answers?.includes(report.answers)) ticket.answers = [...ticket.answers ?? [], report.answers]
    if (report.answers) this.takeUp(ticketId, report.answers)
    if (holdsInputs(ticket)) retireAutomatic(ticket)
    this.repo.tickets.save(ticket)
    // A ticket that follows Threads ends with them: a ready report ends it only once followsDone holds, with that outcome.
    const ready = !ticket.follows?.length ? 'completed' : this.tickets.followsDone(ticket)?.outcome
    // A dropped report after a close the ticket deferred ends it as the close did, which its final notice tells.
    const outcome = report.state === 'dropped' ? this.tickets.followsDone(ticket)?.outcome ?? 'dropped' : report.state === 'ready' ? ready : undefined
    if (outcome) this.tickets.end(ticketId, 'executor', outcome, at)
    return this.require(ticketId)
  }
  /** The ticket, while it is open and `assignmentId` runs it. */
  private running(ticketId: string, assignmentId: string): Ticket | undefined {
    const ticket = this.require(ticketId)
    return liveTicket(ticket) && runningAssignment(ticket)?.id === assignmentId ? ticket : undefined
  }
}
