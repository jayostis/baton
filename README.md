# Baton

An issue spec to a reviewed PR, by deliberate handoff, and the way an epic of such issues is run cheaply. `deliver` never
merges. `epic` merges only through the project's own gate script, after the maintainer has said so in chat.

Each stage is blind to the one before it, and that is the whole design:

- the **tests** agent has not seen the intended implementation, so the tests cannot be shaped to fit it
- the **implement** agent did not write the tests, so it cannot quietly redefine *done*
- the **followup** agent did not write the code under review, so it cannot half-apply its own findings
- the **checklist** agent ticks nothing — every box is the maintainer's

A baton is the object that exists only to be handed over. Both of `deliver`'s exits are passes, never finishes:
`delivered <PR-URL>` hands over an unticked checklist, `blocked #N` hands over the issue with a label and an @mention.

## The skills

| skill | verbs | reach |
|---|---|---|
| `/baton:issue` | `review` · `create` · `groom` | reads, files, edits an issue |
| `/baton:pr` | `status` · `comments` · `review` · `followup` · `loop` · `ci` | reads, posts, pushes |
| `/baton:deliver` | *(none — takes an issue number)* | one issue through the pipeline, stopping before merge |
| `/baton:epic` | `<folder>` · `resume <folder or HANDOFF.md>` · `retro <folder>` | orchestrates an epic: plan, critical read, waves, ledger, gate, handoff, retro |
| `/baton:tdd` | *(none)* | red-green-refactor; two agents depend on it |

No verb is a default: a bare `/baton:pr <n>` or `/baton:issue <n>` runs its read-only verb and says the verb was missing.

## Install

Personal, every project, no marketplace:

```bash
git clone git@github.com:jayostis/baton.git ~/.claude/skills/baton
```

It loads on the next session as `baton@skills-dir`. Or, from the marketplace:

```bash
/plugin marketplace add jayostis/baton
/plugin install baton@baton
```

Development: `claude --plugin-dir ./baton`, then `/reload-plugins` after each edit. Tests: `node --test test/*.test.mjs`
(the directory form fails on Node 24). `claude plugin validate .` checks the manifest and `hooks/hooks.json`.

## Configuration

All keys are optional; the defaults work in a normal GitHub repo.

| key | default | what it does |
|---|---|---|
| `maintainer_handle` | — | Fallback @mention when a delivery blocks. Normally never reached (see below). |
| `escalation_label` | `needs-human` | Applied to the issue on a block. **Must already exist in the repo.** |
| `verify_command` | — | Pre-commit gate, run before pushing review fixes. Blank → agents report the targeted test run alone and say no gate ran. |
| `review_passes` | `2` | Review passes in `/baton:pr loop`: review, apply, review. `--passes n` overrides per run. |
| `project_config` | — | A file naming a project's epic tools and rules; see below. Blank → `.baton/project.md` in the repo. |

**Who gets the @mention** — first hit wins: an `Escalate to: @handle` line in the issue's Delivery block, every non-bot
assignee, the issue's author, `maintainer_handle`. A chain that yields nobody still blocks and says so.

## Project config

Baton carries no project's paths, rules or rulings. `/baton:epic` reads one markdown file, once: the `project_config` key
above, else `.baton/project.md` in the repository it runs in, and stops to ask if neither exists. Keep it under 120
lines. The briefs refer to its entries by these names; each is a command, a path or a short paragraph:

