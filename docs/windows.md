# PeerPilot on Windows

Open PowerShell in the PeerPilot checkout. If Bun is missing, install it with WinGet and open a new PowerShell window.

```powershell
winget install --id Oven-sh.Bun -e
```

Install dependencies with lifecycle scripts disabled. This keeps dependency setup separate from MCP registration.

```powershell
$bun = (Get-Command bun.exe -CommandType Application -ErrorAction SilentlyContinue).Source
if (!$bun) { $bun = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\bun.exe' }
& $bun install --frozen-lockfile --ignore-scripts

.\scripts\peerpilot.ps1 start
.\scripts\peerpilot.ps1 status
.\scripts\peerpilot.ps1 restart
.\scripts\peerpilot.ps1 stop
```

The launcher prints the dashboard URL after both services report healthy. Open http://127.0.0.1:7900 with the defaults. The broker listens on port 7899. The launcher stores its process records, logs, and SQLite database under `%LOCALAPPDATA%\PeerPilot\7899-7900`.

## Connect an AI client

Start PeerPilot first. Run the following commands from the repository root in the PowerShell session where `$bun` was resolved.

### Codex

After signing in to Codex, register the compatible standalone `multiagents` name. If you already use that name, inspect the existing registration before replacing it.

```powershell
codex mcp add multiagents -- $bun (Join-Path $PWD 'cli.ts') mcp-server --agent-type codex
codex mcp list
```

Open a new Codex session and ask it to call `list_peers` from the `multiagents` server with machine scope. A successful tool response confirms the MCP connection, even with no other peers online.

### Claude Code

Sign in to Claude Code, then register the peer server and, if you want to create teams from Claude, the orchestrator. Inspect any existing registrations under these names before replacing them.

```powershell
claude mcp add multiagents -s user -- $bun (Join-Path $PWD 'server.ts')
claude mcp add multiagents-orch -s user -- $bun (Join-Path $PWD 'orchestrator\orchestrator-server.ts')
claude mcp list
```

Start a fresh Claude Code session, check the displayed MCP status, then ask Claude to call `list_peers`.

### Antigravity

Install the Antigravity CLI, make `agy` available to your shell, and verify that it can run an authenticated prompt. Merge a `multiagents-peer` entry into `mcpServers` in `%USERPROFILE%\.gemini\config\mcp_config.json`. Use the absolute paths to your Bun executable and checkout. Forward slashes work for these Windows paths in JSON.

```json
{
  "mcpServers": {
    "multiagents-peer": {
      "command": "C:/path/to/bun.exe",
      "args": ["C:/path/to/peerpilot/cli.ts", "mcp-server", "--agent-type", "antigravity"]
    }
  }
}
```

After opening a new Antigravity session, confirm `multiagents-peer` is available and ask it to call `list_peers`. The existing `multiagents install-mcp` command can also configure supported clients together and writes user-level MCP settings.

## Troubleshooting

- **Bun is missing.** After installing Bun, try `& $bun --version` with the full path. The launcher searches PATH, the WinGet links and package directories, and the user Bun binary directory.
- **A port is occupied.** Run `Get-NetTCPConnection -State Listen -LocalPort 7899,7900` and inspect the owning PID. To run alongside another instance, use `.\scripts\peerpilot.ps1 start -BrokerPort 17899 -DashboardPort 17900`. Use the same port pair for subsequent launcher commands. Set `MULTIAGENTS_PORT=17899` in the MCP server registration or the environment of the client that launches it.
- **The dashboard has no sessions.** Check launcher status and `Invoke-RestMethod http://127.0.0.1:7899/health`. Confirm the client points at the same broker and run `list_peers`. Connected peers may exist without a team session. Create a team with the orchestrator or create a session with `& $bun .\cli.ts session create "My session"`, then select it in the dashboard.
- **One service fails to start.** Read the service's `*.stderr.log` in the launcher state directory. Check the port and database path, then run `restart` with the same parameters.

## Verification

The launcher lifecycle, HTTP dashboard, temporary SQLite database, and Codex-mode `list_peers` over MCP stdio were tested on Windows. The MCP smoke test uses a protocol client directly. An authenticated Codex session and live Claude Code and Antigravity sessions still need an end-to-end check.
