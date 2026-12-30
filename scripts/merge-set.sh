#!/usr/bin/env bash
# Merges pull requests that go in together, in the order given (producer first), and stops at the first refusal. Its
# exit code is the result: 0 all merged, 1 refused (what was merged before it stays merged), 2 usage.
#
#   merge-set.sh <owner/repo>#<pr>@<reviewed sha>... [--combined <owner/repo>#<pr>:<job>]
#
# 1. The project config is read, and every head is the reviewed one, else nothing happens. A short sha is taken as the
#    full head read here, once.
# 2. --combined: reruns that job of that pull request, which checks the set together, and needs it green with a log that
#    names, for every other pull request given, its repository and on the same line the head given (or a merge commit
#    whose second parent it is).
# 3. The job the project config's `refresh_job:` names is rerun wherever it is not green, on the newest run of each
#    workflow only. Never a whole run.
# 4. Each pull request is merged through gate.sh. After a repository that `release_after_merge:` names, it waits for the
#    release asset: comma-separated `<owner/repo glob>=<tag, {sha} being the merge commit>:<asset>`.
set -u
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
poll="${BATON_MERGE_POLL:-10}"
tries="${BATON_MERGE_TRIES:-180}"

usage() { echo "usage: merge-set.sh <owner/repo>#<pr>@<reviewed sha>... [--combined <owner/repo>#<pr>:<job>]" >&2; exit 2; }
stop() { echo "STOP: $*" >&2; exit 1; }
# Sets repo, pr and sha from a spec.
part() { repo="${1%%#*}"; pr="${1#*#}"; sha="${pr#*@}"; pr="${pr%@*}"; }

