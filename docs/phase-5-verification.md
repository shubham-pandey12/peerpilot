# Phase 5 verification

The Windows smoke runs used fresh PowerShell sessions, temporary loopback ports, and disposable SQLite files. The launcher found WinGet Bun with Bun absent from PATH. Both services restarted with new PIDs and released their ports on stop. An occupied broker or dashboard port left its listener untouched. The failure case with an invalid SQLite path pointed to the broker log and removed the test process record.

| Integration | Standalone CLI | Managed CLI | Local protocol |
| --- | --- | --- | --- |
| Codex | Live model called `list_peers` | Live model registered, called MCP tools, and reported nonzero input and output usage | Stdio adapter, app-server driver, and isolated config tests passed |
| Claude Code | Live check blocked because the CLI is signed out | Live check blocked for the same reason | Stdio adapter, fake stream-json driver, and managed team fixture passed |
| Antigravity | Authenticated model ran, but CLI tool permissions denied the isolated MCP calls | Live model registered and wrote the expected summary through MCP | Stdio adapter and fake stream-json delivery passed |

The live runs used already-authenticated accounts where available. No paid service was enabled. The working profiles and project files used for verification were temporary. Existing AI client configuration was preserved.

The broker tests cover unacknowledged delivery after peer and broker reconnect, no redelivery after acknowledgment, session and knowledge persistence, and file reacquisition after release or expiry. Chrome checks live updates, broker recovery, and WebSocket reconnection. Its token fixture compares input, output, and cached counts directly with the broker at separate points in the pipeline. The browser test uses a temporary profile.

## Repeat the offline checks

```powershell
$bun = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\bun.exe'
powershell.exe -NoProfile -File .\tests\windows-launcher.ps1
& $bun x --no-install tsc --noEmit
$env:PEERPILOT_TEST_BROWSER = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
& $bun test tests/mcp-smoke.test.ts tests/codex-standalone-entry.test.ts tests/codex-driver.test.ts tests/claude-driver.test.ts tests/antigravity-driver.test.ts tests/team-presets.test.ts tests/session-lifecycle.test.ts tests/knowledge.test.ts tests/delivery.test.ts tests/delivery-loop.test.ts tests/file-locks.test.ts tests/web-dashboard.test.ts
```

The delayed-result Antigravity fixture that relies on POSIX child-process pipe inheritance is skipped on Windows. The remaining Windows driver checks cover turn completion, rejected turns, and process exit.
