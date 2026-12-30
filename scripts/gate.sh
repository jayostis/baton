#!/usr/bin/env bash
# The merge gate for one PR, checked rather than taken from a report:
# head, merge state, every check on the current head, unresolved review threads.
#   gate.sh <owner/repo> <pr> [--merge [--wait-main]] [--head <full sha>] [--allow <check name>]...
# Prints the verdict; with --merge, merges (merge commit) only when the gate passes. Never bypasses a BLOCKED,
# UNKNOWN or BEHIND PR. --allow names a check (by name prefix) that may be red; use it only for a check another repo's PR
# turns green, which the PR body names. Any check not named must succeed or be skipped.
# --head refuses, exit 1, when the PR's head is another. The merge takes only the head the gate judged
# (--match-head-commit), so one pushed while it was judging is refused by GitHub.
# It names the jobs the PR never ran because they run on the base branch only (scripts/main-only.mjs, from the
# workflows at the PR's head). After a merge it prints the wait-ci.sh line for the base's new head, names any main clone
# beside this one that is off its default branch and fast-forwards the merged repo's clone (scripts/clones.mjs). With
# --wait-main and such jobs, it waits on the new head itself: exit 3 when it is red, the merge done.
# A merge into a branch other than the default closes the issues the body closes, which GitHub does not. After a merge
# it also removes the merged branch's worktrees from the repo's clone (clean ones at or behind the merged head, never
# --force), one line each, and deletes the local branch if fully merged (clones.mjs --merged).
set -u
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$here/lib/events.sh"
repo=${1:-}; pr=${2:-}
if [[ "$repo" != */* || -z "$pr" ]]; then echo "usage: gate.sh <owner/repo> <pr> [--merge [--wait-main]] [--head <full sha>] [--allow <check name>]..." >&2; exit 2; fi
shift 2
merge=""; waitmain=""; expect=""; allowed=()
while [ $# -gt 0 ]; do
  case "$1" in
    --merge) merge=1 ;;
    --wait-main) waitmain=1 ;;
    --head)
      expect=${2:-}
      [[ "$expect" =~ ^[0-9a-f]{40}$ ]] || { echo "--head needs a full 40-character sha" >&2; exit 2; }
      shift ;;
    --allow) allowed+=("${2:?--allow needs a check name}"); shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
owner=${repo%%/*}; name=${repo##*/}
# The head judged is the one --head names, when it names one.
judged() { [ -z "$expect" ] || [ "$1" = "$expect" ] || { echo "GATE DOES NOT PASS: $repo#$pr head ${1:-(unread)} is not $expect" >&2; exit 1; }; }
# A merged or closed PR reports its merge state as UNKNOWN forever; say so instead of waiting it out.
prstate=$(gh pr view "$pr" -R "$repo" --json state -q .state) || exit 1
if [ "$prstate" != "OPEN" ]; then
  echo "$repo#$pr is $prstate"
  [ "$prstate" = "MERGED" ] || exit 1
  [ -z "$expect" ] || judged "$(gh pr view "$pr" -R "$repo" --json headRefOid -q .headRefOid)"
  exit 0
fi
for _ in $(seq 1 12); do
  fields='headRefOid,mergeStateStatus,baseRefName,headRefName'
  read -r head state base headref <<<"$(gh pr view "$pr" -R "$repo" --json "$fields" \
    -q '"\(.headRefOid) \(.mergeStateStatus) \(.baseRefName) \(.headRefName)"')"
  # GitHub computes mergeability lazily; UNKNOWN right after a push or a base change is not a verdict.
  [ "$state" != "UNKNOWN" ] && break
  sleep 10
done
judged "$head"
# A call that failed says nothing of the checks; gh also exits 1 on a head that has none.
checkserr=$(mktemp)
bad=$(gh pr checks "$pr" -R "$repo" --json name,state -q '.[]|select(.state!="SUCCESS" and .state!="SKIPPED")|"\(.state)\t\(.name)"' 2>"$checkserr") \
  || grep -q '^no checks reported' "$checkserr" \
  || { echo "GATE DOES NOT PASS: cannot read $repo#$pr's checks: $(cat "$checkserr")" >&2; rm -f "$checkserr"; exit 1; }
rm -f "$checkserr"
pending=$(printf '%s\n' "$bad" | awk -F'\t' '$1=="PENDING"||$1=="QUEUED"||$1=="IN_PROGRESS"' )
unallowed=$(printf '%s\n' "$bad" | while IFS=$'\t' read -r st nm; do
  [ -z "$nm" ] && continue
  ok=""; for a in "${allowed[@]:-}"; do [ -n "$a" ] && [[ "$nm" == $a* ]] && ok=1; done
  [ -z "$ok" ] && printf '%s %s\n' "$st" "$nm"
done)
threads=$(gh api graphql -f query="{repository(owner:\"$owner\",name:\"$name\"){pullRequest(number:$pr){reviewThreads(first:100){nodes{isResolved}}}}}" -q '[.data.repository.pullRequest.reviewThreads.nodes[]|select(.isResolved|not)]|length')
wfdir=$(mktemp -d)
default=$(gh repo view "$repo" --json defaultBranchRef -q .defaultBranchRef.name 2>/dev/null)
for p in $(gh api "repos/$repo/contents/.github/workflows?ref=$head" -q '.[]|select(.type=="file")|.path' 2>/dev/null); do
  case "$p" in *.yml|*.yaml) gh api -H 'Accept: application/vnd.github.raw+json' "repos/$repo/contents/$p?ref=$head" > "$wfdir/${p##*/}" 2>/dev/null ;; esac
