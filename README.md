# omp-t3

A small layer on top of [omp](https://github.com/can1357/oh-my-pi) for people who run omp inside [T3 Code](https://github.com/pingdotgg/t3code) as an ACP agent. It changes two things:

1. omp's `task` subagents start as T3 child threads. You can open, steer and resume each child from the T3 desktop, web or phone app, and children outlive the parent's turn.
2. omp resumes on its own when a background job finishes after its turn ended (an async `bash` job, an `eval` agent, an advisor note). Stock omp keeps that result until your next message when it runs over ACP.

omp in a terminal is not affected. The layer only acts when the `OMP_TASK_BACKEND=t3` environment variable is set, and only the launcher this repo installs sets it.

## Files

| File | What it is |
|---|---|
| `t3-backend.ts` | The subagent backend. Copied into omp as `src/task/t3-backend.ts`. |
| `omp-t3.patch` | About 15 changed lines in `src/task/index.ts` and `src/modes/acp/acp-agent.ts`. |
| `omp-t3-update` | Installs omp from npm at a given version, applies the patch, copies the backend, checks that it starts, and writes the launcher. |

## Install

You need Bun, `patch`, and T3 Code with its MCP tools enabled for agents (the default).

```sh
git clone https://github.com/safzanpirani/omp-t3 ~/omp-t3
~/omp-t3/omp-t3-update                   # same version as the omp on your PATH
~/omp-t3/omp-t3-update --version 19.4.9  # or a specific one
```

This creates `~/.local/opt/omp-t3/<version>`, points `~/.local/opt/omp-t3/current` at it, and writes `~/.local/bin/omp-t3`. Set `OMP_T3_ROOT` to install somewhere else.

Then add omp to T3 as a local ACP agent: Settings, Providers, add an ACP agent with the command `~/.local/bin/omp-t3` and the arguments `acp --model <provider/model>`. In `~/.t3/userdata/settings.json` that is a provider instance with `"driver": "acpRegistry"`, `"source": "local"`, `"commandPath"` and `"commandArgs"`.

omp reads its usual config (`~/.omp/agent/config.yml`, `models.yml`, `AGENTS.md`, extensions, skills), so threads behave like your terminal omp.

## How subagents work

When omp calls `task` inside a T3 thread, `t3-backend.ts` calls T3's `delegate_task` MCP tool once per spawn with `mode: "async"` and returns right away with each child's T3 link and task id. T3 then:

- wakes the parent thread when a child finishes, with the child's result;
- wakes it when a child asks a question, so the parent or you can answer;
- stops the children when you stop the parent.

The result text tells the model that the children are not omp jobs, so it should not call omp's `wait` tool for them.

How a spawn maps to `delegate_task`:

- Provider instance `acpRegistry_omp`, so each child is an omp thread. Set `OMP_T3_TASK_PROVIDER` if your T3 provider instance has another id.
- Model: the call's model, else `task.agentModelOverrides`, else the agent file's first concrete model, else T3's default for that provider. A `:high` suffix or the call's `effort` becomes the child's thinking option. T3 rejects models that are not in its catalog, so add every model your agent files name to the provider's custom models in T3.
- Brief: the agent's own prompt when it differs from omp's generic task agent, then the call's `context`, `task` (or numbered `steps`) and `solutionSpace`.
- Role: `review` for agents whose name contains "review", `research` for read-only agents, `scout` and `explore`, otherwise `general`. T3 cannot enforce omp's per-agent tool list, so a read-only agent relies on its own prompt.
- `isolated: true` becomes T3's `worktree` isolation.

Some spawns stay with omp's own in-process subagents: agents that return structured output, calls that pass their own tools, and agents that declare `blocking: true`. `agent()` and `workpool` inside `eval` also stay in-process.

## How the self-wake works

Over ACP, omp defers any turn it would start after the client's prompt has settled, because most ACP clients cannot show it. T3 can show such turns, but its ACP driver only turns that on for a few agents that it recognizes by the `agentInfo.name` they report. The patch makes omp report `hermes-agent` when `OMP_TASK_BACKEND=t3` is set, and stops deferring those turns unless a cancel is pending. In T3's driver that name only enables post-settle continuation and background-work handling. If a T3 release changes the check, look for `enablePostSettleContinuation` in T3's server bundle.

## After an omp release

Run `omp-t3-update` again. New T3 threads use the new build; threads already running keep their process until it restarts.

If it exits with code 2, the patch no longer applies. Its four hunks are short: an import and a call to `runTaskViaT3` in `TaskTool.#dispatch` right after the policy preflight, a `t3BackendActive` check at the top of the speculative launch `open`, and the two changes in `acp-agent.ts` (`agentInfo.name` and `deferAgentInitiatedTurns`). Re-apply them to the new source and regenerate the patch with `diff -u`.

## Limits

- T3 child threads are not omp jobs, so the status line, `wait` and `proc://` do not list them. T3's subagent view does.
- ACP does not carry omp's terminal UI: no status line, charts or diagrams, no `out://` or `cfg://` URLs, no `/btw` or plan mode, and no tmux or Herdr panes.
- ACP sessions skip the MCP servers configured under `~/.omp`. omp 19.4.3 and later can load named ones back with `mcp.acpServers` in `config.yml`.

## License

MIT, like omp. `t3-backend.ts` and the patch are derived from omp's source.
