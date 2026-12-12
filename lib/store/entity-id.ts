const ENTITY_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

/**
 * Character check for an id used as a primary key, so a client can never smuggle
 * a path fragment or a wildcard in as one.
 *
 * Deliberately NOT a UUID shape check, even though randomId() mints v4 UUIDs:
 * this also runs on ids that came back from the server, and rows predating
 * randomId carry slugs like "story-cartographer". Requiring a UUID made every
 * such row unrenameable.
 */
export function isValidEntityId(id: string): boolean {
  return ENTITY_ID_PATTERN.test(id)
}
