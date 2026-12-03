/**
 * A COLOUR PER PERSON, ON THE CAPTURE BOARD (UAT b.iii, 2026-12-03).
 *
 * "A colour per participant, consistent across every grid, with notes clustered
 * by contributor."
 *
 * A note takes its AUTHOR's hue; the category survives as the panel's heading
 * and its label. That inverts what the board did before, and it is the right
 * way round for the question the room asks of a wall of notes mid-session —
 * which panel a note is in is already answered by which panel it is in, so
 * spending the colour on it says nothing the position has not already said.
 * Who wrote it is not visible anywhere else at a glance.
 *
 * BY ROSTER POSITION, NOT BY HASHING THE ID. Hashing never reshuffles, which is
 * the obvious attraction, and it collides: twelve slots and eight people in a
 * room is better than a 90% chance that two of them share a colour, which
 * defeats the entire point. Position guarantees distinctness up to the palette
 * size. The cost is honest and small — adding somebody whose id sorts in the
 * middle shifts the colours after them, which everybody sees happen at once
 * rather than silently disagreeing between two screens.
 *
 * AND THE COLOUR IS NEVER THE ONLY SIGNAL. Every note carries its author's
 * initials in the footer, which is what a reader falls back on past twelve
 * people, under a colour-vision difference, or at the moment a reshuffle
 * happens. A palette that has to carry identity on its own would be the wrong
 * design even with a hundred hues in it.
 */

/** How many distinct hues `styles.css` declares as `--author-N`. */
export const AUTHOR_COLOURS = 12;

/**
 * Maps a user id to its CSS custom property name, by position in the roster.
 *
 * The ids are sorted so every client computes the same assignment from the same
 * list without anything being stored or agreed. The server is not asked: this
 * is a rendering decision, and a column for it would be a per-workshop setting
 * nobody edits.
 *
 * THE BOARD PASSES THE AUTHORS OF ITS NOTES, not the workshop roster, and the
 * list is the whole workshop's rather than one panel's — that is what makes a
 * person the same colour on all four grids, which is the half of the
 * requirement a per-panel assignment would quietly fail. Somebody on the roster
 * who has written nothing needs no colour, and a note whose author has left the
 * workshop still has one.
 */
export function authorColours(userIds: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const ordered = [...new Set(userIds.filter(Boolean))].sort();
  ordered.forEach((id, i) => {
    out.set(id, `--author-${(i % AUTHOR_COLOURS) + 1}`);
  });
  return out;
}

/**
 * The CSS value for one author's hue, or the fallback when the author is
 * unknown.
 *
 * AN UNKNOWN AUTHOR GETS THE NEUTRAL, not the first colour in the palette.
 * `created_by` is nullable — a seeded note, or one whose author's profile has
 * gone — and giving it `--author-1` would silently attribute it to whoever
 * holds that slot. The same rule as the presence dot: absent is honest.
 */
export function authorTint(
  colours: Map<string, string>,
  userId: string | null | undefined,
): string {
  const token = userId ? colours.get(userId) : undefined;
  return token ? `var(${token})` : "var(--border-strong)";
}
