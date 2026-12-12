// Release versions and dependency ranges for story modules. Isomorphic.
//
// A deliberately small subset of semver: MAJOR.MINOR.PATCH with no prerelease
// or build tags, and a range that is one of `*`, `1.2.3`, `^1.2.3`, `~1.2.3`,
// or `>=1.2.3`. Modules are data, so a richer grammar buys nothing yet.

export type Version = readonly [number, number, number]

const VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/
const RANGE = /^(\^|~|>=)?(\S+)$/

export function parseVersion(text: string): Version | null {
  const match = VERSION.exec(text)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}

export function isVersionRange(range: string): boolean {
  if (range === "*") return true
  const match = RANGE.exec(range)
  return match != null && parseVersion(match[2]) != null
}

/** False for a malformed version or range. */
export function satisfies(versionText: string, range: string): boolean {
  const version = parseVersion(versionText)
  if (!version) return false
  if (range === "*") return true
  const match = RANGE.exec(range)
  const floor = match ? parseVersion(match[2]) : null
  if (!match || !floor) return false
  if (compareVersions(version, floor) < 0) return false
  const [major, minor] = floor
  switch (match[1]) {
    case ">=":
      return true
    case "~":
      return version[0] === major && version[1] === minor
    case "^":
      // Below 1.0.0 the leftmost nonzero part is the breaking one, as in npm.
      if (major > 0) return version[0] === major
      if (minor > 0) return version[0] === 0 && version[1] === minor
      return compareVersions(version, floor) === 0
    default:
      return compareVersions(version, floor) === 0
  }
}
