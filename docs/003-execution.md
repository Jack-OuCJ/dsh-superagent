# 003 Execution

This document follows an accepted Ticket through execution, delivery and recovery. It builds on [001 Domain model](001-domain.md) and [002 Authorization](002-authorization.md).

## Ticket stages

Each open Ticket has one stage, determined by what it is waiting for. Read the table from top to bottom; the first matching row wins.

| Stage | Condition | Panel label |
| --- | --- | --- |
| person / delivery | Delivering an Input to the Executor Session failed; it is retried after 2 seconds, then after a delay that doubles up to a minute, and a success, a new Assignment or the Ticket's end clears it | Input undelivered |
| person / answer | It has an Attention | Awaiting answer |
| person / review | The latest Report is `ready` | Awaiting review |
| person / handoff | The latest Report is `handoff` and no person has followed up since | Draft submitted |
| person / blocked, failed | The latest Report is `blocked` or `failed`, and no person's message reached the Ticket since | Blocked · Failed |
| working / queued | No Assignment, or a pending one | Queued |
| idle | The latest Report is `waiting`, or the Assignment ended | Waiting for a Trigger |
| working | Everything else | Working |

A `person` stage means the Ticket cannot continue without human input. A new human message releases a `handoff`, `blocked` or `failed` Ticket to its Executor, so it moves to the next matching stage, usually `working`.

An `idle` Ticket has finished its turn without an outstanding question. A Trigger on a subscribed Thread can continue it.

## The Executor

Each Ticket gets an Executor Session with the ID `worker-<ticket id>` and a directory named after the Ticket's short name. New Ticket directories are created under `<execution root>/<YYYYMMDD>/<name>` using the host's local date when the Ticket was accepted; the execution root defaults to `<stateDir>/work`. Earlier Tickets keep their recorded absolute paths; if a legacy flat directory is archived into a unique `<execution root>/<YYYYMMDD>/<name>` subdirectory, resuming or retrying the Ticket relocates its recorded directory there instead of re-preparing at the old flat path.

The DSH sidebar names a new Worker workspace `[Agent] <directory name>`. When the Orchestrator accepts a Ticket, it writes a separate, self-contained `session_title` for the Executor Session. The Executor saves this title with the Ticket's execution details and reuses it if the Session must be recreated.

The Superagent panel keeps the full Ticket title. Upgrades and resumes leave existing Worker workspace and Session titles unchanged.

Executor Sessions run commands without approval as the operator's OS user. Their `dsh-superagent-worker` preset contains the tools needed for work and moves foreground shell commands to background jobs after 5 seconds. This lets a worker receive new messages at the next step instead of waiting for a long command to finish.

Worker `job_output` waits default to 5 seconds. On hosts supporting `relayWait`, an explicit `timeout_ms` can extend a wait to 300 seconds. A ticket relay in the worker's next-step inbox releases the wait without stopping the job. Output and background notices do not. Update the host before enabling the worker patch: the fallback cap is 5 seconds and older hosts may reject the extra setting.

The main Session uses `dsh-superagent-router`, with 5-second shell and job-wait limits and a smaller tool set for routing. Sessions retain the preset selected at creation. Worker subagents use DeepSeek Harness's `standard` preset.

### Background work and worker slots

When a turn ends with shell jobs or subagents still running, the Ticket keeps its worker slot and stays working. It is not reported as waiting, and the main Session receives no waiting report. A completed job or subagent wakes the Executor with its result in the same slot. Once a turn ends with no background work, the Executor reports waiting normally.

After each turn, background work has at most 30 minutes to finish. At that limit, shell jobs are killed and the Ticket is reported waiting. The report includes the Executor's last words and which jobs were killed or subagents remain active. Subagents are allowed to continue. The Executor reads killed-job results on its next turn.

A handoff to a person frees the slot immediately and leaves the Report in effect. This applies after a `ready` Report or a question, unless another Input arrived since, and after a `handoff`, `blocked` or `failed` Report until a person follows up.

At handoff, subagents stop. Shell jobs, such as a server offered for review, may continue until the Assignment ends. They hold no slot and are exempt from the 30-minute limit, including after later turns. Their completion does not wake the Executor; it reads the results on its next turn.

