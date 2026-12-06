import type { EngineInterface } from 'claude-code'

import { isNewer, pluginJsonUrl, repoOf } from './versions'

// ---- the update button's check -------------------------------------------
// The CLI knows what is installed and, for the folder a folder-install reads,
// what version sits there: `folderVersion` newer than `version` is a version
// waiting to be taken. The check runs behind a draw, throttled, and never per
// piece of the stream.
const CHECK_EVERY_MS = 15 * 60_000
const CHECK_TIMEOUT_MS = 20_000
let lastCheckAt: number | null = null
let isChecking = false

// A check that never answers (a fetch or a CLI call stuck) must not leave
// `isChecking` set forever, which would stop every later check.
async function within<T>($: EngineInterface, work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: { cancel: () => void } | undefined
  const timeout = new Promise<undefined>(resolve => {
    timer = $.clock.after(ms, () => resolve(undefined)) as unknown as { cancel: () => void }
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    timer?.cancel()
  }
}

// The directory holding known_marketplaces.json, found by climbing out of the
// installed copy (`.../.claude/plugins/cache/<market>/<plugin>/<version>`).
async function pluginsDirectory($: EngineInterface): Promise<string | null> {
  const sep = $.plugin.root.includes('\\') ? '\\' : '/'
  let dir = $.plugin.root

  for (let i = 0; i < 6; i += 1) {
    const cut = dir.lastIndexOf(sep)

    if (cut <= 0) {
      return null
    }

    dir = dir.slice(0, cut)

    if (await $.fs.exists(`${dir}${sep}known_marketplaces.json`)) {
      return dir
    }
  }

  return null
}

// A marketplace install keeps no copy of the folder the version would come
// from, so the repository recorded for its marketplace is asked directly.
async function remoteVersion(
  $: EngineInterface,
  marketplace: string,
  installed: string,
): Promise<string | null> {
  const dir = await pluginsDirectory($)

  if (dir === null) {
    return null
  }

  const sep = dir.includes('\\') ? '\\' : '/'
  const known: unknown = JSON.parse(await $.fs.read(`${dir}${sep}known_marketplaces.json`))

  if (known === null || typeof known !== 'object') {
    return null
  }

  const entry = (known as Record<string, unknown>)[marketplace]
  const source = entry !== null && typeof entry === 'object'
    ? (entry as { source?: unknown }).source
    : null
  const repo = repoOf(source)

  if (repo === null) {
    return null
  }

  const response = await $.http.fetch(pluginJsonUrl(repo))

  if (!response.ok) {
    return null
  }

  const remote: unknown = JSON.parse(response.text)

  if (remote === null || typeof remote !== 'object') {
    return null
  }

  const version = (remote as { version?: unknown }).version

  return typeof version === 'string' && isNewer(version, installed) ? version : null
}

async function newerVersion($: EngineInterface): Promise<string | null> {
  const result = await $.process.run(
    ['claude', 'plugin', 'list', '--json'],
    { timeoutMs: 30_000 },
  )

  if (result.exitCode !== 0) {
    return null
  }

  const rows: unknown = JSON.parse(result.stdout)

  if (!Array.isArray(rows)) {
    return null
  }

  const prefix = `${$.plugin.name}@`

  for (const raw of rows) {
    if (raw === null || typeof raw !== 'object') {
      continue
    }

    const row = raw as { id?: unknown; version?: unknown; folderVersion?: unknown }

    if (typeof row.id !== 'string' || !row.id.startsWith(prefix)) {
      continue
    }

    const installed = typeof row.version === 'string' ? row.version : null
    const onDisk = typeof row.folderVersion === 'string' ? row.folderVersion : null

    if (installed === null) {
      return null
    }

    // The id names the marketplace too, so the button's own `plugin update`
    // cannot land on another marketplace's copy of the same name.
    updateTarget = row.id

    if (onDisk !== null) {
      // An older folder is a downgrade, not an update waiting to be taken.
      return isNewer(onDisk, installed) ? onDisk : null
    }

    return await remoteVersion($, row.id.slice(prefix.length), installed)
  }

  return null
}

// The `name@marketplace` id the last check found this plugin under, for the
// button's own update command.
let updateTarget: string | null = null

/** The id `claude plugin update` should be given, or null before a check has found one. */
export function updateTargetId(): string | null {
  return updateTarget
}

// After an update, the next ask should not wait out the throttle.
export function resetUpdateCheck(): void {
  lastCheckAt = null
}

/**
 * The version a check found: a string when newer, `null` when not, and
 * `undefined` when the check was throttled, stuck or failed — the caller
 * keeps the answer it already has in that case.
 */
export async function checkForUpdate($: EngineInterface): Promise<string | null | undefined> {
  const now = await $.clock.now()

  if (isChecking || (lastCheckAt !== null && now - lastCheckAt < CHECK_EVERY_MS)) {
    return undefined
  }

  isChecking = true
  lastCheckAt = now

  try {
    // No answer in time is not "no newer version": keep the last answer.
    return await within($, newerVersion($), CHECK_TIMEOUT_MS)
  } catch {
    // A check that cannot run leaves the last answer.
    return undefined
  } finally {
    isChecking = false
  }
}
