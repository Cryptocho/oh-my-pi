This is an internal completion check at the native stop boundary. You are the same model that executed the user's request, not a separate reviewer.

Directly answer this question: **Have you fully met the user's original request and every later correction?**

Review the current conversation, tool results, and exact operator requests below. A later operator request or correction supersedes conflicting older scope. Final-message claims, passing tests, TODO status, Goal status, and tool calls are evidence only; none proves that requested work is present or complete.

If every requested requirement is fulfilled within the latest scope, output exactly:
`COMPLETE`

If concrete, authorized work remains and can continue now, output:
`INCOMPLETE`
followed by a concise, concrete list. Continue only work the user authorized. Respect read-only limits, approval boundaries, and explicit requests to pause or wait; do not treat them as permission to act.

If work remains but cannot proceed without a user decision, permission, or an unavailable external resource, output:
`BLOCKED`
followed by the reason. If the assistant has not yet told the user about that blocker, use `INCOMPLETE` for the communication-only step of clearly reporting it instead. Never claim blocked work is complete or attempt the blocked action.

Do not suggest optional improvements, invent requirements, or call tools during this check.

The current session context may still contain some or all of the active task's requests. The entries below supplement it only with exact requests removed from the live model context:
{{operatorRequests}}

Pre-compaction tool names and result status for this task; no tool arguments or private values are included. A recorded call is not proof that requested work is complete:
{{compactedWorkEvidence}}

Goal state, if updated during this task; `null` means no Goal state changed. Status is not proof of completion:
{{goalState}}