| entry | what it is |
|---|---|
| `run_folders` | the folder epics' run folders live in; a bare name (a name with no slash) means `<run_folders>/<name>`, and without it the skill asks. Never inside a session's temp space: `epic-mode.mjs on` refuses one under the OS temp folder or a `scratchpad` folder; `~/.baton/runs` is durable |
| `worktree`, `review_worktree` | tools that give a builder a worktree per step and a reviewer a standing one |
| `verify_command`, `test_targeted` | the pre-push gate, and how to run only the tests a change affects |
| `depends_on` | how PRs in different repos name each other, and the order they merge |
| `refresh_job` | the one CI job `merge-set.sh` reruns, where it is not green, before it merges a set; unset, it reruns none |
| `release_after_merge` | the release assets `merge-set.sh` waits for after a merge, comma-separated `<owner/repo glob>=<tag, {sha} being the merge commit>:<asset>`; unset, it waits for none |
| `stop_line` | the only conditions on which the orchestrator stops to ask |
| `rulings` | prior decisions (open to challenge), each with its reason: a step that finds one wrong says so with the source's text and does not build around it |
| `traps` | a folder of dated entries, each with the test that proves it, loaded by grep on a topic, never pasted |
| `probes` | per-repository probe lists for reviewers |
| `locks` | the lock primitive for Docker and timed runs |
| `machine` | a `## machine` section of `key: value` lines: `heavy_slots`, `heavy_agents`, `light_agents`, and `heavy_commands` (comma-separated patterns the time report counts as heavy; reporting only), and `disk_floor_gb` (default 20); each optional, defaulted from the machine's cpus and memory |
| `clean` | a `## clean` section: `temp_patterns:` (globs of Temp folder names `clean.mjs` may remove) and `keep:` (paths it never touches), both comma separated |

A project's own file lives in that project, never here.

## Running an epic

`/baton:epic` is an orchestrator that dispatches agents by a role table and spends tokens it can measure.

- **Role table**, `references/roles.json`: role, model, effort, token target, brief. Every dispatch names its model; the
  `Agent` hook refuses one that does not. Defaults: critical read Opus; builder Sonnet; review of new logic Opus, of a
  small diff Sonnet; fix always a fresh Sonnet at medium effort with at most ten findings; mechanical steps Haiku.
