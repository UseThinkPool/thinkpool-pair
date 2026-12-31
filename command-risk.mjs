// Which shell commands get the red, deny-first permission card. One list for every
// runtime: Claude, Hermes and Antigravity through classifyRisk, Codex directly.
//
// This only picks the card. It is not a security boundary: anything it misses still
// asks, on the ordinary card. catastrophic-command-guard.mjs is the hard block.
//
// Every span is bounded, so a padded command cannot make matching slow.

// The rest of one simple command: stops at ; & | and newline.
const REST = '[^;&|\\n]{0,2000}?'
// `git`, then any global options before the subcommand (git -C dir -c a=b push).
const GIT = '\\bgit(?:\\s+(?:-[cC]\\s+\\S+|-(?![cC]\\s)\\S+)){0,20}\\s+'
const END = '(?=\\s|$|[;&|)])'

const DESTRUCTIVE = [
  // Any `rm`/`rmdir` with an argument: a bare `rm NOTES.md` deletes for good too.
  /\brm\s+\S|\brmdir\s+\S|\bdrop\s+(table|database)\b|\b(mkfs|dd)\b|\bsudo\b|>\s*\/dev\/|\bchmod\s+-R|\bchown\s+-R|\bkillall\b|\btruncate\b/i,
  // Force push wherever the flag sits, plus the forms that delete or overwrite a remote ref.
  new RegExp(`${GIT}push\\b${REST}\\s(?:-[a-zA-Z]*[fd][a-zA-Z]*${END}|--(?:force|delete|mirror|prune)|["']?\\+\\S|["']?:[^\\s:])`),
  new RegExp(`${GIT}reset\\b${REST}\\s--hard\\b`),
  new RegExp(`${GIT}clean\\b${REST}\\s-(?:[a-zA-Z]*f|-force\\b)`),
  // `branch -d` refuses to lose unmerged work, so only the forced form counts.
  new RegExp(`${GIT}branch\\b${REST}\\s(?:-[a-zA-Z]*D|-[a-zA-Z]*d[a-zA-Z]*f|--delete\\s+(?:--force|-f)|-d\\s+(?:--force|-f)|(?:--force|-f)\\s+(?:--delete|-d))`),
  // Throwing away uncommitted or stashed work.
  new RegExp(`${GIT}checkout\\b${REST}\\s(?:--\\s+\\S|\\.${END}|-f${END}|--force\\b)`),
  new RegExp(`${GIT}restore\\b(?!${REST}\\s(?:--staged|-S)\\b)\\s+\\S`),
  new RegExp(`${GIT}stash\\s+(?:drop|clear)\\b`),
  new RegExp(`\\bfind\\b${REST}\\s-delete\\b`),
  new RegExp(`\\bxargs\\b${REST}\\s(?:\\S*/)?rm\\b`),
  // Running a script straight off the network. A bare interpreter reads its program
  // from the pipe; `| python3 -m json.tool` only reads data.
  /\b(?:curl|wget)\b[^;\n]{0,2000}?\|\s*(?:sudo\s+|env\s+)?(?:\S{0,200}\/)?(?:(?:ba|z|da|k)?sh\b|(?:python[\d.]*|node|perl|ruby)\s*(?:-\s*)?(?=$|[;&|\n]))/,
  /(?:\b(?:ba|z|da|k)?sh|\beval|\bsource|(?:^|[;&|\n]\s*)\.)\s[^;\n]{0,200}?(?:<\(|\$\(|`)\s*(?:curl|wget)\b/,
]

export function isDestructiveCommand(command) {
  // Join continued lines and drop `2>&1`, so neither hides the rest of a command.
  const text = String(command || '').replace(/\\\r?\n/g, ' ').replace(/\d?>&\d/g, ' ')
  return DESTRUCTIVE.some((pattern) => pattern.test(text))
}
