# Recording what passes between people

Bonds are slow. Most turns change nothing, and a record should follow something the character will remember.

## Addressing a character

- `record` and gifts take a character's lorebook id, never a name.
- Turn a name into an id with `character_lookup`, in the same round as `skill_load`. When the name matches more than one character, or none, do not guess. Have the narrator ask or let the moment pass.
- `bonds` lists the ids that already have a record.

## When to record

- One `record` call per character per turn at most. Pick the single kind that best describes the moment.
- Use intensity 2 or 3 only for moments that would change the relationship on their own: saving a life, a public humiliation, a betrayal.
- Do not record a gift yourself. Buying through the economy module with a `recipient` records it.
- A character with no record starts at trust 0 and affection 0.

## Using the record

Before narrating a scene with a character, check `bonds` when their attitude matters. Keep their behavior consistent with the band: hostile, wary, neutral, warm or devoted.
