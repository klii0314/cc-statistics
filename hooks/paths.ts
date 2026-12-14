import type { EngineInterface } from 'claude-code'

/** The separator a path uses: the engine's root is either Windows or POSIX. */
export function separatorOf(path: string): string {
  return path.includes('\\') ? '\\' : '/'
}

/** Joins path parts with the separator the first part uses. */
export function joinPath(dir: string, ...parts: string[]): string {
  return [dir.replace(/[\\/]+$/, ''), ...parts].join(separatorOf(dir))
}

/**
 * A path in one form for identity: separators unified, trailing separators
 * dropped and, on Windows, case folded. A session's cwd must hash the same
 * however the engine happened to spell it.
 */
export function canonicalPath(path: string): string {
  let out = path.replace(/\\/g, '/')

  if (out.length > 1) {
    out = out.replace(/\/+$/, '')
  }

  if (out === '') {
    out = '/'
  }

  const windows = path.includes('\\')
    || /^[A-Za-z]:/.test(out)
    || out.startsWith('//')

  return windows ? out.toLowerCase() : out
}

/** Whether two filesystem paths refer to the same location across separators and Windows case. */
export function samePath(left: string, right: string): boolean {
  const a = left.replace(/\\/g, '/').replace(/\/+$/, '')
  const b = right.replace(/\\/g, '/').replace(/\/+$/, '')

  if (a === b) {
    return true
  }

  // Windows paths are case-insensitive even when the two sides use different
  // separators or drives.
  const windows = left.includes('\\') || right.includes('\\')
    || /^[A-Za-z]:/.test(a) || a.startsWith('//') || b.startsWith('//')

  return windows && a.toLowerCase() === b.toLowerCase()
}

// The directory holding known_marketplaces.json, found by climbing out of the
// installed copy (`.../.claude/plugins/cache/<market>/<plugin>/<version>`).
// It is the part of the plugin's surroundings that survives an update: the
// versioned copy below it does not.
export async function pluginsDirectory($: EngineInterface): Promise<string | null> {
  let dir = $.plugin.root.replace(/[\\/]+$/, '')

  for (let i = 0; i < 6; i += 1) {
    const cut = Math.max(dir.lastIndexOf('/'), dir.lastIndexOf('\\'))

    if (cut <= 0) {
      return null
    }

    dir = dir.slice(0, cut)

    if (await $.fs.exists(joinPath(dir, 'known_marketplaces.json'))) {
      return dir
    }
  }

  return null
}