On DSH 0.2.3-alpha.3, a Worker delegates through a separate Agent. Handoff drains the delegation tree and releases that Agent. The Worker keeps its Session and shell jobs. A later delegation resumes the delegation Session, and DSH's native subagent section continues to display its catalog inside the Worker Session panel.

A person can also start a turn by writing directly in the Executor Session. Its background work follows the same rules.

When an Assignment ends, its shell jobs are killed without waking the Session. Its subagents are released, and any completion turns they wake are dropped. The replacement Assignment and its waiting Inputs start after that shutdown finishes.

Stopping or restarting the plugin inside the DeepSeek Harness process uses the same shutdown path. Inputs not yet taken into Session history are retained. Shutdown waits up to 10 seconds for each worker's background work; a process restart ends that work outright. An Assignment interrupted while busy restarts with a recovery note.

Worker subagents, including nested ones, use DeepSeek Harness's `standard` preset with the worker's permissions. They retain only the worker's allowed work tools, and lose those tools when the Ticket ends. Under `standard`, a shell command moves to the background after 60 seconds. A subagent's jobs are killed when it ends.

### Preparing a Ticket directory

Before the first Assignment, if the Ticket directory does not exist, the host creates its dated parent directory and runs the prepare command once with `sh` in the Ticket's execution root. It has ten minutes to finish. Without a prepare command, the worker starts in an empty directory.

A failed command fails the Ticket and records its output. A retry or a person's message on one of the Ticket's Threads tries preparation again.

The prepare command runs before the Executor starts, so it sees the repository chosen on acceptance, not one the Executor reports later. For a checkout made with `git worktree`, select the local clone using `DSH_SUPERAGENT_GITHUB_REPOSITORY`. The worktree inherits the clone's `origin`.

### Ticket branches

