export const EXACT_RUNTIME_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

export function runtimeDependencySpecs(pkg) {
  return { ...(pkg?.dependencies || {}), ...(pkg?.optionalDependencies || {}) }
}

export function exactRuntimeDependencyViolations(pkg) {
  return Object.entries(runtimeDependencySpecs(pkg))
    .filter(([, spec]) => !EXACT_RUNTIME_VERSION.test(String(spec)))
    .map(([name, spec]) => `${name}@${spec}`)
}

export function assertExactRuntimeDependencies(pkg) {
  const invalid = exactRuntimeDependencyViolations(pkg)
  if (invalid.length) throw new Error(`runtime dependencies must use exact versions: ${invalid.join(', ')}`)
}
