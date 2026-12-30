// Services restart the bridge only after a non-zero exit (service.mjs), so an update
// restart must not look like a deliberate stop. 75 is the conventional "try again".
export const UPDATE_RESTART_EXIT_CODE = 75

// A bridge started by hand around one command ends with that command. It keeps running
// while agents are still working, and a tab opened from the browser never ends it.
export function stopsBridgeOnTermExit({ attached = false, headless = false, terminals = 0, agents = 0 } = {}) {
  return attached && !headless && terminals === 0 && agents === 0
}