On acceptance, the Orchestrator supplies `branch` independently of `title`, `session_title` and `worktree_name`. Choose the type by the requested change: `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `chore` or `ci`. After the slash, use 1–4 lowercase English words joined by hyphens, up to 32 characters. Omit the Ticket ID and avoid repeating the type: use `fix/chat-motion`, not `fix/fix-chat-motion`.

The Executor records the branch once. If an earlier Ticket already owns it, even an ended one, the Executor tries `-2`, `-3` and so on. It also avoids a last segment that matches another Ticket's directory name. Retries keep the recorded branch, including `agent/` branches. Tickets without a branch record still use `agent/<name>`.

### Concurrency

A Ticket holds a worker slot from the start of a launch, including preparation, or from the delivery that wakes its idle Executor. It also holds the slot throughout an active turn.

The configured concurrency limit applies to these slots, with one extra slot for a person's message or a status request. Such a wake can use the extra slot when normal slots are full, and takes the next free slot before a new launch. New work therefore cannot prevent a person from continuing an existing Ticket.

Other Inputs, such as CI results, wait for a normal slot. A launch waits in `working / queued` until a slot is free. Launches run concurrently, so a slow prepare command delays only its own Ticket.

### Execution variables

The prepare command and Executor instructions receive the same execution variables. The command reads environment variables; the Executor reads their values and descriptions in its prompt. None contains credentials.

| Variable | Registered by | Value |
| --- | --- | --- |
| `DSH_SUPERAGENT_DIR`, `DSH_SUPERAGENT_NAME`, `DSH_SUPERAGENT_TICKET` | Executor | The Ticket's directory, name and id. The name is the short English name followed by the first 12 characters of the id, and also names the directory |
| `DSH_SUPERAGENT_BRANCH` | Executor | The assigned Git branch, e.g. `fix/workdir-injection`. Use this value for every checkout and PR from the Ticket |
| `DSH_SUPERAGENT_BLOCKED_COMMANDS` | Executor | Commands the Executor may not run |
| `DSH_SUPERAGENT_GITHUB_REPOSITORY` | GitHub | The Ticket's execution repository, `owner/name` |
| `DSH_SUPERAGENT_GITHUB_ACCOUNT`, `DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL` | GitHub | The agent account and its commit email |
| `DSH_SUPERAGENT_GITHUB_NUMBER`, `DSH_SUPERAGENT_GITHUB_PR_HEAD` | GitHub | The Issue or pull request that started the Ticket, and its head ref when it is a pull request |
| `DSH_SUPERAGENT_FEISHU_BOT`, `DSH_SUPERAGENT_FEISHU_CHAT` | Feishu | The bot, and the chat that started the Ticket |

A GitHub Ticket uses the repository of its originating Trigger. Later messages and context Threads do not change it.

Any other Ticket, such as a local dispatch or a Feishu request, uses one of the configured repositories that passed setup. Two steps can choose it:

- When the request names exactly one repository to change, the main Session passes it as `repository` on the `orchestrator_route` accept. A full `owner/name` works, and so does a bare name that only one configured repository has.
- The Executor passes `repository` to `orchestrator_report` once it knows where the work goes, before or with `pr_number`. `DSH_SUPERAGENT_GITHUB_REPOSITORY`, `github/` reads and PR binding follow from then on. A Ticket that already follows a PR keeps its repository.

Without a choice, the Ticket uses the primary repository, as before. A chosen repository is recorded by name, the primary repository included, so changing the primary repository later does not move the Ticket. A repository that is not configured is refused with the configured list, and nothing changes. If a chosen repository is later removed from the settings, the Ticket has no execution repository: a launch fails, `DSH_SUPERAGENT_GITHUB_REPOSITORY` is empty and reports with `pr_number` fail. It never falls back to the primary repository. The Ticket directory is not checked against the chosen repository, since the Executor may attach its checkouts later.

A Ticket has one execution repository. If the work also needs a PR in another repository, open it there, but only the PR in the execution repository binds to the Ticket and decides when it ends.

If setup could not verify the Ticket's repository, `DSH_SUPERAGENT_GITHUB_REPOSITORY` is empty. Reads of `github/` resources and reports with `pr_number` fail rather than switch repositories.

Other values come from the Ticket's directory and deployment settings. Use the panel to change the prepare command and other execution environment settings.

In the Executor, `orchestrator_read` uses the execution repository. A path such as `github/repos/acme/gadgets/issues/42` must name that same repository.

In the main Session, unqualified paths such as `github/issues/42` use the primary repository and fail if it did not pass setup. A qualified path can read any configured repository that passed setup.

Workers reach GitHub through the agent account's `gh` and Feishu through the bot's `lark-cli`. Blocked commands fail when invoked by name.

These wrappers and directories establish defaults, not a security boundary. A worker can still execute a program by absolute path.

## Merging

### Owner confirmation in the Ticket center

For a PR bound to a local development Ticket, the signed-in owner can request an independent review or merge directly. These are separate actions. Review creates a new dispatch to the original Dispatcher. It does not approve a merge. The direct path is a Web panel operation, not an Agent tool. A dispatch token, a chat message and a review score cannot authorize it.

The owner confirms a specific repository, PR, source and target branch and head SHA. The plugin consumes a short-lived confirmation once. Because an automated browser can also click a button, the host requires fresh macOS device-owner authentication for that version. The system prompt names the target. Never approve an unexpected request. The plugin uses the system Swift command-line tools and LocalAuthentication, not credentials entered in chat or the panel. Unsupported hosts, missing tools, cancellation and timeout fail closed.

After authentication the plugin rechecks the binding, permission and GitHub gates, then requests a squash with the expected head SHA. GitHub enforces that SHA atomically; the target branch is rechecked before the request, not locked by the merge API. The plugin records the operation before sending it and reads the PR back before reporting success. An interrupted operation is not replayed on startup. Check the remote state before confirming again. This never requests deployment.

### Manual independent review

A person requests a PR review from a Dispatcher or Feishu. The main Session accepts a separate Ticket with `repository` and `review_pr_number`, even when a development Ticket already owns the PR. The review follows its close from acceptance without subscribing to PR comments or CI. Direct questions and confirmations to the review Ticket, not the developer.

The review Worker uses `pr-review` and reports `ready` with `pr_number`, the full review in `summary` and `review: {head_sha, report}`. Only the decision summary, pinned SHA and confirmation instruction go to the originating conversation. No GitHub review or comment is posted. The requester replies there with `确认合并 #42` or `confirm merge #42` (substitute the actual number). When the conversation has reports for the same PR number in different repositories, qualify the number, for example `确认合并 owner/repo#42`. Closing one review does not disambiguate a previous reply. A Dispatcher reply must match an actual user message after the report. A dispatch without a Dispatcher Session has no such reply path.

