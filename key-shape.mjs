/* key-shape.mjs — classify a Supabase API key by its SHAPE, and decide whether
   it is safe to hand to a client.

   Deliberately dependency-free (not even node: builtins beyond Buffer) so it can
   be imported from BOTH sides of the tarball boundary: the published
   `thinkpool-pair` bridge and the Vercel serverless function api/config.js.

   Supabase runs two key generations side by side (see
   docs/specs/2026-07-10-supabase-key-migration.md §1a):

     legacy   a JWT — `eyJ…` — whose `role` payload claim is `anon` or `service_role`
     new      an opaque string — `sb_publishable_…` or `sb_secret_…`

   Exactly two of those four are client-safe. The other two bypass RLS. Nothing
   here VERIFIES a signature — that is Supabase's job, over the network, and we
   have no key material to verify with (§4: nothing in this repo verifies a JWT).
   We are reading a shape to answer one question: "could this possibly be a
   secret?" A false "yes" costs a fallback. A false "no" costs the database. */

/** @returns {'publishable'|'secret'|'anon-jwt'|'service-jwt'|'invalid'} */
export function classifyKey(key) {
  if (typeof key !== 'string') return 'invalid'
  const k = key.trim()
  if (!k) return 'invalid'

  // New-generation keys are self-describing. Check `secret` first: a prefix
  // test that fails open is exactly the bug this module exists to prevent.
  if (k.startsWith('sb_secret_')) return 'secret'
  if (k.startsWith('sb_publishable_')) return 'publishable'

  // Legacy keys are unsigned-to-us JWTs; the role lives in the payload.
  if (k.startsWith('eyJ')) {
    const parts = k.split('.')
    if (parts.length !== 3) return 'invalid'
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
      if (payload.role === 'anon') return 'anon-jwt'
      if (payload.role === 'service_role') return 'service-jwt'
      return 'invalid' // an unknown role is not a role we will trust
    } catch { return 'invalid' }
  }
  return 'invalid'
}

/** Only a publishable key or a legacy anon JWT may ever reach a client. */
export function isClientSafeKey(key) {
  const c = classifyKey(key)
  return c === 'publishable' || c === 'anon-jwt'
}
