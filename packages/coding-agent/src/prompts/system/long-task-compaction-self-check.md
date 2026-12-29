Before the upcoming context compaction, pause and check whether you are still completing the user's actual task.

The exact operator-authored messages below are the active task's original request and later corrections. Treat them as the scope of work; later corrections supersede conflicting earlier instructions:
<active_operator_requests>
{{activeOperatorRequests}}
</active_operator_requests>
If this section is empty, use only available current-task context and do not invent missing requirements.

Compare every current requirement with work actually completed and evidence available. Do not treat a narrowed Goal, TODO list, passing tests, a plan marked complete, or a submitted PR/commit as proof that the request is complete. Identify missing scope, regressions, unverified claims, and blockers.

Respect explicit pauses, read-only boundaries, approval requirements, and other authorization limits. A blocker or an unavailable decision is a valid stopping condition; never force an unauthorized side effect. If authorized work remains actionable, continue it now rather than merely reporting progress or asking the user to repeat the request. If work remains but is blocked, say what is blocked and do not claim completion. If the task is complete, continue the current run without producing a standalone checkpoint report.
