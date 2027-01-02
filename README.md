# Cue CLI

**[English](README.md) · [中文](README.zh-CN.md)**

Use [Cue](https://cuecue.cn) in your terminal to search for data, generate research reports, and parse web pages and local files.

## Install or upgrade

Requires Node.js 20.12 or later. Use the same command to install or upgrade.

```sh
npm install --global @cueai/cue-cli@latest
cue --version
```

The CLI includes the Reader Bridge. No separate installation is required.

If `cue reader --task <ID> --no-wait --json` returns `result.availability: "local"` for a completed file, run `cue reader --task <ID>` on the original device with the same account to retrieve the content without uploading again.

Save URL results as soon as they are ready. The temporary content cache lasts at most 10 minutes. Polling and network delays can shorten the retrieval window. Keep the task ID for billing queries. If `result.availability` is `expired`, checking the original task will not restore the content. Check for a saved copy first. Submitting the source again may incur another charge.

With the unified MCP server, use `cue_task` to check the original task. Replay matching includes both the URL and the requested detail level. When `replayed: true`, the settled amount belongs to the original task. If the content has expired or you see `reader_result_unavailable`, check your saved copy first. Only to request a fresh parse, pass the `after_task_id` from the previous terminal MCP result for the same input to `cue_reader`. This starts a new task and may incur another charge.

If `cue --help` lists `update`, interactive commands check for a newer stable release once a day and ask before updating the global npm installation. Press Enter to skip. Use `cue update` to check now. `cue update --json` reads the daily check without installing. Only use `update_available` when `check_status=ok`. A status of `failed` means no valid version was retrieved. `checked=false` indicates a cached result. Regular JSON commands never prompt for updates.

## Sign in

Run `cue login`, then scan the QR code or open the link in your terminal to authorize your device. If a new search, research, or content parsing task requires authorization, the CLI starts the sign-in flow automatically.

For a desktop connector, use `cue login --wait` to print the device verification URL and wait for approval in one process. Use `cue login status --json` to check for a locally configured credential without opening a browser or making a network request. A configured credential has not necessarily been verified by the server. Run `cue login logout` to revoke this profile's device credential and clear pending sign-in. Independent API Keys are unchanged.

Use the same private `CUE_HOME` for sign-in, status, tasks and logout. A connector can use its own profile to avoid signing the terminal out. The profile selects a system credential store entry. The calling process must be able to read it.

On hosts that restrict removal of lock directories, connector maintainers can use Node.js 22.13+ with built-in SQLite and set `CUE_STATE_STORE=sqlite` for a new, dedicated absolute `CUE_HOME`. Pass both settings to every command. Keep the same store while tasks are pending. Credentials stay in the system credential store.

Scripts can supply an existing Cue API Key through `CUE_API_KEY` for search, research, Reader, task status, and balance checks. This environment variable takes precedence over your local sign-in. Keep the key out of scripts and version control.

New local uploads with an API Key require a compatible Omni Reader Bridge. Update Cue CLI if the installed Bridge lacks this support. Listing Keys requires device authorization. Run `cue login` in a shell without `CUE_API_KEY` and authorize the same Cue account. If login reuses an ordinary Key from an older configuration, run `cue login keys` to start device authorization and list Key metadata.

Running `cue reader ~/Downloads/report.pdf` authorizes Cue to upload just that file for parsing. The workspace limits where an agent can search on its own. You can specify a file outside it, including with `--json`. System and host permissions still apply.

Public HTTPS URLs default to text. Check `cue reader --help` for URL detail support. With `grounded` or `layout`, a URL result may contain an `omni.result_bundle.v1` JSON string in `result.text`. Decode it to read `content.text` and `grounding.value`. Local files default to Markdown. Request `--detail grounded` for source positions or `--detail layout` for supported PDFs on the first submission. Keep local parsing in the foreground. Reader keeps waiting while it receives status updates, even when the progress percentage stays the same. If interrupted after receiving a task ID, resume with `cue reader --task <ID>`. For plain text and local file results, save `result.text` separately from credits.

## Common use cases

### Ask a question

If `cue --help` lists the plain question form and the service has enabled routing, you can omit the command name.

```sh
cue "What was the latest quarterly revenue for CATL?" --json
```

For new questions, search and research, `--json` requests a structured document in the task snapshot. Read `result.document` when present. Older tasks and tasks without a valid structured document may only contain `result.answer` or `result.report`. If the CLI reports `invalid_response`, keep the original task ID and stop; never pay for a new task to repair delivery. The document represents the same answer or report. Use each table’s column definitions to read its rows, and check units and source links. Column keys can vary across answers. Resuming a task reads its original result. With a task ID, resume that task. Retry the original command only if the CLI lost the server response and still has its pending submission. Keep the same environment and input to reuse the original key and format. If only the CLI output was lost or delivery is uncertain, check history and stop before resubmitting.

Check `resolved_kind` for `search` or `research`. Research starts immediately by default and can spend credits. Agents should check spending authorization before submitting a question. If the service returns `auto_route_disabled`, choose an explicit command below. The CLI will not resubmit in another mode.

### Choose a task

- **Data lookup** · `cue search "Which A-share companies released earnings forecasts in the past week?"` finds relevant data and returns a quick answer.
- **Deep research** · `cue research "Compare public reports on China's energy storage industry from the past two years"` generates a report with sources. Check `cue research --help` for optional flags. Use `--buddy "Exact name"` to select a specific buddy or `--clarify` to refine the scope first. These options are mutually exclusive and require explicit research.
- **Content parsing** · `cue reader https://cuecue.cn` parses a web page, and `cue reader ./notes.pdf` parses a local file. Installing Cue CLI also installs Omni Reader Bridge for local file parsing.

Each research request runs once. Manage recurring reports on the Cue website or in your external agent. Use the original scheduler to pause or resume an existing plan. Each agent trigger can run one ordinary research task.

### Answer a form on the same research task

Use `cue research "$QUESTION" --clarify --json` only for an authorized request to clarify first. Request a structured report with `--json` on initial submission. For an existing task, `cue research --task "$ID" --json` reads the original snapshot; it cannot add a document.

If `status` is `needs_confirmation` and `confirmation.form` exists, present the questions and wait for the user's answers. Here `task` is the current CLI response with one choice and three example fields (text, radio and checkbox). Map the current `confirmation.form.fields[].key` values to the user's answers. Copy option text exactly. Even one checkbox option needs an array.

```js
const reply = {
  action: "respond",
  interaction_id: task.interaction_id,
  choice_id: task.confirmation.choices[0].id,
  answers: { f0: "Example", f1: "2025", f2: ["Sales", "Margin"] }
};
```

After approval, pass `JSON.stringify(reply)` to `cue research --json` on stdin in the original account and environment. Omit the question, `--task` and `--clarify`. This continues the task and may start paid work. Keep the top-level `interaction_id` private and unchanged. If a field or option cannot be preserved, stop. Only if the user explicitly asks to skip, omit `answers` and send `"disposition":"proceed_best_effort"` instead. If delivery is uncertain, read the original ID. Do not confirm again. MCP's `after_task_id` does not belong in CLI responses or polling.

## Resume a task

If a status check fails after Cue accepted a task, keep its ID. With `--json`, the error can include `id`, `kind` and, for automatically routed questions, `resolved_kind`. Restore access to the same account and run the matching command. Submitting the question again can start another paid task.

```sh
cue search --task "$ID" --json
cue research --task "$ID" --json
cue reader --task "$ID" --json
```

Use `cue credit usage --task "$ID" --json` to check the original charge. An unavailable charge is still unknown.

The CLI, MCP `cue_task` and `GET /api/v1/cue/tasks/{id}/billing` refer to the same bill. Use `credits_charged` when the status is `settled`. The running subtotal `credits_charged_so_far` is already included in the final amount. Older tasks with incomplete usage records may remain `pending` or `unavailable` even after completion. Keep the task ID for support and avoid resubmitting to check a charge.

## Command help

```sh
cue --help
cue login --help
cue login status --json
cue login keys --help
cue search --help
cue research --help
cue reader --help
cue credit --help
cue credit usage --help
```

## Scene skills

Ready-made skills built on top of Cue sit in [huhoo/cue-awesome](https://github.com/huhoo/cue-awesome) — 88 standalone skills for A-share disclosure analysis, annual reports, company profiles, due-diligence checklists, contract clauses, long-document translation and more. Every figure carries a verbatim source anchor and each skill ships a machine-checked gate that refuses unsourced drafts.

```sh
# Install a single skill
npx skills add huhoo/cue-awesome --skill cn-annual-report-analyst
# Or list them all
npx skills add huhoo/cue-awesome
```
