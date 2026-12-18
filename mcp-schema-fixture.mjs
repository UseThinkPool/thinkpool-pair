// mcp-schema-fixture.mjs — the zod constructs the bridge's MCP tool schemas use,
// as runnable fixtures for the boot smoke (sdk-smoke.mjs) and the repo gate
// (mcp-schema-contract.test.mjs).
//
// WHY THIS EXISTS (2026-09-04 incident): agent SDK 0.3.252–0.3.259 drive zod v4's
// native recordProcessor with a conversion ctx that lacks `deferred`, so ANY
// z.record in a tool schema turned tools/list into JSON-RPC -32603
// "Cannot read properties of undefined (reading 'push')" — which killed every
// required-MCP codex lane at session init (lane cbe25da9). The bridge replaced its
// one z.record with z.object({}).catchall(z.unknown()) (parity-verified identical
// JSON schema). These fixtures keep that class of breakage VISIBLE: the smoke
// handshakes every construct the bridge actually uses through a real MCP client,
// so an SDK/zod combination that cannot convert one fails admission at boot with
// the construct named, instead of silently dead lanes.
//
// CONTRACT: bridge.mjs's zod construct inventory must stay a subset of these keys.
// mcp-schema-contract.test.mjs derives the inventory from source and fails the
// build when a construct appears there without a fixture here. z.record is BANNED
// outright — if the SDK ever fixes recordProcessor, lift the ban deliberately by
// adding a fixture AND removing the static ban in the same change.

import { z } from 'zod'

// Shapes mirror real bridge usage (chains included: .int/.min/.max/.uuid/.describe),
// so the conversion exercised here is the conversion production performs.
export const MCP_SCHEMA_FIXTURES = {
  array: () => z.array(z.string()).min(1),
  boolean: () => z.boolean(),
  enum: () => z.enum(['once', 'interval', 'daily']),
  literal: () => z.literal(15),
  number: () => z.number().int().min(1).max(100),
  object: () => z.object({ name: z.string().min(1).max(80) }),
  string: () => z.string().min(1).max(80).uuid().describe('fixture string'),
  union: () => z.union([z.literal(15), z.literal(30), z.literal(60)]),
  unknown: () => z.unknown(),
}

// The exact replacement for the incident's z.record(z.string(), z.unknown()):
// an object with arbitrary keys and unconstrained values. Both the old SDK's
// record form and this catchall form convert to an `object` with open
// additionalProperties — semantically identical on the wire.
export const MCP_SCHEMA_SENTINEL = () =>
  z.object({ items: z.array(z.object({}).catchall(z.unknown())).optional() }).strict()

// Registrations shared by the smoke and the test: one MCP tool per construct,
// each exposed BOTH as inputSchema and outputSchema (the incident crashed on an
// outputSchema; inputs take the same conversion path but are asserted anyway).
export function fixtureToolRegistrations() {
  return Object.entries(MCP_SCHEMA_FIXTURES).map(([name, make]) => ({
    name: `fixture_${name}`,
    description: `tools/list gate fixture for z.${name}`,
    inputSchema: z.object({ v: make().optional() }),
    outputSchema: z.object({ v: make() }),
  }))
}

export function sentinelToolRegistration() {
  return {
    name: 'sentinel_record_shape',
    description: '2026-09-04 incident shape: arbitrary-key object map (was z.record)',
    inputSchema: z.object({ operation: MCP_SCHEMA_FIXTURES.enum() }),
    outputSchema: MCP_SCHEMA_SENTINEL(),
  }
}