Only this Worker gets `orchestrator_review_merge`. It checks consent and the current PR, requires a clean, open, non-draft PR and passing checks, and squashes with `--match-head-commit` set to the reviewed SHA. A different head requires a new review. No score initiates a merge. The existing PR watcher sends one terminal notice per Dispatcher Session or Feishu thread.

A reply can separately authorize deployment, for example `确认合并 #42 并部署到测试环境`. The review Worker never deploys. Deployment requires repository-specific permission and a local executor. Without configuration it stays off.

### Development Tickets

Development ends at the agreed local result, commit or pull request. `ready` does not request an independent PR review, enable auto-merge or authorize deployment. Reviews, including approvals without a body, can wake the Executor but do not authorize rewriting history for attribution. Neither change size nor a saved prompt grants permission to merge. Use branch protection to enforce required approvals and dismiss stale approvals.

## How a Ticket ends

For a Dispatcher Ticket, outstanding questions or an unconfirmed answer delivery can defer automatic completion. Completing one item or merging one PR does not withdraw the remaining questions. A human stop still ends the Ticket.

- **Ready without a pull request:** a `ready` Report ends the Ticket as completed.
- **Nothing to do:** an Executor that finds no work for a person to act on, such as a request that does not reproduce or is superseded, reports `dropped`. The Ticket ends without a message, unless a matched rule asks for one, and a person's later message on its Threads resumes it.
### Pull requests

The `pr_number` in an Executor Report refers to the execution repository. Report the source PR, or a PR the agent opened from the Ticket's branch in that repository. The branch is the one `DSH_SUPERAGENT_BRANCH` names. A branch whose last path segment is the Ticket's name, as in `agent/$DSH_SUPERAGENT_NAME`, also belongs to the Ticket, so Tickets created before branches were recorded and prepare commands that still use the name keep working. A branch that a Ticket records as its own belongs to that Ticket alone, even after it ends.

A Ticket follows the PR once the Executor reports it, or when the GitHub Source finds a PR opened for the Ticket. Reopened PRs are followed again.

The Ticket is done when none of the pull requests it opened remain open. If it opened none, all pull requests it follows must be closed. It then ends with the outcome of the last relevant close and keeps its Subscriptions, allowing a later human comment to resume it.

A close does not end the Ticket while resumed, retried or recovered work is unfinished. It also waits if the Executor acknowledged or answered a follow-up it owns but has not since made a non-progress Report or ended a turn after reading that message. A later `ready` Report ends the Ticket once the same pull-request completion rule is satisfied.

Chat Channels receive one final notice about the pull-request outcome. A direct owner merge reports its result in the panel instead of sending it to the originating Dispatcher. GitHub already displays the outcome on the pull request itself. Removing a Ticket's Subscription to a pull request also stops it following that pull request.

"Awaiting review" therefore means a `ready` Report with a pull request.

**Draft submitted** is not ready. When the Dispatcher requester explicitly sets code inspection as the endpoint, even mid-task, the Worker reports `handoff` with `pr_number` and `handoff: {trigger_id, verified, unverified}`. The host checks the human request belongs to the original Dispatcher conversation and the open draft belongs to the Ticket. In the same transaction it queues the PR link and verification limits once per Ticket and request, without forwarding the internal summary or granting `purpose=result`. Automatic inputs wait for a human follow-up. Ordinary work-in-progress drafts and blockers grant no such delivery.

### Follow-ups and context Threads

GitHub Thread keys use `github:<number>` for the primary repository and `github:<owner>/<repo>:<number>` for additional repositories. For example, `github:42` and `github:acme/gadgets:42` are separate Threads.

When setup verifies an additional repository's new name against its recorded GitHub repository ID, its Thread keys keep the first recorded name.