- **Gate and CI wait**, `scripts/gate.sh` and `scripts/wait-ci.sh`, both `<owner/repo>` and `gh` only. `gate.sh <owner/repo> <pr>
  [--merge [--wait-main]] [--head <full sha>] [--allow <check>]...` is the only merge path: it reads mergeability, checks on
  the head and threads itself, never bypasses BLOCKED, UNKNOWN or BEHIND, and merges only the head it judged (with
  `--head`, only that one). It names the jobs the PR never ran because they run on main only
  (`scripts/main-only.mjs` over the workflows at the PR's head); after a merge it prints the `wait-ci.sh --commit` line
  for the base's new head, names main clones beside the repo that are off their default branch and fast-forwards the
  merged repo's clone (`scripts/clones.mjs`) and removes the merged branch's worktrees from it (clean ones at or behind
  the merged head, never `--force`, one line each) and its local branch if fully merged; with `--wait-main` and
  main-only jobs it waits on the new head itself and exits 3 when it is red.
  `wait-ci.sh <owner/repo> <pr>|--commit <sha>` blocks until every run on the head finishes and exits 0 only when
  all passed or were skipped.
- **A set that merges together**, `scripts/merge-set.sh <owner/repo>#<pr>@<reviewed sha>... [--combined
  <owner/repo>#<pr>:<job>]`: refuses before doing anything when a head is not the reviewed one or the project config cannot be read; reruns only the job
  `refresh_job` names, on the newest run of each workflow; merges in the order given through `gate.sh`; waits for the
  asset `release_after_merge` names for a repository; stops at the first refusal. `--combined` first reruns the job that
  checks the set together, and needs it green with a log that names, for every other pull request given, its repository
  and on the same line the head given (or a merge commit whose second parent it is). Exit 0 all merged, 1 refused, 2
  usage.
- **Ledger**, `scripts/ledger.mjs`: reads the session transcripts, so it costs no tokens and needs no token. Per agent: turns,
  peak context, cache read and write, output, minutes, and **cost units**. Slices with `--since`, `--until`, `--wave`;
  totals per wave against a budget in `waves.json`; `--agent <id>` prints the line for a handback; `--self --waves <file>`
  prints the orchestrator's last context, whether to hand off at this wave boundary, the `handoff-decision` line for `run.md`, and, on a yes or with a `HANDOFF.md` beside `waves.json`, the `/baton:epic resume <absolute path>` line; `--handoffs <run.md> --next <session-dir>` reads those lines back against the next session; `--percentiles` gives each role's p90 by model; `--pace` gives rounds and minutes per step (the step id in an agent's description) and flags two rounds or a builder past twice the builders' median, which the orchestrator reads at every handback; `--all --clip` reads every
  session on the machine inside a window, for calibration; `--strict` exits 1 on an agent past the ceiling or a wave over budget.
- **Cost units** weight each token kind and each model; the weights in `roles.json` are list-price ratios, checked
  against the meter's dollars. The calibration from units to a percent of the week comes from the maintainer's usage
  meter and is reset at each retro; with none set, status lines show units.
- **Hooks**, `hooks/hooks.json`: `SendMessage` is refused to an agent that has handed back (a fresh agent is cheaper than
  resuming one; a message starting `RESUME-APPROVED:` passes); a message to a running agent always passes. In an
  epic only (`scripts/epic-mode.mjs on`, or `BATON_EPIC=1`), a general-purpose `Agent` call without a model is refused;
  agent types with their own definition, forks and baton's agents are never. `SubagentStop` appends the agent's ledger
  row to the run log. `BATON_CONTEXT_CEILING` and `BATON_REQUIRE_MODEL=0` adjust them. Also in an epic,
  `scripts/guard-hook.mjs` on `Bash` and `PowerShell` refuses a main clone moved off its default branch (by the working
  directory, `cd` or `git -C`, and `gh pr checkout`; restoring files passes, and the refusal names the worktree to use; a
  main clone is one with a remote `origin` outside the temp directory, and one whose git config sets `baton.homeBranch` may
  move to that branch), `git stash`, a forced push, a rebase, `gh` without `-R` (or `GH_REPO`), `gh pr merge` outside the
  gate, `npm ci` in a linked worktree whose `node_modules` is already linked and, on Windows, `sed -i` and a heredoc that
  `cat`, `tee`, `printf` or `echo` writes to a file; `BATON_GUARD=0` turns it off. `scripts/walk-hook.mjs` on `SubagentHandback`
  holds a walk's handback until it reports every numbered item of its input (`scripts/walk-check.mjs`).
- **The machine's limits**, in an epic only: an agent costs the machine what it runs, not by the head. Each role in
  `references/roles.json` is `local` heavy (builders, fixers, mechanical: they run tests and builds) or light (readers,
  reviewers; `defaultLocal` names the description keys the table lacks). One `PreToolUse` hook on `Agent`,
  `scripts/dispatch-hook.mjs`, refuses a dispatch that would pass `heavy_agents` or `light_agents`, naming the running
  agents. It keeps no state: the running agents are Claude Code's own `<session-dir>/subagents/agent-*.meta.json`, minus
  those marked `finished` and those whose transcript has not been written for 90 minutes. A fresh session starts with
  none; on a resume of the same session the agents a restart killed have no `finished`, so they count until their 90
  quiet minutes are up. One `sharpen:` agent passes the caps. Any error reading or parsing lets the dispatch through,
  with one line on stderr. `scripts/heavy.sh <command>` is a recommended helper, not enforced: bash, so a PowerShell
  user calls it through the Bash tool, with `timeout: 600000` because it waits for a free slot. It holds local suites to
  `heavy_slots` folders under the temp directory, runs the command in its own process group and kills the group on a
  signal before freeing the slot, reclaims a dead owner's slot, tells a waiter who holds each slot (command and start time,
  and again once one has been held 10 minutes, with one `heavy-long` event), and sizes pytest-xdist's `-n auto` to its share of the
  cpus. It reads the slot count from `BATON_HEAVY_SLOTS`, else from `baton-machine.json` in the temp directory, which the
  dispatch hook refreshes from the project config (the plugin's options are not in the Bash tool's environment), else from
  the machine; with none readable, one slot. The config `epic-mode.mjs on` was given comes before both, so the folder a
  call runs in does not change an epic's limits. `node scripts/machine.mjs` prints the limits. `BATON_MACHINE=0` turns the
  hook off and `heavy.sh` into a plain exec.
- **The disk**: the same hook refuses any dispatch when the drive holding the clones root has less than `disk_floor_gb`
  free (the `machine` section, default 20; decimals are fine, `0` turns the floor off, a negative or non-number falls
  back to 20 with a line on stderr), saying the free GB and the command to run: `node scripts/clean.mjs`, which lists,
  and with `--apply` removes, the worktrees of the clones whose branch is gone from the remote or merged into the
  default (clean, unlocked, untouched for 2 hours, HEAD on a remote branch) and the Temp folders matching the project
  config's `## clean` `temp_patterns` (globs, comma separated) that nothing has written in for 2 hours, never anything
  under `keep` and never Docker (`docker volume prune` deletes databases). The orchestrator runs it at each wave
  boundary. `BATON_DISK_FLOOR_GB` overrides the floor. A `SessionStart` hook, `scripts/session-pull.mjs`, fast-forwards
  the plugin's own folder when it is a repository of its own, on `main` and clean, within 5 s, and says nothing; it
  trusts `origin/main` of the plugin's own clone. `BATON_SESSION_PULL=0` turns it off. Baton's own tests make their Temp
  folders under one `baton-tmp-` parent per test file and remove it when the file ends; `BATON_TEST_KEEP=1` (test-only)
  leaves it.
- **Pace**, `references/pace.md`: sharpen from the first step, and mark time without becoming the slow part. In an epic the
  hooks and scripts that already run append events (`dispatch`, `launched`, `handback`, `heavy-wait`, `heavy-start`,
  `heavy-end`, `heavy-long`, `ci-wait-start`, `ci-wait-end`, `merge`, and `scripts/mark.mjs <label> [k=v...]` by hand) to
  `<session-dir>/baton-events.jsonl`, or for a script with no session id to `baton-heavy-events.jsonl` in the temp
  directory; `BATON_EVENTS=0` turns it off. `ledger.mjs <session-dir> --time` reads them with each agent's transcript
  (wall, tool and model time, tool time by kind, the longest calls): per step the wall clock to merge, heavy cpu and
  slot wait, CI wait, rounds by reason and the orchestrator's latency; per wave and for the epic, where the minutes
  went and the top three sinks. It is beside `--pace`, not in it. A fix agent's description carries its round's reason
  (`fix: w3 s07b words`: words, test, review, ci-red, flake, conflict, other), which `--pace` counts and flags when seen
  twice. `scripts/dispatch.mjs <role> "<step key>" "<subject>"` prints the description, model, effort and the prompt's five
  lines, each agent's own scratch folder (`<run folder>/out/<step>/<role>-<n>/`, the run folder being the one `epic-mode.mjs
  on <config> <run folder>` recorded, else the one the input file is in), the path of the handback block, and a
  reviewer's `review_worktree` call and slot from the project config. One agent whose description key is
  `sharpen:` runs past the caps. The dispatch hook also adds up to three lines of pace flags to a dispatch (the step is on
  a second or later round, a round reason seen twice with no `Sharpened` line in the run log since, an agent of the
  dispatched role past twice that role's median, slot waits over ten minutes in the wave); it warns, never blocks, and is
  silent when it cannot read the data.
- **Lessons**, `references/lessons.md`: one-line rules tagged by role, capped by a test, each ending `(no check: <why>)`.
  A repeated problem is fixed by a check (a hook, a script the loop calls, a test); a lesson is only for what none can
  enforce, and a lesson a check covers is deleted.
- **Retro**, `skills/epic/retro.md`: runs the ledger, compares with the project's `epics.csv`, reads the handback blocks and
  opens one PR to this repository. The maintainer merges it; nothing updates itself. `scripts/history.mjs` builds
  `epics.csv` rows from a spec of epics (attributing each session to the epic its transcript names most), which is also
  how epics that ran before the ledger can be backfilled approximately.

## What a project has to bring

- **The issue template.** [`references/agent-ready.yml`](references/agent-ready.yml) is the canonical copy and the thing
  `/baton:issue review` checks against; [`references/epic-step.yml`](references/epic-step.yml) is the lighter one for epic
  steps. A project needs its own copy under `.github/ISSUE_TEMPLATE/` for GitHub to render the form. Don't let them drift.
- **One label.** `needs-rework`, the maintainer's explicit stop. `/baton:deliver` blocks on it.
- **`gh`, authenticated, and a checkout of the repo that owns the PR.** `scripts/pr-review.mjs` checks both before it
  spawns anything. Everything in baton passes the repository explicitly or reads it from the checkout.
- **A Delivery block** on each issue naming the integration branch and the work branch. `deliver` never infers either.
- **For epics, the project config** above.

## Notes

`tdd` is here because two agents depend on it: the tests and implement agents both link to its outer/inner loop split.
