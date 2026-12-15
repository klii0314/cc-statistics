import type { EngineInterface } from 'claude-code'

import { joinPath, pluginsDirectory, samePath } from './paths'
import { isNewer, pluginJsonUrl, repoOf } from './versions'

// ---- the update button's check -------------------------------------------
// The CLI knows what is installed and, for the folder a folder-install reads,
// what version sits there: `folderVersion` newer than `version` is a version
// waiting to be taken. The check runs behind a draw, throttled, and never per
// piece of the stream.
const CHECK_EVERY_MS = 15 * 60_000
// A check that failed or timed out is retried sooner, without spawning on
// every turn.
const CHECK_RETRY_MS = 60_000
const CHECK_TIMEOUT_MS = 20_000
let nextCheckAt: number | null = null
let isChecking = false

// A check that never answers (a fetch or a CLI call stuck) must not leave
// `isChecking` set forever, which would stop every later check.
async function within<T>($: EngineInterface, work: Promise<T>, ms: number): Promise<T | undefined> {
  // Silence a rejection that arrives after the timeout has already won.
  void work.catch(() => undefined)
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

// A marketplace install keeps no copy of the folder the version would come
// from, so the repository recorded for its marketplace is asked directly.
async function remoteVersion(
  $: EngineInterface,
  marketplace: string,
  installed: string,
): Promise<string | null | undefined> {
  const dir = await pluginsDirectory($)

  if (dir === null) {
    return null
  }

  const known: unknown = JSON.parse(await $.fs.read(joinPath(dir, 'known_marketplaces.json')))

  if (known === null || typeof known !== 'object' || !Object.prototype.hasOwnProperty.call(known, marketplace)) {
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
    return undefined
  }

  const remote: unknown = JSON.parse(response.text)

  if (remote === null || typeof remote !== 'object') {
    return null
  }

  const version = (remote as { version?: unknown }).version

  return typeof version === 'string' && isNewer(version, installed) ? version : null
}

/** One `claude plugin list --json` row for this plugin, as far as it is read. */
export type ListedPlugin = {
  id: string
  version: string | null
  onDisk: string | null
  scope: string | null
  installPath: string | null
}

/**
 * The row for the copy this band runs from: the same plugin id can be
 * installed in several scopes, and the check must read and update the one
 * whose numbers the band is showing. The first valid row is the fallback when
 * the engine does not report install paths.
 */
export function preferred(listed: ListedPlugin[], root: string): ListedPlugin | null {
  let fallback: ListedPlugin | null = null

  for (const row of listed) {
    if (row.version === null) {
      continue
    }

    if (row.installPath !== null && samePath(row.installPath, root)) {
      return row
    }

    if (fallback === null) {
      fallback = row
    }
  }

  return fallback
}

function listedPlugins(rows: unknown[], prefix: string): ListedPlugin[] {
  const listed: ListedPlugin[] = []

  for (const raw of rows) {
    if (raw === null || typeof raw !== 'object') {
      continue
    }

    const row = raw as {
      id?: unknown
      version?: unknown
      folderVersion?: unknown
      scope?: unknown
      installPath?: unknown
    }

    if (typeof row.id !== 'string' || !row.id.startsWith(prefix)) {
      continue
    }

    listed.push({
      id: row.id,
      version: typeof row.version === 'string' ? row.version : null,
      onDisk: typeof row.folderVersion === 'string' ? row.folderVersion : null,
      scope: typeof row.scope === 'string' ? row.scope : null,
      installPath: typeof row.installPath === 'string' ? row.installPath : null,
    })
  }

  return listed
}

type Offer = { version: string; target: UpdateTarget }

async function newerVersion($: EngineInterface): Promise<Offer | null | undefined> {
  const result = await $.process.run(
    ['claude', 'plugin', 'list', '--json'],
    // End the CLI before the outer race gives up, so a timed-out check does
    // not leave a second `plugin list` process running.
    { timeoutMs: CHECK_TIMEOUT_MS - 1000 },
  )

  if (result.exitCode !== 0) {
    return undefined
  }

  const rows: unknown = JSON.parse(result.stdout)

  if (!Array.isArray(rows)) {
    return null
  }

  const prefix = `${$.plugin.name}@`
  const chosen = preferred(listedPlugins(rows, prefix), $.plugin.root)

  if (chosen === null || chosen.version === null) {
    return null
  }

  // The id names the marketplace too, so the button's own `plugin update`
  // cannot land on another marketplace's copy of the same name. The scope
  // keeps it off a different installation of that id.
  const version = chosen.onDisk === null
    ? await remoteVersion($, chosen.id.slice(prefix.length), chosen.version)
    : isNewer(chosen.onDisk, chosen.version) ? chosen.onDisk : null

  return typeof version === 'string'
    ? { version, target: { id: chosen.id, scope: chosen.scope } }
    : version
}

export type UpdateTarget = {
  /** The `name@marketplace` id the last check found this plugin under. */
  id: string
  /** The installation the id names, when the CLI reported it. */
  scope: string | null
}

// What the last check found, for the button's own update command.
let updateTargetValue: UpdateTarget | null = null

/** The target `claude plugin update` should be given, or null before a check. */
export function updateTarget(): UpdateTarget | null {
  return updateTargetValue
}

// After an update, the next ask should not wait out the throttle.
export function resetUpdateCheck(): void {
  nextCheckAt = null
}

/**
 * The version a check found: a string when newer, `null` when not, and
 * `undefined` when the check was throttled, stuck or failed — the caller
 * keeps the answer it already has in that case.
 */
export async function checkForUpdate($: EngineInterface): Promise<string | null | undefined> {
  const now = await $.clock.now()

  if (isChecking || (nextCheckAt !== null && now < nextCheckAt)) {
    return undefined
  }

  isChecking = true

  try {
    // Publish the target only with the result that won the race. The CLI
    // may still finish after a timeout, even after a newer check succeeded.
    const offer = await within($, newerVersion($), CHECK_TIMEOUT_MS)

    if (offer === undefined) {
      nextCheckAt = now + CHECK_RETRY_MS

      return undefined
    }

    nextCheckAt = now + CHECK_EVERY_MS
    updateTargetValue = offer?.target ?? null

    return offer?.version ?? null
  } catch {
    // A check that cannot run leaves the last answer.
    nextCheckAt = now + CHECK_RETRY_MS

    return undefined
  } finally {
    isChecking = false
  }
}
