# 005 Panel

Open **Superagent** in the DeepSeek Harness Web sidebar to supervise the agent. The panel prioritizes work that needs a person, then system health and history. This document builds on [000 Philosophy](000-philosophy.md) through [004 Prompts](004-prompts.md).

## Ticket center in conversations

Open **Tickets** in any conversation header to see your local Dispatcher Tickets. Pin the panel to keep chatting. Opening a Ticket or its history does not wake a Worker. The number on the left identifies the Ticket; the checklist on the right belongs to its Worker, not to the current Session. Finishing every step does not close the Ticket.

The pending count is a count of individual decisions and PRs, not Tickets. Expand a Ticket to see the steps, past decisions and links to the original Dispatcher and Worker. A reply goes to that Dispatcher, even when another chat is open. Send with the button or `Cmd/Ctrl+Enter`. Escape keeps the draft. Delivery confirms receipt, not execution. If delivery fails, retry the same answer rather than sending it into a different chat.

Only confirm a manual operation after performing it yourself. Accepting a delivery does not authorize merging or deployment. For PRs, check the repository, branches, commit and checks in the confirmation dialog. See [Merging](003-execution.md#merging) for how direct confirmation differs from asking an Agent to review.

## Three questions

Opening the panel answers three questions, in this order:

1. Does anything need me now?
2. Is the system healthy and doing the right things?
3. What is the history of one piece of work, from Trigger through Eval to Ticket?

## Tabs

The tabs follow the workflow: **Overview**, **Source**, **Trigger**, **Eval**, **Execution**, and **Settings**. Until repository and account setup succeeds, Overview shows what is missing and links to the relevant setting.

| Tab | Shows |
| --- | --- |
| Overview | Tickets needing action, system problems, activity counts for the last 24 hours, and Executor load. Each block links to its detailed page |
| Source | Source state, setup problems and non-zero counts. Filtered Triggers and dropped messages cover the same 24-hour window as Overview |
| Trigger | Threads filtered by Subscribed, Evaluating, New Triggers in 24 h, or All Threads. Each Thread shows its Triggers newest first, Decisions and Subscriptions |
| Eval | Decisions with their reason and matched rules |
| Execution | Executor state, Pause processing, and Tickets filtered by Open, Pending, Working, Waiting for a Trigger or Ended. Ticket details show actions, authorization, waiting Inputs, Subscriptions and Assignments |
| Settings | Sources, Eval, Execution, Prompts and Deployment. Each group includes its save history |

### Engineering review

Overview automatically summarizes the latest authorized observation per `completed` or `merged` Ticket. A `ready` report on an open Ticket does not count.

Only complete observations contribute to the metrics. Delivery percentiles use recorded start-to-`ready` times. The first review pass rate counts only explicit passes and failures.

The panel distinguishes missing data from read failures. Viewing the summary neither enables Debug nor starts a Worker.

For a separate trial analysis, choose **Open sanitized report** and select one authorized `pilot.py` JSON output. To inspect background queries, include matching `aggregate.py` replay files.

The dialog reads up to 101 files and 8 MiB total locally. Closing it discards the report without enabling collection or writing to a Ticket.

Select a metric to inspect its signals, advice, history or definition. The report supplies the trial decision. The panel flags possible regressions and recurring extra queries separately. **Replay examples** opens synthetic data instead of reading a report. Simulations never offer actions.

For a traceable candidate, **Advice** and **History** look up an opaque optimization ID on the local host. The same rule and version, collector, group, trial workflow and metric reopen the same record. Keep the original report to reopen it. Choosing **Observe**, **Ignore advice** or **Link Ticket** records the decision and a summary with an evidence fingerprint, without executing work. If a Ticket already exists, link its exact ID. Only **Confirm scope and dispatch** sends the scope you type to the local Source. A pending dispatch is not yet a Ticket; reopen History to check.

Once linked, use **History** to record a verified merge time, revision and expected workflow fingerprint. This is a manual receipt, not a remote check. Open a later authorized `pilot.py` report with the same group and collector, using the original trial workflow as baseline. The new trials must start after the merge and show actual samples on the expected workflow. Preview the recommendation before appending it. The host records sample fingerprints, not the files. A pause outside the selected trials blocks a positive result but does not attribute a regression to this change. After a serious incident, include the optimization ID in the pilot history with independent review evidence and resample after the incident. No recommendation runs a rollback, rollout or deployment.

### Reading individual records

A dropped message links to its Ticket, or to its Thread when it has no Ticket. The Source page explains whether its conversation disappeared or the Source stopped listening to it.

A human follow-up still owned by an Executor is marked **Delivered to Ticket**, without an Eval. The Thread also shows hand-back reasons and context-only Subscriptions. **Evaluate again** can send that follow-up to Eval, or retry a Trigger with no effective judgement: one filtered by its Source, an unavailable Eval, or a delivered message with neither a non-stop Decision nor an Executor acknowledgement.

Ticket details show the originating Trigger, Decision and reason, scope and Policy version. Assignments and secondary details are folded below the immediate actions. **Retry** is available for failed Input delivery or a Ticket waiting for a person after a blocked or failed Report. Ended Tickets show outcomes such as **Pull request merged** or **Stopped by a person**.

## Settings groups

- **Sources:** one card per Source with its switch, fields and verified account facts. GitHub also offers receive-all switches for new Issues, pull requests, comments and default-branch CI. Polling and read limits are under Advanced.
- **Eval:** the Policy version and rules, followed by **On each Source** and the Eval settings. Each Source tab contains its allowed list, membership sync, admission table and bot list. Sync runs at startup and on **Sync now**. The admission table distinguishes receiving scope, sender membership and whether the message addresses the agent. Eval settings select the accept mode, timeout and assessment model.
- **Execution:** worker model, concurrency, directory root, prepare command and blocked commands. Clicking an available variable inserts it into the prepare command.
  For OpenAI Codex and OpenAI, select a model that lists accelerated speeds to see **Speed**. Pick **Standard** to keep new Workers at normal speed while other sessions use Fast, or inherit the model's DSH preference. This does not change existing Workers or the DSH default.
- **Prompts:** **Edit** changes team sections, built-in parts and skills. **Full prompt** shows the assembled text and compares it with saved text or defaults. **History** lists versions. Edited built-in parts are marked changed and can be reset; templates list their required placeholders.

  An upgrade that changes an overridden default marks it **Default updated** (默认内容已更新). The panel compares the old and new defaults above the team's text. If the old default was not recorded, it compares the team's text with the new default instead. Choose **Keep my text** or **Use the new default**. Overrides for removed parts are listed below the tab bar and dropped on the next save.
- **Deployment:** startup problems with **Check again**, the state directory and machine limits. Saved limits apply without restart. The DeepSeek Harness Plugin Manager exposes the same page.

## Search

The header search finds Triggers by text, id, Feishu message id or a stored link, such as a GitHub comment URL. A Feishu link missing from the original message becomes searchable only after the host reads it during the current process lifetime.

Search also finds Threads by references such as `#12` or a GitHub URL, and Tickets by title or a matching Thread.

## Principles

1. **Focus on what matters.** Every element answers one of the three questions, or it is removed. A number appears only when it changes what the supervisor does.
2. **Precise definitions.** Categories have checkable definitions, are mutually exclusive and cover every case, as the Ticket stages do. A label says whom a row waits for and what it needs, not an internal status code.
3. **One place per concept.** Source state belongs in Source; Threads and Triggers in Trigger; Decisions in Eval; Tickets in Execution. Settings are grouped by the concept they configure. Overview summarizes these pages and links to them instead of becoming another detailed view.
4. **Domain structure.** The panel uses the domain terms. Internal identifiers appear only in folded details, and names replace identifiers where they can be resolved.
5. **Honest state.** A count equals the length of the list it links to, and no state contradicts another fact.
6. **Quiet by default.** Healthy states take no extra space. Problems must be actionable; a one-off network error is not enough. Rows needing a person offer their action directly. Keep page explanations to one sentence and put further detail in the (?) tooltip. Destructive actions require confirmation.
7. **Consistent controls.** Use DeepSeek Harness design tokens and control behavior. The same information should look the same throughout the panel. Each settings block has one save bar, visible only while changes exist, a save runs or a save fails.
