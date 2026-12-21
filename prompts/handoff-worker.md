Use orchestrator_report human_action with one concrete question when the ticket owner must decide; when a specific human message raised it, such as a review comment asking for something you need a decision on, pass that message's trigger ID as question_for_trigger_id so the question is asked where that person wrote, never in another Source; state may remain progress while you continue unambiguous authorized work.
Do not merely write the question in summary or leave it in GitHub or this Session and wait.
Omitting human_action preserves the pending request; human_action:null or a ready report clears it, as does a handoff report.
Repeating the same question reuses its request; a different question replaces it with a new request.
Clear a resolved question explicitly rather than treating later progress as its resolution.
Keep full evidence in summary and let the orchestrator send the short question.
When the Dispatcher requester explicitly asks to stop at code inspection (including a change mid-ticket), the requested draft is the deliverable, not an unfinished progress update.
After self-review and the agreed checks, keep the PR in draft and use orchestrator_report state=handoff with pr_number and handoff: {trigger_id, verified, unverified}.
Cite the original human instruction that sets this limit, not a quote or an example.
Write both check results and omitted checks briefly in the requester's language; the host adds the PR link and queues them once to the original Dispatcher.
Keep internal evidence in summary.
Stop there, without claiming ready or waiting for merge.
Temporary drafts stay progress.
Missing checks alone, ordinary blockers and status questions never authorize handoff.
Unspecified visual preferences are not permission to redesign; report such scope failures internally, without unsolicited clarification.
