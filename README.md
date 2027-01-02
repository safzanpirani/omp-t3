# omp-t3

A small layer on top of [omp](https://github.com/can1357/oh-my-pi) for people who run omp inside [T3 Code](https://github.com/pingdotgg/t3code) as an ACP agent.

1. omp's `task` subagents start as T3 child threads. You can open, steer and resume each child from the T3 desktop, web or phone app, and children outlive the parent's turn.
2. omp resumes on its own when a background job finishes after its turn ended (an async `bash` job, an `eval` agent, an advisor note). Stock omp keeps that result until your next message when it runs over ACP.
3. When a model gets stuck repeating the same inspections, the bridge requests a text answer without tools. The model can give its verdict. New prompts restore tool access.
4. Idle compaction runs over ACP. omp asks T3 to keep a quiet session open until its idle timer has compacted it while the prompt cache is still warm. A session that missed the timer is compacted when its next prompt arrives.
5. A message you send while the agent waits on background work it started reaches the model at once. omp keeps a prompt open until its background jobs end, so stock omp answers such a steer with `promptRequired`, and T3 can only queue the message until the job finishes (you see it queued until you press Stop).
6. What omp tells the agent on its own (a reminder of an extension, a finished background job) carries a title: every displayed custom message goes out as `user_message_chunk` with `_meta.omp.note`, which is `details.title` or the custom type in words. T3 builds with `displayedNoteTitle` show it as a quiet row; others drop it as before.
7. `commit.draft()` in a Python eval cell follows `os.chdir`: a cell that moved to another repository drafts that one instead of the session's. After T3 loads a session again, a draft still selects what the agent wrote before. A `take`, `drop`, `only` or `commit` without `await` makes the next draft, diff or commit fail and names the call.
8. A selective commit cannot create a new file from only some of its lines. You can still preview the selection with `await d.diff()`. If the commit fails, run `await d.show("file")`. Select the missing units with `await d.take("file", "1a", "1b")` using the IDs you reviewed, or leave the file out with `await d.drop("file")`.
9. After `cd`, `lsp status` identifies the session directory it reports on. Use absolute file paths for symbol lookups outside that directory. If you type `read file:2:4:raw` and only `file` exists, the error suggests `:2-4:raw`.

The installer keeps your terminal copy of omp separate. Its `omp-t3` launcher sets `OMP_TASK_BACKEND=t3` to enable the T3 integration.

## Files

| File | What it is |
|---|---|
| `t3-backend.ts` | The subagent backend. Copied into omp as `src/task/t3-backend.ts`. |
| `omp-t3.patch` | Hooks in the task runner, ACP bridge and agent session. |
| `t3-image-loop.ts` | Detects repeated image reads and inspection cycles by content. Copied into `src/session/`. |
| `t3-pipe-loss.ts` | Marks bash results the native shell may have cut short. Copied into omp as `src/tools/t3-pipe-loss.ts`. |
| `omp-t3-update` | Installs omp from npm at a given version, applies the patch, copies the backend, compiles the result, checks that it starts, and writes the launcher. |
| `t3-natives.ts` | Selects and tests the native addon for the compiler. See [piped input on Apple Silicon](#piped-input-on-apple-silicon) before installing omp 19.9.0 or 19.9.2. |
| `omp-t3-compile.ts` | Compiles an npm install of omp into one bytecode executable, like omp's release builds. |
| `t3-delta-check.ts` | Stops the update on a Bun too old for omp's delta tunnel, where every request would upload the whole conversation. |
| `omp-t3-port` | Ports `omp-t3.patch` to a new omp release by 3-way merge (see After an omp release). |
| `PATCH_BASE` | The omp version `omp-t3.patch` was made against. |
| `t3-tool-calls.ts` | Per-call ACP tool ids and late tool updates. Copied into omp as `src/modes/acp/t3-tool-calls.ts`. |
| `t3-retention.ts` | How long T3 keeps an idle session's process for a follow-up. Copied into omp as `src/modes/acp/t3-retention.ts`. |
| `t3-fork-point.ts` | Ends a fork at the message or tool call T3 names. Copied into omp as `src/modes/acp/t3-fork-point.ts`. |
| `t3-predictions.ts` | Sends omp's composer predictions to T3. Copied into omp as `src/modes/acp/t3-predictions.ts`. |
| `test/` | Unit tests and ACP checks. `acp-late-tool-updates.ts` and `acp-idle-hold.ts` use a few cents of Haiku per run. The local checks below need no credentials. |

## Install

You need Bun, `patch`, and T3 Code with its MCP tools enabled for agents (the default).
On Apple Silicon, check [piped input](#piped-input-on-apple-silicon) for the target version before running the installer.

```sh
git clone https://github.com/safzanpirani/omp-t3 ~/omp-t3
~/omp-t3/omp-t3-update                   # same version as the omp on your PATH
~/omp-t3/omp-t3-update --version "$(cat ~/omp-t3/PATCH_BASE)"  # version targeted by the current patch
```

The installer stages the patched omp, checks that the CLI starts and installs it under `~/.local/opt/omp-t3/<version>`. It points `~/.local/opt/omp-t3/current` at that directory and writes `~/.local/bin/omp-t3`. For a throwaway install, set both `OMP_T3_ROOT` (install root) and `OMP_T3_LAUNCHER` (launcher path). The installer rejects either variable alone.

The compile takes about a minute and adds a file of about 330 MB. The executable opens a T3 session in about half the time the TypeScript source needs: on an M1 Max with omp 19.8.6 an ACP `initialize` plus `session/new` took 0.52 s instead of 1.08 s. `omp-t3-compile.ts` mirrors omp's own `scripts/compile-binary.ts`, which only runs inside the omp monorepo, and takes the native addon, browser relay extension and docs index that the npm packages already ship. The launcher runs `current/omp` and falls back to the source when an install has no executable. If compiling fails, `omp-t3-update` warns and installs the source build; `OMP_T3_COMPILE=0` skips the step. `omp-t3-update --write-launcher` rewrites only the launcher.

Then add omp to T3 as a local ACP agent: Settings, Providers, add an ACP agent with the absolute path of the launcher (for example `/Users/you/.local/bin/omp-t3`; T3 starts it without a shell, so `~` is not expanded) and the arguments `acp --model <provider/model>`. In `~/.t3/userdata/settings.json` that is a provider instance with `"driver": "acpRegistry"`, `"source": "local"`, `"commandPath"` and `"commandArgs"`.

omp reads its usual config (`~/.omp/agent/config.yml`, `models.yml`, `AGENTS.md`, extensions, skills), so threads behave like your terminal omp.

## How subagents work

When omp calls `task` inside a T3 thread, `t3-backend.ts` calls T3's `delegate_task` MCP tool once per spawn with `mode: "async"` and returns right away with each child's T3 link and task id. T3 then:

- wakes the parent thread when a child finishes, with the child's result;
- wakes it when a child asks a question, so the parent or you can answer;
- stops the children when you stop the parent.

The result text tells the model that the children are not omp jobs, so it should not call omp's `wait` tool for them.

Use `write agent://<name>` for a local agent or a direct T3 child. The parent looks up its children on each send, even after a restart. If several children share the name, the newest one gets the message. A running child receives a steer. A finished child gets a new task. To reach a parent or sibling, find its thread ID with `t3_thread_list` (`includeSubagents: true`) and pass that ID to `t3_thread_send`.

How a spawn maps to `delegate_task`:

- Provider and model: the child runs on the parent's T3 provider instance, so it is an omp thread like the parent. Set `OMP_T3_TASK_PROVIDER` to a provider instance id to send children elsewhere. The model is the one an extension routes the spawn to, else the call's model, else `task.agentModelOverrides`, else the agent file's first concrete model; with none of these T3 uses the parent's model. A `:high` suffix or the agent's thinking level becomes the child's thinking option. T3 rejects models that are not in its catalog, so add every model your agent files name to the provider's custom models in T3.
- Extensions get one `before_subagent_spawn` event per child, as for a native spawn, and can block it or change its model.
- Brief: the agent's own prompt when it differs from omp's generic task agent, then the call's `context`, `task` and `solutionSpace`.
- Role: `review` for agents whose name contains "review", otherwise `general`.

T3 cannot enforce everything omp's native subagents do, so some calls stay with omp's own in-process subagents: agents with a restricted tool list (`scout` and the reviewers ship with one), any call while the parent is in plan mode, agents that return structured output or declare `blocking: true`, calls that pass their own tools or `steps`, `isolated` calls (omp applies or merges their changes itself), and models pinned to an upstream with `@`. One such spawn keeps the whole call native. `agent()` and `workpool` inside `eval` also stay in-process. Native subagents still wake the parent when they finish, through the self-wake below.

## How the self-wake works

Over ACP, omp defers any turn it would start after the client's prompt has settled, because most ACP clients cannot show it. T3 can show such turns, but its ACP driver only turns that on for a few agents that it recognizes by the `agentInfo.name` they report. The patch makes omp report `hermes-agent` when `OMP_TASK_BACKEND=t3` is set, and stops deferring those turns unless a cancel is pending. In T3's driver that name only enables post-settle continuation and background-work handling. If a T3 release changes the check, look for `enablePostSettleContinuation` in T3's server bundle.

## Background jobs and steering

omp keeps a prompt open while it waits on its own background work, such as an async `bash` job or a native subagent. T3 may still show the run as working after a reply appears. On stock T3 Nightly 6081, steering the omp registry provider cancels the prompt and starts another attempt. Expand “Superseded attempt” to read a folded reply.

This bridge keeps late updates from moving replies between attempts. It does not change T3's folding policy. A client that negotiates omp's `_session/steering` can inject a message at the next tool boundary without cancelling a running command. Check the client's attempt count and whether the original command finished when testing that behavior.

A steer can also arrive after the model has answered while the prompt still waits on its background work: omp has paused the run until the work ends, and the open prompt keeps T3 from submitting a new one. Stock omp answers `promptRequired` there, so T3 queued the message until the job finished. The patch resumes the paused run with the message instead (`AgentSession.resumePausedRunWith`) and answers `injected`; the reply streams under the still-open prompt, and the job's own result follows when it ends. `bun test/acp-steer-paused-run.ts <launcher>` checks this without credentials in about 75 seconds.

omp asks the ACP client to approve each `bash` call, and stock omp lets a user steer that is already queued cancel that approval wait ("Permission request superseded by user steering"). T3 approves those calls itself within milliseconds in full-access threads, so every message sent while the model was writing a tool call cancelled that call. The patch (`acp-permission-steering.ts`) gives the wait a 2-second grace under `OMP_TASK_BACKEND=t3` (`OMP_T3_PERMISSION_STEER_GRACE_MS` overrides it): an auto-approved call runs and the steer follows at the next tool boundary, while an approval card nobody has answered after the grace is still superseded. `bun test/acp-steer-permission.ts <launcher>` checks both cases without credentials in about 10 seconds.

Stock omp steers a slash command as its literal text. The patch expands a file command (`commands/*.md`) before it joins the running turn, and marks those commands with `_meta.steerable` in `available_commands_update`, so a client can tell them from built-ins such as `/compact`, which still need a turn of their own. The same test covers this.

T3 keys a tool row by its tool-call id and moves the row into whichever attempt sends an update for that id. A background job keeps sending updates for the tool call that started it, and providers that number tool calls per response (`functions.bash:0`) reuse ids across prompts. Either moved an old row into the new attempt, and T3 drew the superseded attempt's fold at the old row's place higher up the thread, so the new attempt's reply looked gone. `t3-tool-calls.ts` prevents both:

- each tool call gets its own ACP id: omp's id the first time, `<id>~<n>` when the session already used it (ids in a resumed session's history count), and permission requests carry the same id as the row;
- a call's updates reach T3 only during the prompt that started it. An earlier prompt's job progress is dropped; its final frame (completed, failed or cancelled) opens a new row, `<id>:result`, in the open prompt, because T3 cannot update the old row without moving it. The old row keeps the last state it had in its own attempt (T3 marks a running row interrupted when the steer cancels its prompt). The model still gets the job's result as a follow-up message.

Checks: `bun test test/t3-tool-calls.test.ts` covers the id and routing rules. `bun test/acp-late-tool-updates.ts <launcher>` runs a real steer over ACP (a background job finishes, gated by files, while the next prompt's foreground call runs) and exits 0 when no frame of the job reaches its old row during the next prompt and its final status shows on a new row; set `HARNESS_TRACE=1` to print every frame.

## Forks at any step

ACP's `session/fork` copies a whole session. The patch lets a client end the copy earlier: `_meta.omp.forkAt` lists the last steps to keep, newest first, each `{ "type": "tool", "id" }` or `{ "type": "message", "text" }` with an optional `at` (epoch milliseconds). The copy ends with the first one the session has. The capability is advertised as `sessionCapabilities.fork._meta.omp.forkAt`.

- A tool call is found by omp's own id, which T3 stores with its row. A reply is found by its text, because the message ids omp puts on the wire do not outlive the process; Claude's narration between calls, which omp stores as thinking, counts as a reply. The time decides between several matches. This also works for threads from before the change.
- A cut in the middle of parallel calls keeps the named call and the ones before it, and drops the rest (omp's own `navigateTree` with `keepPart`).
- The source is copied, never opened, so a fork works while another process runs a prompt in it (can1357/oh-my-pi#22862).
- A request whose steps are all unknown fails and leaves no session behind. T3 then falls back to handing the history over as text.

Stock T3 forks omp threads only at their end; the buttons that use this are part of a patched T3. `bun test/acp-fork-point.ts <launcher>` checks all of it, and the predictions below, without credentials.

## Predicted prompts

After a completed turn omp's terminal predicts your next message and shows it in the empty composer. T3 can show such a suggestion for any ACP agent that sends `prompt_suggestions_update`, and says so with the client capability `session.promptSuggestions` while its prompt suggestions setting is on. `t3-predictions.ts` runs the terminal's own `ComposerPredictionController` for each T3 session, so prompt, model, cached context, usage records and the `composer.prediction*` settings are the same. Like in the terminal, each completed turn costs one more request over the cached conversation; `composer.predictions: false` turns it off.

## Repeated inspections

After three consecutive turns that only reread previously seen images, the bridge requests a text answer without tools. Parallel reads count as one turn. A changed image breaks the streak even if the filename stays the same. A new prompt can use tools immediately. Run `bun test test/t3-image-loop.test.ts` to check the guard.

The bridge also catches an identical sequence of one to eight turns repeated four times. Each cycle must include a read, grep, find or glob. Shell calls can be part of the sequence, but shell calls alone never trigger it. The guard compares arguments and results, ignores image read notices and stores only hashes. Different results break the pattern. Errors, waits, edits and other tools clear the history.

`imageCountBudget` limits the number of images in a single request. The loop guard counts repeated turns. Changing one limit leaves the other alone.

In omp 19.7.0, the official Codex route allows 2,000 images by default. The Codex rule for a custom base URL uses 200. A custom provider that matches no rule can fall back to just five. For a gateway you control, set `imageCountBudget` on each vision model in `~/.omp/agent/models.yml` and start a fresh session. Choose a count the upstream service supports. The override does not import the official endpoint's byte limits. A large request can still exceed the gateway's body limit.

With `imageCountBudget: 2000` and the default eviction step, omp drops the oldest 500 images when the count reaches 2,001. That changes earlier input and can break cache reuse. For a visual review, send one comparison sheet and ask for a verdict even if a panel is missing.

## Piped data next to process substitutions

omp runs bash commands in its own shell, inside the prebuilt addon `pi_natives.<platform>.node`. In 19.8.14 that shell can lose piped data without an error:

- `git show A:f | diff - <(git show A:f)` reports a difference. The program in `<(…)` inherits the pipe on its stdin, the shell copies up to 128 KB of the pipe ahead for it, and the builtin `diff` misses those bytes (can1357/oh-my-pi#23555). `cat list | while read -r f; do prog "$f" & done` skips lines the same way: one run kept 1,138 of 20,000. The release after 19.8.14 fixes this on Linux only. `</dev/null` on the program avoids it.
- `cat f | tee >(wc -c >n) | …` leaves `n` empty: a builtin in `>(…)` is ended together with the pipeline stage that started it.

The patch cannot reach the addon, so `t3-pipe-loss.ts` finds these shapes in the command text and marks the result as unreliable. `bun test/acp-pipe-shapes.ts <launcher>` prints which shapes a build gets right and fails when a wrong result comes back unmarked. Once every shape is right on all your platforms, remove the file and its hook in `src/tools/bash.ts`.

## File tracking in Deno and compiled Bun programs

On macOS omp gives every program a bash call starts a preload that reports the files Node and Bun scripts write. Stock omp 19.8.14 hands it over in a way that stops two kinds of program from starting:

- Deno reads `NODE_OPTIONS` too, and the preload read an environment variable there, which needs `--allow-env`. yt-dlp's challenge solver failed on it. The preload now does nothing in Deno, and its path has no symlink in it, which Deno needs `--allow-read` for.
- An executable made with `bun compile` (Bun 1.5) rejects `--preload` in `BUN_OPTIONS`. Bun now gets the preload in `BUN_INSPECT_PRELOAD`, which `bun` loads the same way and compiled executables ignore. `bun upgrade` works again as well.

Executables from `bun build --compile` ignore that variable too, so omp no longer sees what they write, as with any other native program. `bun test test/touch-preload.test.ts` checks all of it against an installed build, or against the package in `OMP_PKG`.

## Idle sessions and compaction

In a terminal, omp can compact a quiet session shortly before its prompt cache expires (`compaction.idleMethodOrder` with a method that needs a warm cache, such as `remote` or `soft`). The compaction then reads the cache instead of writing it again. Over ACP, stock omp never starts that timer, and T3 closes a quiet session after about two minutes, long before a one-hour cache expires.

After each completed turn, the bridge asks T3 to keep the omp process available for a follow-up:

- 30 minutes once the conversation has two or more user prompts;
- no hold for a one-off sent by another agent (a T3 child thread or a thread started over MCP) once its background jobs and child agents are done, so T3 releases it on its usual two-minute schedule; while that work runs it keeps the 15-minute hold;
- 15 minutes otherwise.

T3 says who sent a prompt in `_meta.t3.origin` (`user`, `agent` or `automation`). A T3 build that sends no origin gets 15 or 30 minutes, never the early release. Turns omp starts itself to deliver a background result renew the hold too. Opening a session or cancelling a prompt does not start a hold. The hold uses memory and sends no model requests. Set `OMP_T3_KEEP_WARM=0` in the launch environment to disable it.

The bridge also enables idle compaction without the idle recap. A scheduled or running compaction has its own deadline. The bridge sends the later deadline in epoch milliseconds through `_omp/idle_hold` with `{ sessionId, until }`. When compaction ends, the bridge restores any remaining follow-up window or sends `until: null`. Sessions below `compaction.idleThresholdTokens` and routes with persistent caches still get the follow-up window.

Stock T3 ignores the notification. The patched T3 build adds a one-minute grace period to the deadline and checks idle sessions every two minutes. A normal 15-minute hold therefore keeps the process for about 16 minutes. T3 can release it later if other work still needs it.

The timer misses a session when T3 closed it early (a settled thread, for example) or when background work kept it waiting. Stock omp then sends the whole history again if `compaction.idleMethodOrder` holds only methods that need a warm cache. This build runs that method before the next prompt, once the cache entry has expired and the context is at least `compaction.idleThresholdTokens`. The prompt waits for it. A failed compaction gets one short retry, then the prompt goes out uncompacted. It does not run after a model switch or when a background job wakes the session. An order with `spotlight`, `shake` or another method that works on a cold cache behaves as in stock omp.

`bun test/acp-steer-paused-run.ts <launcher>` checks the follow-up hold with a local fixture. `bun test/acp-idle-hold.ts <launcher> [model]` disables that window and checks compaction with a live model. `bun test/acp-cold-return.ts <launcher> [model]` checks compaction on return and takes about six minutes. Each live test costs a few cents.

## Check the patched tools

From the repository root, run these checks against the `omp-t3` launcher. They start temporary ACP sessions with a local model endpoint. The messaging check uses a local T3 stand-in.

```sh
for check in child-message commit-cwd commit-reload commit-new-file lsp-status read-range; do
  bun "test/acp-$check.ts" "$(command -v omp-t3)" || exit 1
done
```


## After an omp release

Run `omp-t3-update` again. New T3 threads use the new build. Existing threads keep their process until it restarts. You do not need to change the T3 provider configuration for a launcher update. Editing that configuration can restart every session on the provider.

If it exits with code 2, run `./omp-t3-port <new version>`. It downloads the stock sources of the version in `PATCH_BASE` and of the new one, and replays the patch as a 3-way merge in a scratch git repo. A clean merge needs nothing else; otherwise it prints the conflicted files, and you resolve them there. Then `./omp-t3-port --save <new version>` rewrites `omp-t3.patch` and `PATCH_BASE`. While resolving, preserve the task dispatch and speculative launch guards, ACP tool IDs and background continuation, the paused-run steer, and the session's image loop reset, observation and tool-choice hooks. Run `bun test test/`, `bun test/acp-steer-paused-run.ts` against a throwaway install, and smoke-test it before updating the live launcher.

## Piped input on Apple Silicon

The stock macOS arm64 addons for omp 19.9.0 and 19.9.2 can hang when a shell pipes input to Bun. The compiler checks for [the piped input fix](https://github.com/can1357/oh-my-pi/pull/24806) by native package version and platform.

- For 19.9.0 the compiler can download the patched addon and verify its SHA-256.
- For 19.9.2 the native API changed. Use a matching patched addon in `~/.cache/omp-t3/<sha256>.node`. The `19.9.2 darwin-arm64` entry in [t3-natives.ts](t3-natives.ts) gives the required digest. This version has no automatic download. Renaming the older binary cannot make it compatible.

If the 19.9.2 file is missing, the compiler probes the stock addon and warns on failure. A digest mismatch or a failed probe of the patched file stops compilation. The installer can still fall back to source. Check the installer output for warnings before relying on piped input. A successful `--version` check alone cannot detect this hang.

## Limits

- T3 child threads are not omp jobs, so the status line, `wait` and `proc://` do not list them. T3's subagent view does.
- A T3 child is a full omp session. It can start subagents of its own even where omp's native depth limit (`task.maxRecursionDepth`, an agent without `spawns`) would stop a native child.
- A child gets one model. When T3 refuses to start it on the first model candidate, the next one is tried; once it runs, omp's in-session model fallback is the child's own.
- ACP does not carry omp's terminal UI: no status line, charts or diagrams, no `out://` or `cfg://` URLs, no `/btw` or plan mode, and no tmux or Herdr panes.
- ACP sessions skip the MCP servers configured under `~/.omp`. omp 19.4.3 and later can load named ones back with `mcp.acpServers` in `config.yml`.

## License

MIT, like omp. `t3-backend.ts` and the patch are derived from omp's source.
