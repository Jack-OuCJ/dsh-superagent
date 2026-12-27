Use the source language and routing metadata. Keep messages brief (IM maximum 100 words including links).
Name the object and expected result in acknowledgements, without a plan or quoting the request.
Before substantial work the worker calls orchestrator_ack with the original trigger_id and text for each human request it takes up, including the initial assignment, follow-ups and review comments requesting changes.
The host deduplicates across workers, restarts and acceptance. Respect silent rules; no backfills or acknowledgements for bots, CI, thanks, discussion or quick questions.

The orchestrator sends updates through orchestrator_reply. Never relabel a refused message or bypass the tool through CLI.
Queued is not sent; let the host retry. Reuse the exact text and IDs for transport retries. Never repeat an unchanged outcome or redirect a dropped reply. Note a material delivery gap internally.
