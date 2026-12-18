// Keep private Realtime channels authenticated with the account supervisor's
// rotating owner token. Supabase Realtime 2.112+ treats an accessToken callback
// as the source of truth on every heartbeat, so a one-time setAuth(token) is not
// enough: the default Supabase Auth callback can later replace it with the anon
// key when this child process has no local Auth session.
export function createRoomSupabaseClient(createClient, {
  supabaseUrl,
  anonKey,
  getAccessToken,
  realtime = {},
}) {
  if (typeof createClient !== 'function') throw new TypeError('createClient must be a function')
  if (typeof getAccessToken !== 'function') throw new TypeError('getAccessToken must be a function')

  const client = createClient(supabaseUrl, anonKey, {
    accessToken: async () => (await getAccessToken()) || anonKey,
    realtime,
  })

  // This client has one auth authority: the rotating callback above. Recent
  // realtime-js versions mark setAuth(token) as permanent manual-token mode,
  // which stops heartbeat refreshes from consulting that callback. Supabase's
  // own constructor and our shared sync helper both pass an explicit token, so
  // keep this adapter callback-bound regardless of which caller initiates sync.
  const setAuthFromCallback = client?.realtime?.setAuth?.bind(client.realtime)
  if (setAuthFromCallback) client.realtime.setAuth = () => setAuthFromCallback()

  return client
}
