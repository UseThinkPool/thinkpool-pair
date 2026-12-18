// Canonical, cache-busting invocation for every command printed to people.
export const PAIR_CLI = 'npx thinkpool-pair@latest'

export function pairCli(...args) {
  return [PAIR_CLI, ...args.filter((arg) => arg !== undefined && arg !== null && String(arg).length > 0)]
    .map(String)
    .join(' ')
}
