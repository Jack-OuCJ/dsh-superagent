/** Read the PR, its head's check rollup, viewer and merge gates in one GitHub snapshot. */
import { z } from 'zod'
import { CliError, type Commands } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import { family } from '../kv.ts'
import { githubPage } from './github-trigger.ts'
import type { SourceContext } from './host.ts'

const query = `query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    nameWithOwner viewerPermission squashMergeAllowed
    pullRequest(number: $number) {
      id number url state headRefName baseRefName headRefOid headRepository { nameWithOwner } author { login }
      isDraft mergeable mergeStateStatus reviewDecision mergedAt closedAt mergeCommit { oid } mergedBy { login }
      commits(last: 1) { nodes { commit { oid statusCheckRollup {
        state contexts(first: 100) { pageInfo { hasNextPage } nodes {
          ... on CheckRun { isRequired(pullRequestNumber: $number) status conclusion }
          ... on StatusContext { isRequired(pullRequestNumber: $number) state }
        } }
      } } } }
    }
  }
}`
const Sha = z.string().regex(/^[0-9a-f]{40}$/)
const Login = z.object({ login: z.string() })
const Rollup = z.object({ state: z.enum(['SUCCESS', 'PENDING', 'EXPECTED', 'FAILURE', 'ERROR']), contexts: z.object({ pageInfo: z.object({ hasNextPage: z.boolean() }),
  nodes: z.array(z.object({ isRequired: z.boolean(), status: z.string().optional(), conclusion: z.string().nullish(),
    state: z.string().optional() })) }) })
