/* Reconcile durable terminal rows after a bridge has restored its on-disk roster.

   A missing local session snapshot is not proof that a person closed the lane. Disk
   loss, pruning bugs, a damaged snapshot, or a partial restore can all produce the
   same observation. This boundary therefore reports own-host dormant rows but never
   deletes them. Only an explicit, capability-authorized close may reap durable room
   state. */

const outcome = (extra = {}) => ({ reaped: [], ...extra })

export async function reconcileTerminalRows ({
  room,
  hostId,
  liveIds = [],
  token,
  supabaseUrl,
  anonKey,
  shuttingDown = false,
  fetchImpl = fetch,
  onFailure,
} = {}) {
  if (shuttingDown) return outcome({ reason: 'shutdown' })
  if (!token) return outcome({ reason: 'anon' })
  if (!room) return outcome({ reason: 'no-room' })
  if (!hostId) return outcome({ reason: 'no-host-id' })

  const fail = (result) => {
    try { onFailure?.(result) } catch { /* observability cannot break restore */ }
    return outcome(result)
  }

  try {
    const query = `${supabaseUrl}/rest/v1/code_terminals?select=id,host_id` +
      `&session_code=eq.${encodeURIComponent(room)}` +
      `&host_id=eq.${encodeURIComponent(hostId)}`
    const response = await fetchImpl(query, {
      headers: { apikey: anonKey, Authorization: `Bearer ${token}` },
    })
    if (!response?.ok) {
      return fail({ reason: 'error', error: `list HTTP ${response?.status ?? 'unknown'}`, status: response?.status })
    }

    const rows = await response.json()
    const live = new Set(liveIds || [])
    const dormant = (Array.isArray(rows) ? rows : [])
      .filter((row) => row?.id && row.host_id === hostId && !live.has(row.id))
      .map((row) => row.id)
    return { reason: 'ok', reaped: [], dormant }
  } catch (error) {
    return fail({ reason: 'error', error: error?.message || String(error) })
  }
}
