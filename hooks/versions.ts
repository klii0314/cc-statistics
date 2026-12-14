/**
 * The numeric parts of a version string (`v0.6.1`, `0.6.1-beta`), or null when
 * it has none.
 */
export function versionParts(version: string): number[] | null {
  const core = version.trim().replace(/^v/i, '').split(/[-+]/)[0] ?? ''

  if (core === '') {
    return null
  }

  const parts: number[] = []

  for (const part of core.split('.')) {
    if (!/^\d+$/.test(part)) {
      return null
    }

    parts.push(Number(part))
  }

  return parts
}

/**
 * Whether `latest` names a higher version than `current`: parts compare left
 * to right, a missing part counts as 0. A version either side cannot parse is
 * not an update: a tag like `dev` must not put an update button on the band.
 */
export function isNewer(latest: string, current: string): boolean {
  const next = versionParts(latest)
  const now = versionParts(current)

  if (next === null || now === null) {
    return false
  }

  const length = Math.max(next.length, now.length)

  for (let i = 0; i < length; i += 1) {
    const a = next[i] ?? 0
    const b = now[i] ?? 0

    if (a !== b) {
      return a > b
    }
  }

  return false
}

// A path segment of plain characters, and not a relative one: the pair goes
// into a URL as it is.
const SEGMENT = /^[A-Za-z0-9_.-]+$/

function isSegment(part: string): boolean {
  return SEGMENT.test(part) && part !== '.' && part !== '..'
}

/** An `owner/repo` pair made of two such segments, without a `.git` tail. */
function repoSlug(value: string): string | null {
  const parts = value.replace(/\.git$/, '').split('/')

  return parts.length === 2 && parts.every(isSegment) ? parts.join('/') : null
}

function fromGithubUrl(url: string): string | null {
  // Match the actual host and repository root, including Git's SCP syntax.
  const match = url.trim().match(
    /^(?:(?:https?|git|ssh|git\+ssh):\/\/(?:git@)?github\.com(?::\d+)?\/|(?:git@)?github\.com:)([^/?#]+)\/([^/?#]+)\/?(?:[?#].*)?$/i,
  )

  if (match === null || match[1] === undefined || match[2] === undefined) {
    return null
  }

  return repoSlug(`${match[1]}/${match[2]}`)
}

/**
 * The `owner/repo` a marketplace's source names, or null when it is not a
 * GitHub repository (a folder, an npm package, a gateway).
 */
export function repoOf(source: unknown): string | null {
  if (source === null || typeof source !== 'object') {
    return null
  }

  const entry = source as { source?: unknown; repo?: unknown; url?: unknown }

  if (entry.source === 'github' && typeof entry.repo === 'string') {
    return repoSlug(entry.repo)
  }

  if (typeof entry.url === 'string') {
    return fromGithubUrl(entry.url)
  }

  return null
}

/** Where a GitHub-hosted plugin's manifest sits at the repository's tip. */
export function pluginJsonUrl(repo: string): string {
  return `https://raw.githubusercontent.com/${repo}/HEAD/.claude-plugin/plugin.json`
}