Use `DSH_SUPERAGENT_GITHUB_REPOSITORY` for the current name rather than extracting it from a Thread key.

The Source routes replies to the original conversation. It delivers subscribed PR updates, including CI, to the Ticket following that PR.

The Executor decides human follow-ups on its Ticket's own Threads. It handles in-scope requests and hands back requests beyond its scope or for another Ticket. Once no Executor owns the message, it becomes a candidate for the main Session. The main Session may otherwise act on the follow-up only to stop work at the person's request.

An Input counts as read after the Session takes it into a step and subsequently reports or ends a turn. When a Ticket ends, unread messages that were not acknowledged, answered or handed back return to Eval, as described in [002 Authorization](002-authorization.md). Read messages left without action, such as thanks, do not.

Threads followed only for context still deliver messages, but do not give the Ticket ownership of human follow-ups or resume ended Tickets. Those messages can be assessed independently.

Sources normally poll subscribed Threads while a live Ticket subscribes, and for two weeks after the later of the last Trigger and the subscribing Tickets' end. Afterwards, messages arrive only through ordinary intake: GitHub notifications or Feishu live events.

After verifying a merge or close, the GitHub Source finishes the round and stops polling that PR. It keeps the Subscription.

A new notification prompts another read. If the PR has reopened and its Thread still qualifies, the Source resumes polling it.

## Failure and recovery

### Executor blocked or failed

When an Executor Session reports `blocked` or `failed`, or fails to start or errors, which records `failed`, the Ticket takes no automatic Input.

A launch retries a transient provider or network failure up to three times with increasing delays. It never retries a failed prepare command.

For a Worker, the host gets the first chance to handle a failed model request. If it leaves a temporary WebSocket closure (1001, 1006, 1011–1014) unclassified, the Executor retries the request in the same step, keeping completed tool results. If the turn has already failed with a transient error, the Executor asks the same Session to check progress and continue instead of sending the Assignment again.

Both paths share three recovery attempts after 15, 30 and 60 seconds. A successful model response resets the budget. Exhaustion records a failed Report and requests human attention through the main Session. With Debug enabled, `worker.recovery` records the reason category, scheduled delay and outcome without the provider's error text.

Once failed, CI and bot messages are recorded on it, but they are not delivered and do not wake the Session.

Its tools stay available, so a person can continue in the Session directly.

A launch that failed is not tried again on its own.

A person's message, a later Report that is neither `blocked` nor `failed`, or a retry ends the hold. Retrying or sending a new human Input clears the Executor's request to retry, not unrelated questions.

It is worked out from the stored Reports and Inputs, so a restart keeps it.
### Retry

Retry is available on an open Ticket with a delivery failure or a `blocked` or `failed` Report still waiting for a person, including when the Ticket shows a question after recovery attempts ran out. A new Assignment starts its Worker again and takes the Inputs that wait.

Once a person's message reached a blocked or failed Ticket, the Executor has the message, so the Ticket shows as working, or as queued when a failed launch starts again, and offers no retry, unless delivering that message failed.

A retry ends the current Assignment and starts a new one in the same Executor Session, directory, branch and pull request.

The Executor model applies only when a Session is created; an existing Session keeps its model.
### Restart

Running Assignments end with "host restarted" and new ones start with a recovery note that tells the Executor to check its directory, git history and GitHub before repeating any outside action, oldest Ticket first.

Assignments that are waiting, ready, blocked or failed stay as they are, unless an Input reached them after that Report, in which case they start again too. A draft handoff stays settled until a human follow-up, even if context-only messages reached the Worker.

Sessions, directories, Subscriptions, pending messages and the stored work below survive a restart, and so does the record of which messages each Executor Session took into its history, which a step does once it claimed them and before its model call: a message taken by a turn the restart cut off counts as read once a Report or the end of a turn follows, while one a step claimed but a cancel or error cut off before the history counts as unread.

A retry or a restart gives the new Assignment again the messages delivered to the Assignment it replaces that its Executor Session did not take, which a cancel or a cut-off step may have dropped; a copy still waiting in the Session, kept by a restart or persisted across a crash, is taken out before the new Assignment's first message, so the new delivery is the only copy.
### Stored work

