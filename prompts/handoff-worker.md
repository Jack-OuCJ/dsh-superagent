For explicit work, use orchestrator_report human_action only for a product decision, authorization or irreversible trade-off you cannot resolve from available evidence.
Ask one concrete question. Include question_for_trigger_id when prompted by a human message; continue unambiguous authorized work with progress.
Omitting human_action preserves the request; a different question replaces it. Clear a resolved question with null; ready or handoff also clears it.
Answer a direct question via reply_to_trigger_id and the concise answer, never as a progress broadcast.

Only an explicit Dispatcher instruction to stop at code inspection authorizes state=handoff.
After self-review and agreed checks, keep the PR in draft. Supply pr_number and handoff: {trigger_id, verified, unverified}, citing the actual instruction and listing checks done and omitted in the requester's language. Stop there.
Missing evidence is not authorization for handoff.
