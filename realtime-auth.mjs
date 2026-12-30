// Node 22's built-in WebSocket fires `error` but never `close` when the server refuses
// the connection or answers with a 502, and it stays CONNECTING. The Realtime client only
// schedules its next attempt on `close`, so one refused attempt during a server restart
// left the bridge disconnected until it restarted itself (2026-12-30: a 35 s reboot ended
// in a supervisor respawn that killed a running turn). Finish the close it never reports.
export function reconnectableWebSocket(Base = globalThis.WebSocket) {
  if (typeof Base !== 'function') return undefined
  return class ReconnectableWebSocket extends Base {
    #failed = false
    constructor(...args) {
      super(...args)
      let closed = false
      this.addEventListener('close', () => { closed = true })
      this.addEventListener('error', () => {
        // Newer Node versions deliver `close` right after `error`; let that one win.
        setTimeout(() => {
          if (closed || super.readyState !== 0) return
          this.#failed = true
          const event = new Event('close')
          Object.assign(event, { code: 1006, reason: '', wasClean: false })
          this.dispatchEvent(event)
        }, 0)
      })
    }

    get readyState() { return this.#failed ? 3 : super.readyState }
  }
}

// Drop the Realtime socket and open a new one. `connect()` is ignored while the old socket
// is still closing, so calling the two back to back left the client closed for good.
export async function recycleRealtime(client, { timeoutMs = 5000 } = {}) {
  const realtime = client?.realtime
  if (!realtime) return
  let timer
  try {
    await Promise.race([
      realtime.disconnect?.(),
      new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs) }),
    ])
  } catch { /* the connect below is what matters */ }
  clearTimeout(timer)
  try { realtime.connect?.() } catch { /* the caller's watchdog retries */ }
}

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

  const transport = reconnectableWebSocket()
  const client = createClient(supabaseUrl, anonKey, {
    accessToken: async () => (await getAccessToken()) || anonKey,
    realtime: { ...(transport ? { transport } : {}), ...realtime },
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