What dsh-superagent does after a decision, such as relaying a candidate, a follow-up or a report to the main Session, launching an Assignment or delivering an Input, is stored first and done afterwards.

A relay or a delivery that fails, such as when its Session cannot be reached, is retried after 2 seconds, then after a delay that doubles up to a minute; a launch that fails fails its Ticket, unless the failure was a passing one, as above.

Each kind of work reports an error among the overview's system problems only after one item failed three times in a row; a failed Input delivery shows on its Ticket instead.

Relays to the main Session keep their order, and so do notices; a failed one holds back the later ones of its kind.
### Source failure

The GitHub Source reads each page of account notifications once per round. Each repository keeps its own read position and failure count.

After three consecutive failed polls by default, the Source reports the repository's error. A successful poll in that repository resets its failure count.

The Source records a failed Issue, PR or Thread read on its Thread and retries the read on the next poll.

GitHub answers 404 also when the agent lost access to a private repository, so a 404 is retried.

A notified Issue or pull request whose reads keep failing is dropped a day after its first failed read, and at once when GitHub reports it as deleted; it then no longer fails the poll, its Thread keeps the error, and the Source's state names it.

Its read position stays where it was, so a later notification or a poll of its Thread reads what the failed reads missed.

The Feishu event consumer reports every failure, and polling of subscribed topics keeps each failure on its Thread.

A malformed item in a GitHub list or a Feishu page is skipped, and the Source's state counts it.
### Channel failure

Outgoing messages are stored and sent as stored work, retried with backoff from 5 seconds, doubling up to 300.

A Ticket's messages to one conversation go out in the order they were queued, so its acknowledgement comes before its later answer or result: a message waits while an earlier one of the same Ticket to the same conversation has not gone out, until that one has failed three times in a row and shows as a problem.

Messages of other Tickets, and messages of no Ticket, do not wait for it.

A message with failed attempts is a system problem until it goes out or is withdrawn.

A message is dropped only when its Source no longer listens to the conversation, or when the Source answers that the conversation can never receive it; while its Source is off, it waits.

The Sources answer that for a deleted Issue or a locked conversation on GitHub, and for a recalled message or one Feishu no longer finds on Feishu.

A reply to a review comment that no longer exists goes to the pull request's conversation instead.

The local Source's Channel puts each message into the main Session's history without waking it, labelled as a local dispatch's acknowledgement, reply or notice, at most once per message id; while the main Session cannot take it, such as before it exists, the message is retried. It is never dropped.

A dispatch from a Super Agent Dispatcher Session carries that Session's id as its Channel's address, stored with the Trigger and with each queued message, so it holds across restarts. Its Ticket's messages go back into that Session at most once per message id: an acknowledgement into its history, any other message as a notice that wakes it so it can relay the message to the deployer. While that Session cannot take a message, it is retried; once the Session no longer exists, the message goes into the main Session instead, saying so. The deployer's replies there become Triggers from `owner` on the same Thread, which reach the Tickets that follow it as any person's message on a Ticket's Thread does. A reply names the Thread or Ticket it is for, among that Session's own dispatches; with several and no target, the Dispatcher refuses rather than guess. A reply for one Ticket on a Thread that several follow says which one it is for, and the others' Executors hand it back. A reply no Ticket takes, such as after a person stopped it, goes to the main Session as a new request. As on every Channel, only acknowledgements, answers, questions and results go out; progress stays internal.

A dropped message keeps its record, with when and why it was dropped and the Ticket it was for, so it is never queued again; a dropped acknowledgement reads as dropped, not sent.
### Pause processing

Stops dispatch, new Evals, Eval timeouts, Input delivery and replies; a launch already under way waits until processing resumes.

Sources keep recording Triggers, and a running Executor turn is not interrupted.

A person's message to an ended Ticket waits: the first pass after the pause resumes the Ticket, if its Mandate holds under the Policy then.

An Eval in progress does not expire during a pause; its deadline moves later by the pause's length.
### Invalid configuration

A stored Source configuration that its kind rejects disables that Source instance.
