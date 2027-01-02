/** GitHub GraphQL data for a PR that is clean without an independent review. */
export function snapshot({ repository, number } = { repository: 'acme/widgets', number: 42 }) {
  const sha = 'a'.repeat(40)
  return { viewer: { login: 'agent-bot' }, repository: { nameWithOwner: repository, viewerPermission: 'WRITE', squashMergeAllowed: true,
    pullRequest: { id: `PR_${repository}_${number}`, number, url: `https://github.com/${repository}/pull/${number}`, state: 'OPEN',
      headRefName: 'feat/ticket', baseRefName: 'main', headRefOid: sha, headRepository: { nameWithOwner: repository },
      author: { login: 'agent-bot' }, isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: null as string | null,
      commits: { nodes: [{ commit: { oid: sha, statusCheckRollup: { state: 'SUCCESS',
        contexts: { pageInfo: { hasNextPage: false }, nodes: [] as unknown[] } } } }] },
      mergeCommit: null as { oid: string } | null, mergedAt: null as string | null, closedAt: null as string | null } } }
}
