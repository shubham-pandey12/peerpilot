# Team workflows and project memory

## Reuse an engineer and reviewer preset

From the PeerPilot checkout, save the generic greeting-project example as an editable preset. Run the preview against an existing disposable project folder before launching.

```powershell
bun .\cli.ts team save .\greeting-team.json
bun .\cli.ts team preview .\greeting-team.json --project C:\path\to\sample-project
bun .\cli.ts team launch .\greeting-team.json --project C:\path\to\sample-project
```

The preset JSON describes the session name, initial task, engineer CLI, and reviewer CLI. The preview prints the resolved project folder, both role briefs and their tasks. Start the broker first and authenticate the selected agent CLIs. In a terminal, launch asks for confirmation. Automation can supply `--yes` after reviewing the preset.

Keep the launch terminal open while the orchestrator owns the team. Repeat the same launch key when retrying a request. Use a new `--launch-key` when you mean to start another team in the same folder with the same session name. If a process was forcibly terminated and the broker still reports an interrupted launch, inspect the session and any remaining agents before removing its reservation or starting another one.

## Assign and review work

In the dashboard's **Plan** tab, use **Edit task** to select an owner or update a task's status. The changes appear in the live plan. An unassigned task can be assigned to any slot in the selected session.

The engineer calls `signal_done` with a summary and test results. The reviewer calls `submit_feedback` with actionable changes, or `approve` when the work is ready. After addressing feedback, the engineer calls `signal_done` again. The **Review and handoff** filter on **Messages** shows requests, feedback, resubmissions, and approvals in order.

## Record and find project memory

Select a session and open **Knowledge**. Search by keyword or filter by category. Select **Add session note** to record a decision or handoff. Give the note a distinct title and an author. A repeated save of the same note is safe. Notes are saved in the broker's database.

## Export session metadata

```powershell
bun .\cli.ts session export <session-id>
bun .\cli.ts session export <session-id> --format json --output .\session-report.json
```

Markdown remains the default. The JSON format has a version field. Exports include only the selected session's status, agents, plan, message records, and knowledge metadata. They omit free-form message and note text, file paths, and local configuration. Existing files are preserved when the output path is already in use. Older Markdown transcript files remain readable as Markdown.
