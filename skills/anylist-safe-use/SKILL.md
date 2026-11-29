---
name: anylist-safe-use
description: Use before any AnyList tool call (shopping lists, recipes, meal plan, categories). AnyList pauses syncing for an hour, on every device, when an account syncs too often; these rules keep an agent under that limit.
---

# Using AnyList without getting the account paused

Every AnyList read can download the whole account: every list and item, all
recipes and the meal plan. When an account does this too often, AnyList
answers `429 sync_rate_limited` and switches syncing off for about an hour.
That pause also stops the owner's and their family's phone apps, so it is
felt by people, not just by you.

The server rations downloads itself (cached reads, an hourly cap, and a
cooldown after any 429), but it can't see your plan. These rules are yours.

## Rules

1. **One at a time.** Only one session or agent should use AnyList at once.
   If another task is already working on AnyList, wait for it to finish.
2. **Read once per task.** Read each list at most once, keep what you read,
   and work from it. Don't re-read a list to check your own writes.
3. **Plan, then batch writes.** Decide every add, check-off and category
   change first, then make them together in as few calls as the tools allow.
4. **No test calls.** Don't call `health_check`, or any tool, just to see if
   AnyList works. Call `health_check` only after a real call has failed, to
   read its download count and any cooldown.
5. **Never retry in a loop.** If a call fails, stop and tell the user what
   failed. One retry at most, and only for an error that is plainly not about
   limits (for example a bad list name you then fix).
6. **On any 429, stop for an hour.** If a tool returns a 429, says AnyList is
   limiting the account, or says the download cap is reached: make no more
   AnyList calls for at least an hour (or as long as the message says), and
   tell the user when it should clear. Don't try other AnyList tools instead.

## Writes need the user's yes

Adding, changing or removing items changes a list other people share. Show
the user what you will add or change and wait for their yes before writing.
Never delete an item to re-add it with changes; that loses its category and
history.
