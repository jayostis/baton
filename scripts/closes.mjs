// The issues a PR body closes: "Closes #12", "Fixes https://github.com/o/r/issues/3", "Resolves: #4", as GitHub reads
// them. GitHub closes them itself only when the PR merges into the default branch; gate.sh closes them otherwise.
//   node closes.mjs <owner/repo> < body   ->   one "<owner/repo> <number>" per line, each once

export function closes(body, repo) {
  const out = new Set()
  const re = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+(?:#(\d+)|https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+))/gi
  for (const m of body.matchAll(re)) out.add(m[1] ? `${repo} ${m[1]}` : `${m[2]} ${m[3]}`)
  return [...out]
}

if (process.argv[1]?.endsWith('closes.mjs')) {
  let body = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) body += chunk
  for (const line of closes(body, process.argv[2])) console.log(line)
}