done
mainonly=$(node "$here/main-only.mjs" --base "$base" --default "${default:-$base}" "$wfdir"/*.y*ml 2>/dev/null)
rm -rf "$wfdir"
echo "$repo#$pr -> $base  head $head  state $state  unresolved threads $threads"
[ -n "$mainonly" ] && { echo "jobs this PR never ran (they run on $base only):"; printf '%s\n' "$mainonly"; }
[ -z "$(gh pr checks "$pr" -R "$repo" --json name -q '.[]|.name')" ] && echo "no checks on head"
[ -n "$bad" ] && { echo "checks not passing:"; printf '%s\n' "$bad"; }
[ ${#allowed[@]} -gt 0 ] && echo "allowed red: ${allowed[*]}"
okstate=""; [ "$state" = "CLEAN" ] && okstate=1
# With allowed red checks GitHub reports UNSTABLE; that is the expected state, never BLOCKED or BEHIND.
[ ${#allowed[@]} -gt 0 ] && [ "$state" = "UNSTABLE" ] && okstate=1
if [ -n "$okstate" ] && [ -z "$pending" ] && [ -z "$unallowed" ] && [ "$threads" = "0" ]; then
  echo "GATE PASSES"
  if [ -n "$merge" ]; then
    # A failed merge is not a merged one: gh's own message is on stderr, and the exit code says so.
    gh pr merge "$pr" -R "$repo" --merge --match-head-commit "$head" || { echo "MERGE FAILED: gh pr merge exited non-zero for $repo#$pr" >&2; exit 1; }
    echo "merged"
    ev merge repo="$repo" pr="$pr" head="$head"
    sha=$(gh pr view "$pr" -R "$repo" --json mergeCommit -q .mergeCommit.oid 2>/dev/null)
    echo "$base's new head: bash $here/wait-ci.sh $repo --commit ${sha:-<sha>}"
    # GitHub closes a body's "Closes #n" only on a merge into the default branch: close the rest here.
    if [ -n "$default" ] && [ "$base" != "$default" ]; then
      url="https://github.com/$repo/pull/$pr"
      gh pr view "$pr" -R "$repo" --json body -q .body | node "$here/closes.mjs" "$repo" | while read -r irepo inum; do
        [ "$(gh issue view "$inum" -R "$irepo" --json state -q .state 2>/dev/null)" = "OPEN" ] || continue
        gh issue close "$inum" -R "$irepo" -c "Done on $base: $url" >/dev/null && echo "closed $irepo#$inum"
      done
    fi
    node "$here/clones.mjs" --pull "$repo"
    # The merged PR's worktrees go with it, when clean and at or behind the merged head; the local branch when fully
    # merged.
    [ -n "$headref" ] && node "$here/clones.mjs" --merged "$repo" "$headref" "$head"
    if [ -n "$waitmain" ] && [ -n "$mainonly" ] && [ -n "$sha" ]; then
      bash "$here/wait-ci.sh" "$repo" --commit "$sha" || { echo "MAIN NOT PASSING: $base at $sha is red after the merge, on jobs this PR never ran"; exit 3; }
      echo "$base passed on $sha"
    fi
  fi
  exit 0
fi
echo "GATE DOES NOT PASS"
[ -n "$unallowed" ] && { echo "red and not allowed:"; printf '%s\n' "$unallowed"; }
exit 1