const Snapshot = z.object({ errors: z.never().optional(), data: z.object({ viewer: Login, repository: z.object({
  nameWithOwner: z.string(), viewerPermission: z.string().nullable(), squashMergeAllowed: z.boolean(),
  pullRequest: z.object({ id: z.string().min(1), number: z.int().positive(), url: z.string(), state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
    headRefName: z.string().min(1), baseRefName: z.string().min(1), headRefOid: Sha,
    headRepository: z.object({ nameWithOwner: z.string() }).nullable(), author: Login.nullable(), isDraft: z.boolean(),
    mergeable: z.string(), mergeStateStatus: z.string(), reviewDecision: z.enum(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED']).nullable(),
    mergedAt: z.iso.datetime().nullable(), closedAt: z.iso.datetime().nullable(), mergeCommit: z.object({ oid: Sha }).nullable(), mergedBy: Login.nullish(),
    commits: z.object({ nodes: z.array(z.object({ commit: z.object({ oid: Sha,
      statusCheckRollup: Rollup.nullable() }) })).length(1) }),
  }),
}) }) })

export async function readCenterPull(commands: Commands, number: number) {
  const repository = commands.repository, [owner, name] = repository.split('/')
  const response = await commands.withSignal(AbortSignal.timeout(10_000)).gh(['api', 'graphql', '--hostname', 'github.com',
    '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`])
    .catch(() => { throw new Error('无法读取 GitHub PR，请检查网络和账号权限') })
  const result = Snapshot.safeParse(response)
  if (!result.success) throw new Error('GitHub PR 信息不完整，请刷新后重试')
  const { viewer, repository: repo } = result.data.data, pr = repo.pullRequest
  const { commit } = pr.commits.nodes[0]!
  if (!sameName(viewer.login, commands.deployment.github.login)) throw new Error('GitHub 账号已改变，请重新核实权限')
  if (repo.nameWithOwner !== repository || pr.number !== number || pr.url !== githubPage(repository, number, true)
    || commit.oid !== pr.headRefOid || (pr.state === 'MERGED') !== !!pr.mergedAt || (pr.state === 'OPEN') === !!pr.closedAt) {
    throw new Error('GitHub PR 与仓库绑定或提交记录不符')
  }
  const state: 'open' | 'merged' | 'closed' = pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'closed' : 'open'
  return { repo, pr, account: viewer.login, pull: { repository, number, url: pr.url, state,
    head: pr.headRefName, base: pr.baseRefName, sha: pr.headRefOid, ci: commit.statusCheckRollup?.state,
    review: pr.reviewDecision ?? undefined, actionable: state === 'open' && !pr.isDraft,
    ...state === 'open' && pr.isDraft && { error: '草稿 PR 不可合入' } } }
}

/** Never use an admin override or enqueue an automatic merge. UNSTABLE can reflect an optional check. */
export function requireMergeable({ repo, pr, account, pull }: Awaited<ReturnType<typeof readCenterPull>>) {
  if (pull.state !== 'open') throw new Error('此 PR 已关闭或合入，请刷新')
  if (!['WRITE', 'MAINTAIN', 'ADMIN'].includes(repo.viewerPermission ?? '')) throw new Error('GitHub 账号没有合入权限')
  if (!repo.squashMergeAllowed) throw new Error('仓库规则不允许 squash 合入')
  if (pr.headRepository?.nameWithOwner !== pull.repository) throw new Error('PR 来源仓库与工单不符')
  if (!pr.author || !sameName(pr.author.login, account)) throw new Error('PR 作者不是已登记的 GitHub 账号')
  if (pr.isDraft) throw new Error('草稿 PR 不可合入')
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') throw new Error('PR 存在合入冲突')
  if (pr.reviewDecision === 'REVIEW_REQUIRED') throw new Error('仓库要求的审查尚未完成')
  if (pr.reviewDecision === 'CHANGES_REQUESTED') throw new Error('审查要求修改，尚未通过审批')
  if (pr.mergeStateStatus === 'BEHIND') throw new Error('请先同步目标分支的最新提交')
  if (pr.mergeable !== 'MERGEABLE' || !['CLEAN', 'UNSTABLE'].includes(pr.mergeStateStatus)) {
    throw new Error('GitHub 分支规则或必需检查未满足，或可合入状态尚未确定')
  }
  const rollup = pr.commits.nodes[0]!.commit.statusCheckRollup, checks = rollup?.contexts
  if ((pr.mergeStateStatus === 'UNSTABLE' || rollup && rollup.state !== 'SUCCESS') && (!checks || checks.pageInfo.hasNextPage)) {
    throw new Error('无法核实全部必需检查')
  }
  if (checks?.nodes.some(check => check.isRequired && check.state !== 'SUCCESS'
    && !(check.status === 'COMPLETED' && ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(check.conclusion ?? '')))) {
    throw new Error('GitHub 必需检查未通过')
  }
}

export interface PanelMerge {
  operation: string; actor: string; account: string; dispatcher: string; ticketId: string; thread: string
  id: string; repository: string; number: number; head: string; base: string; sha: string
  startedAt: string; state: 'sending' | 'unknown' | 'rejected' | 'merged'
  finishedAt?: string; commit?: string; reason?: string
}

/** Each attempt keeps its own record. The node ID survives a repository rename. */
export const panelAudit = family<PanelMerge>('center:merge:audit:')
export const panelLatest = family<string>('center:merge:pr:')
export const panelNotice = family<string>('center:merge:thread:')
type NoticeStore = Pick<SourceContext['state'], 'get'> & {
  threads: Pick<SourceContext['threads'], 'get'>; tickets: Pick<SourceContext['tickets'], 'get'>
}
export function panelMergeNotice(store: NoticeStore, ticketId: string, thread: string, session?: string) {
  const operation = store.get(panelNotice(thread))
  const record = operation ? store.get(panelAudit(operation)) : undefined
  if (!record || record.thread !== thread || (session !== undefined && session !== record.dispatcher)) return false
  if (ticketId !== record.ticketId) {
    const review = store.tickets.get(ticketId)?.review
    if (!session || review?.number !== record.number || review.repository !== record.repository) return false
  }
  const fact = z.object({ repository: z.string(), number: z.number(), state: z.literal('merged'), head_sha: Sha,
    mergedBy: z.string().optional() }).safeParse(store.threads.get(thread)?.meta.verifiedPull).data
  if (!fact || fact.repository !== record.repository || fact.number !== record.number || fact.head_sha !== record.sha) return false
  if (record.state === 'merged') return true
  // The GitHub poll may win the race with our PUT/readback. A stale attempt must not silence a later external merge.
  const age = Date.now() - Date.parse(record.startedAt)
  return record.state === 'sending' && age >= 0 && age < 30_000 && !!fact.mergedBy && sameName(fact.mergedBy, record.account)
}

/** The REST merge endpoint rejects a changed head and never opts into auto-merge or the merge queue. */
export async function mergeCenterPull(commands: Commands, number: number, sha: string) {
  try {
    const result = await commands.withSignal(AbortSignal.timeout(20_000)).api(z.object({ merged: z.literal(true), sha: Sha }),
      `pulls/${number}/merge`, '--hostname', 'github.com', '--method', 'PUT', '-f', `sha=${sha}`, '-f', 'merge_method=squash')
    return { commit: result.sha }
  } catch (error) {
    // Only unambiguous refusals release the lock. Never echo CLI output or treat a transport failure as a refusal.
    const code = error instanceof CliError && error.code
    const reasons: Record<number, string> = { 401: '账号未登录', 403: '权限不足或访问受限', 404: 'PR 不存在或无权访问',
      405: '仓库规则、必需检查或合入条件未满足', 409: '提交已更新，请重新确认', 422: '合入请求未通过校验' }
    return { rejected: code && reasons[code] ? `GitHub 拒绝合入（HTTP ${code}）：${reasons[code]}` : undefined }
  }
}
