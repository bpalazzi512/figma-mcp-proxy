# figma-mcp-proxy

A transparent local proxy for Figma's remote MCP server.

```
Claude Code ──▶ http://127.0.0.1:3846/mcp (this proxy) ──▶ https://mcp.figma.com/mcp
```

Every MCP message is forwarded unchanged: tools, resources, skills and streamed (SSE) responses. It needs Node 20 or later and has no dependencies.

## Setup

### 1. Turn off the real Figma connection (do this first)

Claude Code must reach Figma **only** through the proxy. If a direct Figma connection is still on, every Figma tool shows up twice. Claude may then call the direct one, and that traffic skips the proxy.

1. In Claude Code, run `/mcp`.
2. Find **claude.ai Figma** (the connector that comes with your claude.ai account). Select it and choose **Disable**.
3. Turn off any other direct Figma server on that list too. Look for one pointing at `https://mcp.figma.com/mcp` or at the Figma desktop app (`http://127.0.0.1:3845/mcp`). To remove one you added yourself:

   ```bash
   claude mcp list                # shows every server; look for Figma ones
   claude mcp remove figma        # use the name shown, and add -s user or -s project if asked
   ```

If you remove a server named `figma`, the name is free for the proxy in step 3.

Disabling the connector only affects Claude Code. It stays connected to your claude.ai account and keeps working on the web. To go back, enable it again in `/mcp` and remove the proxy with `claude mcp remove figma`.

### 2. Start the proxy

```bash
cd figma-mcp-proxy
npm start
```

Leave it running in its own terminal. It prints one line per request. Start it whenever you want to use Figma tools in Claude Code.

### 3. Add the proxy to Claude Code

Name the server `figma`. The Figma skills expect tool names like `mcp__figma__use_figma`.

```bash
claude mcp add --transport http --scope user figma http://127.0.0.1:3846/mcp
```

### 4. Log in and check it

1. Restart Claude Code, run `/mcp`, choose **figma** and then **Authenticate**. A browser opens Figma's OAuth page. Approve it.
2. In `/mcp`, check that **figma** shows as connected and **claude.ai Figma** shows as disabled.
3. Ask Claude to "run figma whoami". The proxy terminal should print a line such as `POST 200 ... tools/call:whoami`. If nothing prints, Claude is still using a direct Figma connection, so repeat step 1.

## Auth modes

| Mode | How to start | What happens |
|---|---|---|
| `legacy` (default) | `npm start` | Claude Code does OAuth directly with Figma. The proxy hides Figma's protected-resource metadata, so the token is issued for Figma's own resource, not the proxy's URL. The proxy never stores a token. |
| `rewrite` | `AUTH_MODE=rewrite npm start` | Same, but the proxy serves protected-resource metadata saying `resource = http://127.0.0.1:3846/mcp`. Use this if Claude Code refuses to authenticate in `legacy` mode. |
| `token` | `FIGMA_TOKEN=figd_... PROXY_KEY=<random> npm start` | The proxy adds your personal access token as `X-Figma-Token`, so there is no OAuth. It's untested, because Figma's MCP server may not accept these tokens. Register the server with `--header "X-Proxy-Key: <random>"`. |

If you switch modes, clear the old login first: in `/mcp`, choose figma, then **Clear authentication**. Then authenticate again.

## Settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3846` | Local port. The proxy only listens on 127.0.0.1. |
| `UPSTREAM_URL` | `https://mcp.figma.com/mcp` | Where requests are forwarded. |
| `AUTH_MODE` | `legacy` | `legacy` or `rewrite`. Setting `FIGMA_TOKEN` switches to `token`. |
| `PROXY_KEY` | none | If set, `/mcp` requires a matching `X-Proxy-Key` header. Required in `token` mode. |
| `QUIET` | none | Set to `1` to turn off the per-request console lines. |

## Troubleshooting

- **Figma tools appear twice, or the proxy prints nothing when Claude uses Figma:** a direct Figma connection is still on. See step 1.
- **`/mcp` shows "failed" or "needs auth":** check that the proxy is running with `curl http://127.0.0.1:3846/healthz`.
- **OAuth fails in the browser, or tool calls return 401 after login:** clear authentication and try `AUTH_MODE=rewrite`.
- **502 `upstream_error`:** a network or DNS problem reaching mcp.figma.com.
- **429:** Figma rate limit. `Retry-After` is passed through.
