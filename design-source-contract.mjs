export const DESIGN_SOURCE_MAP_VERSION = 1
export const DESIGN_SOURCE_MAP_RELATIVE = '.thinkpool-design/source-map.json'
// Suffix of the copy preview_capture freezes in the lane outbox. Deliberately not
// .json: the outbox watcher and restore treat every .json there as a manifest.
export const DESIGN_SOURCE_MAP_FROZEN_SUFFIX = '--source-map.txt'
export const MAX_DESIGN_SOURCE_MAP_BYTES = 2 * 1024 * 1024
export const MAX_DESIGN_SOURCE_ENTRIES = 50_000