specs=(); combined=""
while [ $# -gt 0 ]; do
  case "$1" in
    --combined)
      combined="${2:-}"
      [[ "$combined" =~ ^[^/#@:]+/[^/#@:]+#[0-9]+:.+$ ]] || usage
      shift ;;
    *)
      [[ "$1" =~ ^[^/#@:]+/[^/#@:]+#[0-9]+@[0-9a-f]{7,40}$ ]] || usage
      specs+=("$1") ;;
  esac
  shift
done
[ ${#specs[@]} -gt 0 ] || usage

# The full head of $repo#$pr, which must start with $sha; sets head and state.
reviewed() {
  read -r head state <<<"$(gh pr view "$pr" -R "$repo" --json headRefOid,state -q '"\(.headRefOid) \(.state)"')"
  [ -n "${head:-}" ] || stop "cannot read $repo#$pr"
  case "$head" in "$sha"*) ;; *) stop "$repo#$pr head $head is not the reviewed $sha" ;; esac
  [ "$state" != "CLOSED" ] || stop "$repo#$pr is closed"
}

# An absent key is none; a config that cannot be read is not.
setting() { node "$here/config.mjs" "$1" || stop "cannot read $1 from the project config"; }
refresh_job="$(setting refresh_job)" || exit 1
release="$(setting release_after_merge)" || exit 1

heads=()
for spec in "${specs[@]}"; do part "$spec"; reviewed; heads+=("$head"); done

# job_of <repo> <run> <name> prints "<job id> <conclusion>".
job_of() { gh api "repos/$1/actions/runs/$2/jobs?per_page=100" -q ".jobs[]|select(.name==\"$3\")|\"\(.id) \(.conclusion)\"" | head -n 1; }
# wait_run <repo> <run> <attempt>: until that attempt of the run, or a later one, has completed.
wait_run() {
  local i attempt status
  for i in $(seq 1 "$tries"); do
    read -r attempt status <<<"$(gh api "repos/$1/actions/runs/$2" -q '"\(.run_attempt) \(.status)"')"
    [ "${attempt:-0}" -ge "$3" ] && [ "${status:-}" = completed ] && return 0
    sleep "$poll"
  done
  return 1
}
# rerun_job <repo> <run> <job id>: that one job again, and waits for it.
rerun_job() {
  local before
  before="$(gh api "repos/$1/actions/runs/$2" -q '"\(.run_attempt) \(.status)"')"; before="${before%% *}"
  # Without it an older attempt's green would be read as the rerun's.
  [[ "$before" =~ ^[0-9]+$ ]] || { echo "cannot read run $2's attempt: not rerun" >&2; return 1; }
  gh run rerun -R "$1" --job "$3" >/dev/null || return 1
  wait_run "$1" "$2" $(( before + 1 ))
}

if [ -n "$combined" ]; then
  crepo="${combined%%#*}"; rest="${combined#*#}"; cpr="${rest%%:*}"; job="${rest#*:}"
  link="$(gh pr checks "$cpr" -R "$crepo" --json name,link -q ".[]|select(.name==\"$job\")|.link" | head -n 1)"
  [[ "$link" =~ /runs/([0-9]+)/job/([0-9]+) ]] || stop "$crepo#$cpr has no job $job"
  run="${BASH_REMATCH[1]}"; jid="${BASH_REMATCH[2]}"
  wait_run "$crepo" "$run" 1 || stop "$job's run $run did not finish"
  rerun_job "$crepo" "$run" "$jid" || stop "$job could not be rerun, or did not finish"
  read -r jid conclusion <<<"$(job_of "$crepo" "$run" "$job")"
  [ "${conclusion:-}" = success ] || stop "$job is ${conclusion:-missing} on $crepo#$cpr"
  log="$(gh run view -R "$crepo" --job "$jid" --log)" || stop "cannot read $job's log"
  for i in "${!specs[@]}"; do
    part "${specs[$i]}"; head="${heads[$i]}"
    [ "$repo#$pr" = "$crepo#$cpr" ] && continue
    name="${repo##*/}"
    ran="$(grep -E "(^|[^A-Za-z0-9_.-])${name//./\\.}(\$|[^A-Za-z0-9_.-])" <<<"$log" | grep -oE '[0-9a-f]{40}' | sort -u)"
    hit=""
    for c in $ran; do
      if [ "$c" = "$head" ] || [ "$(gh api "repos/$repo/commits/$c" -q '.parents[1].sha // empty' 2>/dev/null)" = "$head" ]; then hit=1; break; fi
    done
    [ -n "$hit" ] || stop "$job did not run on $repo#$pr at $head (its log names for $name: ${ran:-no commit})"
  done
  echo "$job passed on every head given"
fi

echo "from the project config: refresh_job ${refresh_job:-none}, release_after_merge ${release:-none}"

# One pull request's reruns, one at a time: two at once on one head cancel each other.
refresh() {
  local run jid conclusion
  for run in $(gh api "repos/$repo/actions/runs?head_sha=$1&per_page=100" -q '.workflow_runs|group_by(.workflow_id)|map(max_by(.run_number).id)|.[]'); do
    read -r jid conclusion <<<"$(job_of "$repo" "$run" "$refresh_job")"
    [ -n "${jid:-}" ] && [ "$conclusion" != success ] || continue
    wait_run "$repo" "$run" 1
    read -r jid conclusion <<<"$(job_of "$repo" "$run" "$refresh_job")"
    [ "$conclusion" != success ] || continue
    rerun_job "$repo" "$run" "$jid" || { echo "$repo#$pr: $refresh_job could not be rerun, or did not finish"; continue; }
    read -r jid conclusion <<<"$(job_of "$repo" "$run" "$refresh_job")"
    echo "$repo#$pr: $refresh_job rerun, $conclusion"
  done
}
if [ -n "$refresh_job" ]; then
  for i in "${!specs[@]}"; do part "${specs[$i]}"; refresh "${heads[$i]}" & done
  wait
fi

# Waits for the asset each `release_after_merge` entry matching $repo names.
await_release() {
  local entry entries rest tag asset merged i found
  IFS=', ' read -r -a entries <<<"$release"
  for entry in ${entries[@]+"${entries[@]}"}; do
    [[ "$repo" == ${entry%%=*} ]] || continue
    rest="${entry#*=}"; tag="${rest%:*}"; asset="${rest##*:}"
    merged="$(gh pr view "$pr" -R "$repo" --json mergeCommit -q .mergeCommit.oid)"
    [[ "$merged" =~ ^[0-9a-f]{40}$ ]] || stop "cannot read $repo#$pr's merge commit"
    tag="${tag//\{sha\}/$merged}"; found=""
    for i in $(seq 1 "$tries"); do
      if gh release view "$tag" -R "$repo" --json assets -q '.assets[].name' 2>/dev/null | grep -qxF "$asset"; then found=1; break; fi
      sleep "$poll"
    done
    [ -n "$found" ] || stop "$repo has no $asset in release $tag"
    echo "$repo: release $tag holds $asset"
  done
}

for i in "${!specs[@]}"; do
  part "${specs[$i]}"; sha="${heads[$i]}"
  reviewed
  bash "$here/gate.sh" "$repo" "$pr" --merge --head "$sha" || stop "the gate refused $repo#$pr"
  state="$(gh pr view "$pr" -R "$repo" --json state -q .state)" && [ -n "$state" ] || stop "the gate passed $repo#$pr, but its state could not be read"
  [ "$state" = MERGED ] || stop "$repo#$pr is not merged"
  await_release
done
echo "SET MERGED"
