// Sent to every MCP client as the server's instructions, so an agent knows how
// to use AnyList without getting the account paused. Each read can download
// the whole AnyList account, and a pause also stops the owner's phone apps.
export const USAGE_RULES = `AnyList limits how often an account may sync. Going over pauses syncing for about an hour on every device, the owner's phone apps included. When you use these tools:
- Only one session or agent should use AnyList at a time.
- Read each list at most once per task, then work from what you read.
- Batch writes: plan every change first, then make them together.
- Don't call health_check or any tool just to test the connection.
- Never retry a failed call in a loop. If a call fails, stop and tell the user.
- If a tool says AnyList is limiting the account or returns a 429, make no AnyList calls for at least an hour and tell the user when it should clear.`;
