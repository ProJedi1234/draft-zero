import {
  CARD_KEY_MAX_CHARS,
  CARD_KEY_MIN_CHARS,
  CARD_SUBSTRING_KEY_MIN_CHARS,
} from "@/lib/services/cards.schema"

// Shared by the name gate and key validation.
export const COMMON_CARD_WORDS = new Set(
  `a an the this that these those each every some any all both none other another
  i me my mine myself we us our ours ourselves you your yours yourself yourselves
  he him his himself she her hers herself it its itself they them their theirs themselves
  who whom whose what which where when why how here there now then thus so such
  no yes not only even still just also already yet almost again always never
  and or but if than because since while until as although though unless whether
  is am are be been being was were can could may might must shall should will would
  do does did done have has had having
  of from by at in on to into onto out up down with within without about above
  below over under across through along against between before after around near
  sir madam maam mr mrs ms miss lord lady king queen prince princess duke duchess
  saint doctor dr professor captain commander officer guard soldier knight general
  master mistress chief boss father mother brother sister friend stranger merchant
  innkeeper bartender wizard mage apprentice hero villain man woman boy girl child
  people person thing place town city world north south east west`.split(/\s+/)
)

export function normalizeCardName(value: string): string {
  return value.trim().toLowerCase()
}

export function isNewCardKeyAllowed(key: string, wholeWord: boolean): boolean {
  const normalized = normalizeCardName(key)
  const min = wholeWord ? CARD_KEY_MIN_CHARS : CARD_SUBSTRING_KEY_MIN_CHARS
  return (
    normalized.length >= min &&
    key.trim().length <= CARD_KEY_MAX_CHARS &&
    !COMMON_CARD_WORDS.has(normalized) &&
    (wholeWord ||
      !Array.from(COMMON_CARD_WORDS).some((word) => word.includes(normalized)))
  )
}
