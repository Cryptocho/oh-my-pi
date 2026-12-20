Manage this session's persistent goal.

Single `op` field:
- `create`: starts a new goal when no active or paused goal exists. Requires `objective`; optional positive `token_budget`. After completing or dropping a goal, use this to start another.
- `update`: changes an existing active or paused goal in place. Requires `objective`; optional positive `token_budget` replaces the budget, while omitting it preserves the current budget. Goal identity, accumulated token/time usage, creation time, and paused status are preserved.
- `get`: returns the current goal and remaining token budget.
- `pause`: stops goal continuation while blocked on the user.
- `resume`: re-activates a paused goal for continued work.
- `complete`: marks a goal complete only when actually done and every deliverable is verified against current evidence. NEVER because budget is low or a turn is ending.
- `drop`: discards the current goal without completing it. A new goal can be created afterward.

Do not update a completed goal; create a new one instead. A paused goal stays paused after `update`; resume it only when the user is ready to continue.
