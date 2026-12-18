import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { assertExactRuntimeDependencies, exactRuntimeDependencyViolations } from './runtime-dependency-contract.mjs'

test('bridge runtime dependencies are exact and the contract rejects ranges', () => {
  const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  assert.doesNotThrow(() => assertExactRuntimeDependencies(pkg))
  assert.deepEqual(
    exactRuntimeDependencyViolations({
      dependencies: { exact: '1.2.3', caret: '^1.2.3', latest: 'latest' },
      optionalDependencies: { beta: '1.2.0-beta.15', tilde: '~4.5.6' },
    }),
    ['caret@^1.2.3', 'latest@latest', 'tilde@~4.5.6'],
  )
})
