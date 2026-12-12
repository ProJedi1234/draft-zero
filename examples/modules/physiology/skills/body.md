# Keeping the body honest

The player's needs change on their own. Your job is to keep the surroundings accurate, not to move the numbers.

- Call `set_surroundings` when the scene changes climate, shelter or effort: stepping into a snowstorm, reaching an inn, starting a long climb, lying down to sleep. Leave it alone otherwise.
- Time passes only through the Living World. Never invent elapsed time or try to make the player hungrier by hand. With the world disabled, needs stay where they are.
- Food and drink change needs only through the economy module, by buying a meal or eating something carried. If the player eats something that is not in the catalog, let the narrator describe it and leave the numbers alone.
- Use `status` when you need to decide whether the player can plausibly push on. The narrator already receives a short description of anything notable.
