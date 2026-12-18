// SDK checks protect agent-serving room processes only. Account/service commands
// remain available so an operator can inspect or repair a bad SDK installation.
export function requiresSdkAdmission(argv) {
  return Boolean(argv?.[0]) && argv[0] !== 'verify-sdk'
}

export function sdkSmokePassed(output) {
  return /^SMOKE:PASS:[^:\n]+(?:\n|$)/.test(String(output || ''))
}
