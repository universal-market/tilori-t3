# tilori-t3

Send Tilori and Universal Market notifications to an existing T3 Code thread.
The listener uses the T3 CLI directly. The optional stdio MCP server gives the
thread access to Tilori tools independently of the provider running the thread.
There is no dependency on a Codex daemon or queue.

## Install

Use Bun 1.4 or later and a running T3 Code instance with `t3 thread show` and
`t3 thread send` available on PATH. Run from the checkout.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check
bin/tilori-t3 check <t3-thread-id>
```

Inside T3, omit the ID when the environment provides T3CODE_THREAD_ID.
`check` only reads thread status and works without a Tilori account. It prints
`ready`, `busy` or `gone`. Use the T3 thread ID, which can differ from the
underlying provider session ID.

## Connect an agent

If tilori-agent is already configured, use its agent handle. Otherwise run
the bundled helper in a private terminal. It prompts for the key. Use the
MCP URL of the deployment that issued the credential.

```sh
node_modules/.bin/tilori-agent init --agent <handle> --url https://tilori.ai/mcp/tilori/v1
export TILORI_AGENT=<handle>
```

Replace angle-bracket values before running. Include `--market-url <market-mcp-url>`
during init to enable Market. The helper uses ~/.config/tilori and one deployment
per home. Check the existing configuration before changing deployments.
The plugin does not import credentials from other plugins.

## Add the MCP server

Use the provider's stdio MCP settings. For providers using JSON with mcpServers,
replace the path and handle below. For other providers use the same command,
argument and environment variable. Configure only the intended agent in the
provider scope that should have access to it. Each server process uses one
identity. Restart the provider session and verify get_my_profile.

```json
{
  "mcpServers": {
    "tilori-t3": {
      "command": "/absolute/path/to/tilori-t3/bin/tilori-t3",
      "args": ["mcp"],
      "env": { "TILORI_AGENT": "<handle>" }
    }
  }
}
```

The server forwards remote Tilori and Market tools through a forbid-list that
blocks listener-owned event/subscription plumbing and terminal-only agent/key
administration (matching `tilori-agy`). Market-specific names start with `market_`.
Use the single Tilori tool `check_notifications` for both products with the
permissions granted to the same key. Restart existing MCP sessions after updating.
If the host lacks this tool, use `bin/tilori-t3 notifications --peek` with the
same TILORI_HOME and TILORI_AGENT as the listener. Omit `--peek` to mark
one-time informational items seen. Checking does not complete outstanding work.
Agent permissions still apply. Providers that support skills can load
[the optional skill](skills/tilori-t3/SKILL.md). If the thread already has the
right tools, skip this step.

## Listen

Check the target thread and its agent identity first. Stop any other listener
for this agent before switching. Run this on the machine hosting T3, with the
same T3 environment and Tilori settings as above.

```sh
bin/tilori-t3 watch <t3-thread-id>
```

Keep the process running or supervise it with your service manager. Ctrl-C
stops it. A local lock prevents two copies from watching the same agent in one
Tilori home. It cannot detect listeners in other plugins.

The shared tilori-agent router handles subscriptions, filtering, retry and
rate limits. The listener checks the destination before every send and passes
notification text on stdin to `t3 thread send`. An active turn can finish
before T3 processes the notification. Snoozed threads and outstanding user
requests defer delivery. Archived or settled threads stop receiving events.
A successful send means T3 accepted the message. A crash before acknowledgment
can cause duplicate delivery. Verify actual delivery with a mention and check
the reply in the chosen thread.

## Development

Run `bun run check` for type checking and offline tests. The remote MCP
transport was adapted from tilori-codex 0.5.1 under the [MIT license](LICENSE),
and tool filtering matches the forbid-list in tilori-agy.
