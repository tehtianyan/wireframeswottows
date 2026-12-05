import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Check, ChevronDown, ChevronUp, GripVertical, Loader2, Lock, ThumbsDown, ThumbsUp, Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { MAX_FACTOR_TITLE, MIN_NOTE_LINES } from "@/lib/limits";
import { authorInitials } from "@/lib/authors";
import { FactorStatePill } from "./FactorCard";
import type { Factor, FactorCategory } from "@/lib/api";

// One sticky note on the capture board.
//
// The colour is the CATEGORY's own token, so the wall reads by colour without
// anything here knowing what a strength is — a PESTLE board colours itself the
// same way from six different tokens.
//
// IT IS A SQUARE, AND THE SQUARE IS SMALL. Both halves matter, and getting
// one without the other is what produced two wrong versions in a day:
//
//  1. `aspect-square` with one note per row at the full width of its panel.
//     The shape was right and the SIZE was absurd — a three-letter note became
//     a ~300px box of empty colour, so the note said nothing about its
//     content and the wall scrolled as much for short notes as for long ones.
//  2. Dropping the ratio so the box fitted its content. The size was right and
//     the SHAPE was gone: notes became wide rectangles, which is not what a
//     wall of stickies looks like, and they no longer matched the squares
//     inside a theme.
//
// The size was never the ratio's fault — it was the LAYOUT's. The panel now
// lays notes out as a grid of small tiles (`CaptureBoard`), so the square is
// about 120-170px whatever the view, and a square is then the right shape at
// the right size. Nothing here sets a width; the grid does.
//
// So the square is HARD at rest, not a floor: `min-h-0` overrides the
// content-based minimum a flex item would otherwise get, and the note clips.
// Clipping is only acceptable because the clamp below is sized to the box and
// ends in a real ellipsis — the text stops where the reader can see it stops.
// EXPANDING BREAKS THE SQUARE DELIBERATELY: the full note needs somewhere to
// go, and growing the tile is more direct than floating a panel over the wall.

/** The group's figure for one note, when the methodology has a factor weight. */
export interface NoteScore {
  /** The weight's configured name — "Votes", "Likelihood", whatever it is. */
  name: string;
  value: number;
  /** How many people are behind that value. */
  voters: number;
  /** How many people have allocated anything at all — the denominator. */
  contributors: number;
  /** An ordinal name for the value, where the scale supplies them. */
  label?: string;
  /** False for a single agreed rating, where "1 voter" would mislead. */
  perParticipant: boolean;
}

/**
 * The caller's own stake in a note, and whether they may change it (UAT
 * b.vii). Absent means no budgeted weight applies, and no control is drawn.
 */
export interface NoteVote {
  /** What THIS person has put on THIS note. */
  mine: number;
  /** What they have left in this note's pool. */
  remaining: number;
  /**
   * There is deliberately NO `busy` flag (UAT 2026-12-06, item 3). The board
   * patches its cache before the request leaves, so the number on the note is
   * already right and there is nothing for a spinner or a disabled state to
   * wait for. The field used to gate the next press, which is what made a
   * second vote vanish.
   */
  /** Sets this person's allocation to an absolute value, never a delta. */
  onChange: (next: number) => void;
}

/**
 * How many lines of text fit in the space the square leaves for it.
 *
 * MEASURED, NOT A CONSTANT. The tiles are not all the same width — `auto-fill`
 * gives the last column in a row whatever is left over, and a grid-view panel
 * is wider than a column-view one — so a hardcoded `line-clamp-4` would
 * underfill some notes and overflow others.
 *
 * It measures the TEXT'S CONTAINER rather than deriving the space from the
 * note's width minus its chrome. The container is `flex-1 min-h-0` inside a
 * fixed-height box, so its height IS the leftover after the padding and the
 * footer row, whatever those come to — and, crucially, it does not depend on
 * how much text there is. Measuring the text itself and subtracting would be
 * circular: the answer would depend on the clamp that the answer sets.
 *
 * Recomputed on WIDTH changes only, for the same reason.
 */
function useSquareClamp(
  containerRef: React.RefObject<HTMLElement | null>,
  textRef: React.RefObject<HTMLElement | null>,
  enabled: boolean,
) {
  const [lines, setLines] = useState<number | null>(null);
  const lastWidth = useRef(0);

  const measure = useCallback(() => {
    const container = containerRef.current;
    const text = textRef.current;
    if (!container || !text) return;

    const box = container.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return;

    // The real line height, so a theme or a font change cannot leave this
    // computing against a figure from a previous design.
    const lineHeight = parseFloat(getComputedStyle(text).lineHeight);
    if (!Number.isFinite(lineHeight) || lineHeight <= 0) return;

    lastWidth.current = box.width;
    setLines(Math.max(MIN_NOTE_LINES, Math.floor(box.height / lineHeight)));
  }, [containerRef, textRef]);

  useLayoutEffect(() => {
    if (!enabled) {
      setLines(null);
      return;
    }
    measure();
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0;
      // Width only. See the note above about the feedback loop.
      if (Math.abs(width - lastWidth.current) < 1) return;
      measure();
    });
    ro.observe(container);
    return () => ro.disconnect();
  }, [enabled, measure, containerRef]);

  return lines;
}

function initials(name: string | null | undefined): string {
  // The rule, and why it is one letter for one name, is in `authorInitials`.
  return authorInitials(name);
}

export function StickyNote({
  factor,
  category,
  authorTint,
  canEdit,
  canMove,
  score,
  vote,
  themed,
  selected,
  selectable,
  onToggleSelect,
  isDragging,
  insertBefore,
  insertAfter,
  isStackTarget,
  onSave,
  onDelete,
  onDragHandle,
  heldBy,
  onHoldChange,
  isSaving,
  isDeleting,
}: {
  factor: Factor;
  category: FactorCategory | undefined;
  /**
   * The note's colour, when the surface colours by AUTHOR (UAT b.iii).
   * Absent means colour by category, which is what every other surface does.
   */
  authorTint?: string;
  canEdit: boolean;
  canMove: boolean;
  /** The group's prioritization figure, when there is one to show. */
  score?: NoteScore | null;
  /** The caller's own vote on this note, when a budgeted weight applies. */
  vote?: NoteVote | null;
  /** True when this note already belongs to a theme. */
  themed?: boolean;
  /** Picked out for a bulk action. */
  selected?: boolean;
  /**
   * Selection mode: a plain tap selects rather than opening the editor.
   *
   * THE TOUCH PATH. A modifier-click is the mouse gesture for "and this one
   * too", and a tablet has no modifier key — and a tablet passed round a
   * table is the device this board's drag was rewritten for in the first
   * place. Absent the mode, the checkbox still appears once anything is
   * selected, so the way out is always visible.
   */
  selectable?: boolean;
  onToggleSelect?: (() => void) | undefined;
  /** This note is the one in hand — shown as the gap it left behind. */
  isDragging?: boolean;
  /** A drop would insert above / below this note. */
  insertBefore?: boolean;
  insertAfter?: boolean;
  /** A drop would stack onto this note, making a theme of the two. */
  isStackTarget?: boolean;
  onSave: (input: { title: string; description: string }) => void;
  /**
   * Absent where deletion is not the action. Inside a theme the removal
   * gesture is "take it out of this theme", and a bin icon there used to be
   * rendered and wired to a function that did nothing at all.
   */
  onDelete?: (() => void) | undefined;
  /** Starts a drag. Absent when this note cannot be moved. */
  onDragHandle?: ((e: React.PointerEvent, element: HTMLElement) => void) | undefined;
  /**
   * Who has this note in hand right now, if it is not the caller (UAT b.vi).
   * Absent means nobody known to be holding it — which is also what a board
   * with no live connection reports, deliberately: see the presence context's
   * fallback on why unknown must not mean locked.
   */
  heldBy?: { name: string } | undefined;
  /** Announce, or release, this note as held while it is open for editing. */
  onHoldChange?: ((factorId: string, held: boolean) => void) | undefined;
  isSaving?: boolean;
  isDeleting?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [title, setTitle] = useState(factor.title);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLButtonElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  /** Where the press started, so a drag is not also read as a click. */
  const pressRef = useRef<{ x: number; y: number } | null>(null);

  // WITHDRAWN IS THE ONLY FROZEN STATE NOW (UAT a.iv, 2026-12-03).
  //
  // Approval used to freeze a note for its author while letting a facilitator
  // correct it, and refused the drag either way because moving a note changed
  // which category it had been approved in. None of those distinctions
  // survive: nothing is approved, so there is no decision for an edit to
  // contradict, and the whole `canCorrect` carve-out went with it.
  //
  // `archived` still freezes, and for a different reason — "Deduplicate and
  // Fix" stores a merged note's before-state so the merge can be undone, and
  // editing it afterwards would make that undo restore text nobody wrote. The
  // API refuses the same thing, so the two surfaces state one rule.
  const withdrawn = factor.state === "archived";
  // SOMEBODY ELSE HAS IT IN HAND (UAT b.vi). Not frozen like `archived` — the
  // note is fine, it is just busy — so the refusal says who has it rather than
  // why it cannot change.
  const locked = Boolean(heldBy);
  const editable = canEdit && !withdrawn && !locked;
  const draggable = canMove && !withdrawn && !locked && !editing && Boolean(onDragHandle);

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  /**
   * TELLS THE ROOM THIS NOTE IS IN HAND, while it is open for editing.
   *
   * The cleanup is the load-bearing half: it fires on unmount as well as on
   * close, so navigating away, switching panels or a re-render that drops this
   * note releases the lock. A lock released only by the person who took it
   * strands the note the moment they shut the laptop, which is the failure
   * this whole mechanism is shaped to avoid.
   */
  useEffect(() => {
    if (!onHoldChange) return;
    onHoldChange(factor.id, editing);
    return () => onHoldChange(factor.id, false);
  }, [editing, factor.id, onHoldChange]);

  useEffect(() => {
    if (!editing) setTitle(factor.title);
  }, [factor.title, editing]);

  const clampLines = useSquareClamp(bodyRef, textRef, !editing && !expanded);

  /** Is the selection checkbox drawn on this note? The text moves if so. */
  const showSelect = Boolean(onToggleSelect) && (Boolean(selectable) || Boolean(selected));

  // Is there anything hidden? Asked of the rendered box rather than of the
  // character count: whether 180 characters overflow depends on the column
  // width, the font and the theme's line height, so a threshold in characters
  // would show "more" on notes that are complete and hide it on notes that
  // are cut off. The ellipsis and the control must agree, and the box is the
  // only thing that knows.
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el || editing) return;
    if (expanded) {
      setTruncated(true);
      return;
    }
    setTruncated(el.scrollHeight - el.clientHeight > 1);
  }, [clampLines, expanded, editing, factor.title, factor.description]);

  function commit() {
    const trimmed = title.trim();
    if (!trimmed) {
      setTitle(factor.title);
      setEditing(false);
      return;
    }
    if (trimmed !== factor.title) {
      onSave({ title: trimmed, description: factor.description ?? "" });
    }
    setEditing(false);
  }

  // THE AUTHOR'S HUE WHEN THE CALLER SUPPLIES ONE (UAT b.iii), the category's
  // otherwise. Passed in rather than derived here: who is which colour is a
  // property of the ROSTER, which this component has never seen and should not
  // start fetching — and the other surfaces that render a note (the review
  // board's successor, the report) have no roster at all and keep the category.
  const tint = authorTint ?? (category ? `var(--${category.color_token})` : "var(--border)");

  return (
    <div className="relative flex flex-col">
      {/* The insertion line, drawn OUTSIDE the note so it reads as a gap
          opening up between two stickies rather than a border on one of
          them — which is what the gesture actually does. */}
      {insertBefore && <InsertLine tint={tint} where="before" />}

      <div
        ref={rootRef}
        data-note-id={factor.id}
        data-note-category={factor.category_key}
        data-note-themed={themed ? "true" : "false"}
        onPointerDown={(e) => {
          pressRef.current = { x: e.clientX, y: e.clientY };
          if (!draggable || !rootRef.current) return;
          // An interactive child owns its own press: the delete button, the
          // expand chevron and the edit field must not start a drag.
          //
          // THE NOTE'S OWN BODY IS EXEMPT, and that is the whole point. The
          // text button fills the tile, so excluding every button left only
          // the ~10px padding rim draggable — on a 120px note that is a hard
          // target to find, and finding none reads as "this note cannot be
          // moved". It was worst inside a theme, where the note had no drag
          // handle at all, but it was never only a themed-note problem.
          // Click-to-edit still works: a press that does not travel 4px never
          // becomes a drag, and the click below ignores one that did.
          const control = (e.target as HTMLElement).closest("button,textarea,select,a");
          if (control && !control.hasAttribute("data-note-body")) return;
          onDragHandle?.(e, rootRef.current);
        }}
        className={cn(
          "group relative flex flex-col rounded-sm border p-2.5",
          // THE SQUARE, AND WHAT MAKES IT HOLD. `min-h-0` overrides the
          // content-based minimum (`min-height: auto`) that a flex item gets
          // by default — without it, a long note pushes the box past the
          // ratio and the tile stops being square, which is version 1 of this
          // bug. `overflow-hidden` is then safe because the clamp is measured
          // to the box and ends in a visible ellipsis.
          // Expanded, the note drops both and grows to fit: the full text has
          // to go somewhere, and the square is a resting state, not a cage.
          expanded ? "h-auto" : "aspect-square min-h-0 overflow-hidden",
          "shadow-sm transition-[box-shadow,transform,opacity] duration-150",
          "hover:shadow-md",
          draggable && "cursor-grab",
          isDeleting && "opacity-40",
          // The note in hand leaves a hole where it was, so the wall shows
          // what will close up if it is dropped elsewhere.
          isDragging && "scale-[0.97] opacity-25",
          isStackTarget && "scale-[1.03]",
          // A SELECTED NOTE IS RINGED, NOT RECOLOURED. The fill is the
          // category's hue and carries meaning — recolouring it would say
          // the note had changed category. A ring sits outside the tile and
          // leaves the square alone.
          selected && "ring-2 ring-offset-1 ring-offset-background",
          // SOMEBODY ELSE HAS IT (UAT b.vi). Dimmed and not grabbable, with a
          // dashed border — the same vocabulary the greyed-out closed panels
          // use, so "not yours to touch right now" reads the same way twice.
          locked && "cursor-not-allowed border-dashed opacity-60",
        )}
        style={{
          ...(selected ? { ["--tw-ring-color" as string]: "var(--primary)" } : {}),
          // The note is the category's colour, heavily lightened so text stays
          // legible in both themes; the border carries the full hue.
          background: `color-mix(in srgb, ${tint} 14%, var(--card))`,
          borderColor: isStackTarget
            ? tint
            : `color-mix(in srgb, ${tint} 45%, transparent)`,
          ...(isStackTarget
            ? {
                // A real stack: the target shows a second note behind it, so
                // "these two become one theme" is visible before release.
                boxShadow: `6px 6px 0 -2px color-mix(in srgb, ${tint} 30%, var(--card)), 6px 6px 0 -1px ${tint}`,
              }
            : {}),
        }}
      >
        {/* THE CHECKBOX IS THE VISIBLE WAY IN AND OUT.
            It shows whenever selection mode is on or this note is already
            picked — never permanently, which would put a control on every
            tile of a wall whose whole point is that it reads as paper. It is
            an ordinary button, so the root's pointerdown ignores it and a tap
            here never starts a drag. */}
        {showSelect && (
          <button
            type="button"
            onClick={onToggleSelect}
            aria-pressed={Boolean(selected)}
            aria-label={selected ? `Deselect ${factor.title}` : `Select ${factor.title}`}
            title={selected ? "Deselect this note" : "Select this note"}
            className={cn(
              "absolute left-1 top-1 z-10 grid size-4 place-items-center rounded-[3px] border transition-colors",
              selected
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border bg-background/85 text-transparent hover:border-primary",
            )}
          >
            <Check className="size-3" />
          </button>
        )}

        {editing ? (
          <>
            <textarea
              ref={inputRef}
              value={title}
              maxLength={MAX_FACTOR_TITLE}
              onChange={(e) => setTitle(e.target.value)}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  commit();
                }
                if (e.key === "Escape") {
                  setTitle(factor.title);
                  setEditing(false);
                }
              }}
              // A floor while TYPING only. The note shrinks to its content at
              // rest, but a one-line box to compose 500 characters in is a
              // worse form than a slightly oversized note is a sticky.
              className="min-h-[5rem] flex-1 resize-none bg-transparent text-sm leading-snug outline-none"
              aria-label="Edit note"
            />
            {/* Shown only while typing, and only once it matters, so a short
                note is never nagged about a limit it will not reach. */}
            {title.length > MAX_FACTOR_TITLE - 100 && (
              <span className="shrink-0 pt-1 font-mono text-[9px] tabular-nums text-muted-foreground">
                {MAX_FACTOR_TITLE - title.length} left
              </span>
            )}
          </>
        ) : (
          <>
            <button
              ref={bodyRef}
              type="button"
              data-note-body
              // DISABLED ONLY WHEN THERE IS NOTHING IT CAN DO.
              //
              // It was `!editable`, which is most of a real board: on
              // production almost every note is approved and therefore
              // frozen for EDITING. A disabled button fires no click at all,
              // so modifier-clicking one of those to select it did nothing —
              // silently, with the checkbox never appearing to say otherwise.
              // Found by a browser probe; the source checks all passed,
              // because the code said the right thing and the button never
              // got the event.
              //
              // Selecting a frozen note is legitimate: it cannot be edited or
              // recategorised, and it CAN be grouped into a theme, which
              // changes the theme's evidence rather than the note. `moveTo`
              // already skips the frozen ones and says how many it left.
              // A locked note stays CLICKABLE, or the message above could
              // never be shown. `disabled` fires no click — the exact trap the
              // frozen-note selection bug fell into.
              disabled={!editable && !onToggleSelect && !locked}
              onClick={(e) => {
                // A press that travelled was a drag, and a drag must not also
                // open the editor on the way past. Measured against where the
                // press began rather than read off any drag state, so the two
                // cannot disagree about what just happened.
                const from = pressRef.current;
                pressRef.current = null;
                if (from && Math.abs(e.clientX - from.x) + Math.abs(e.clientY - from.y) > 4) {
                  return;
                }
                // SELECTING BEATS EDITING, by modifier or by mode.
                //
                // Ctrl/Cmd and Shift both select, because the two mean the
                // same thing here: there is no "range" on a wall of tiles
                // whose order the reader is not tracking, so offering Shift
                // as a range would promise a selection nobody could predict.
                // Both simply add, which is what people try first.
                if (onToggleSelect && (selectable || e.metaKey || e.ctrlKey || e.shiftKey)) {
                  onToggleSelect();
                  return;
                }
                // A MESSAGE, NOT A SILENT REFUSAL (UAT b.vi). "A lock on a
                // note while somebody is dragging it, AND a message to anyone
                // else who reaches for it" — the second half is the point. A
                // note that simply would not open would look broken, which is
                // the shape of defect c.ii was.
                if (locked) {
                  toast.info(`${heldBy?.name ?? "Someone else"} is working on this note`);
                  return;
                }
                if (editable) setEditing(true);
              }}
              className={cn(
                // `min-h-0` matters here too: this is what makes the
                // container's height the leftover space rather than the
                // text's own height, which is what useSquareClamp measures.
                "min-h-0 min-w-0 flex-1 break-words text-left text-sm leading-snug",
                editable ? "cursor-text" : "cursor-default",
              )}
            >
              {/* ONE TEXT FLOW, deliberately. The description was a block
                  child, and `-webkit-line-clamp` counts lines in an
                  inline formatting context — a block inside it clamps
                  unreliably across engines, which would show the ellipsis in
                  the wrong place or not at all. Inline and muted, the
                  qualifier still reads as secondary. */}
              <span
                ref={textRef}
                className="break-words"
                style={{
                  // THE CHECKBOX SITS ON THE TEXT, SO THE FIRST LINE MOVES
                  // OUT FROM UNDER IT. The box is absolutely positioned in
                  // the tile's top-left corner, which on a 120px note is on
                  // top of the opening words — legible in a screenshot and
                  // not in a code review, which is where it was found.
                  //
                  // `text-indent` and not padding: only the FIRST line is
                  // obstructed, so indenting the whole block would waste a
                  // column of a small tile for the sake of one line. It also
                  // leaves the clamp's measurement alone, which is taken from
                  // the container rather than from this span.
                  ...(showSelect ? { textIndent: "1.15rem" } : {}),
                  ...(expanded || clampLines === null
                    ? {}
                    : {
                        display: "-webkit-box",
                        WebkitBoxOrient: "vertical",
                        WebkitLineClamp: clampLines,
                        overflow: "hidden",
                      }),
                }}
              >
                {factor.title}
                {factor.description && (
                  <span className="text-muted-foreground"> — {factor.description}</span>
                )}
              </span>
            </button>

          </>
        )}

        {/* `overflow-hidden` on the footer, and `shrink-0` on the right-hand
            group: on a 120px tile the two groups otherwise overlap, and the
            delete icon ends up sitting on top of the expand control and
            eating its clicks. Found on production, where every note then
            carried an "IN REVIEW" pill. Since approval was removed a normal
            note shows no pill at all, which gives that space back — but the
            overlap guard stays, because a draft or a merged note still has
            one and `visual-board.js` asserts no two controls overlap. */}
        <div className="mt-2 flex shrink-0 items-center justify-between gap-1.5 overflow-hidden">
          <div className="flex min-w-0 items-center gap-1.5">
            {/* FactorStatePill returns null for `submitted`, so this needs
                no state test of its own any more — the one statement of
                "which states are worth a badge" lives in FactorCard. */}
            <FactorStatePill state={factor.state} compact />
            {/* WHO HAS IT, ON THE NOTE (UAT b.vi). A dimmed note on its own
                says "something is wrong with this"; a padlock and a name say
                "it is in use, by that person" — which is the difference
                between a broken board and a busy one. An icon, because the
                name would not fit on a 120px tile; the name is in the title
                and in the message if somebody presses it. */}
            {locked && (
              <span
                className="flex shrink-0 items-center gap-0.5 font-mono text-[9px] text-muted-foreground"
                title={`${heldBy?.name ?? "Someone else"} is working on this note`}
              >
                <Lock className="size-2.5" />
              </span>
            )}
            {/* THE BORDERED SCORE CHIP IS GONE WHERE THERE IS A VOTE CONTROL
                (UAT 2026-12-06, item 4). It was asked for removed "to make
                space", and on a 120px tile it was taking a border, two
                paddings and a background to say one or two digits that the
                vote control sits right beside.
                THE GROUP'S FIGURE ITSELF IS NOT REMOVED — it moves INSIDE the
                control, as plain digits. "Two numbers, never one" is the rule
                this board, the leaderboard, the report and the TOWS axes all
                follow, and a note showing only your own votes would read as
                the room's verdict. Item 5 (a theme's number being the sum of
                its notes' votes) depends on the same figure.
                WITH NO VOTE CONTROL the chip stays: a rated register or a
                maturity score is the only figure on that note, and it needs
                its scale's label and its own outline to read as a value. */}
            {score && !vote && <ScorePill score={score} tint={tint} />}
            {vote && <VoteControl vote={vote} score={score} />}
            {isSaving && <Loader2 className="size-3 animate-spin text-muted-foreground" />}
            {/* THE EXPAND CONTROL LIVES IN THE FOOTER, not under the text,
                and that placement is load-bearing rather than cosmetic. As
                its own row it would take height out of the text container the
                moment it appeared — so the clamp would be measured against a
                box that then shrank, and the ellipsis would land a line
                short. Here, whether it is shown changes nothing about the
                space the text was measured into. A ~140px tile also has no
                vertical room to spare for a text button.
                Only shown when something really is hidden: a "more" on a
                complete note is a lie about the note. */}
            {truncated && !editing && (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                aria-expanded={expanded}
                aria-label={expanded ? "Show less" : "Show more"}
                title={expanded ? "Show less" : "Show the full note"}
                className="shrink-0 text-muted-foreground hover:text-foreground"
              >
                {expanded ? (
                  <ChevronUp className="size-3.5" />
                ) : (
                  <ChevronDown className="size-3.5" />
                )}
              </button>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <span
              title={factor.created_by_name ?? "Unknown author"}
              className="grid size-5 place-items-center rounded-full border border-border/60 bg-background/60 font-mono text-[9px] font-semibold text-muted-foreground"
            >
              {initials(factor.created_by_name)}
            </span>
            {/* The bin follows `editable`, which now means "not withdrawn".
                A note that is part of a THEME is also undeletable — the API
                refuses it, because `synthesis_factors` cascades and the note
                would vanish from the theme silently — and that case needs no
                test here: a themed note is rendered by ThemeStack, which is
                passed no `onDelete` at all. The control and the rule already
                agree.

                IT SITS PAST THE INITIALS, AND IT IS INERT UNTIL IT IS VISIBLE
                (UAT 2026-12-06, item 4). Both halves were the reported
                mis-delete, and the second is the one that made it possible:
                an element at `opacity-0` is INVISIBLE AND STILL CLICKABLE, so
                the bin was a live target over which the thumbs-up had just
                grown as the vote count appeared beside it. Somebody aiming
                for their second vote hit a delete they could not see.
                `pointer-events-none` makes the invisible state inert, and the
                author chip now sits between the two so a near-miss on the
                thumbs-up lands on a label rather than on a destructive
                action. Keyboard focus still reveals and arms it — a button
                with no pointer events is still focusable. */}
            {editable && onDelete && (
              <button
                type="button"
                onClick={onDelete}
                aria-label={`Delete ${factor.title}`}
                className="pointer-events-none opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100"
              >
                <Trash2 className="size-3 text-muted-foreground hover:text-destructive" />
              </button>
            )}
          </div>
        </div>

        {draggable && (
          <GripVertical className="pointer-events-none absolute left-0.5 top-2 size-3 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-50" />
        )}
      </div>

      {insertAfter && <InsertLine tint={tint} where="after" />}
    </div>
  );
}

/**
 * The gap a reorder would open.
 *
 * VERTICAL, matching the axis the drag now reads. The notes are tiles in rows,
 * so an insertion point is a gap between two side-by-side stickies — a
 * horizontal line above the note would point at a place the note is not going.
 * Absolute, so drawing it never shifts the layout it is describing.
 */
function InsertLine({ tint, where }: { tint: string; where: "before" | "after" }) {
  return (
    <div
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-y-0 z-10 flex w-3 flex-col items-center",
        where === "before" ? "-left-2" : "-right-2",
      )}
    >
      <span className="size-1.5 rounded-full" style={{ background: tint }} />
      <span className="w-0.5 flex-1 rounded-full" style={{ background: tint }} />
      <span className="size-1.5 rounded-full" style={{ background: tint }} />
    </div>
  );
}

/**
 * The group's figure for this note.
 *
 * TWO NUMBERS, NEVER ONE — the rule the leaderboard and the report already
 * follow. A total alone reads as consensus even when one enthusiast produced
 * it, and on a wall the whole room is looking at, that misreading is the one
 * that matters. The voter count sits beside the total, and the title spells
 * out the denominator rather than spending wall space on it.
 *
 * `perParticipant` is false for a single agreed rating, where "1 voter" would
 * mislead in the other direction — so the count is simply omitted there.
 */
/**
 * Thumbs up and down on a note (UAT b.vii).
 *
 * THUMBS DOWN TAKES BACK ONE OF YOUR OWN VOTES. It is not a negative vote:
 * the floor is zero, so a note cannot go below nothing and nobody can vote
 * another person's enthusiasm away. Three votes on one note is how you say you
 * feel strongly, and the down arrow is how you change your mind — which is the
 * budget mechanism that was always there, with icons that say what it does.
 *
 * ABSOLUTE, NOT A DELTA. `onChange` sends the caller's total for this note,
 * because the endpoint is idempotent by design: a double-tapped thumb on a
 * tablet being passed round a table must not spend twice.
 *
 * NOTHING IS BLOCKED BY RUNNING OUT, in the sense that matters: the up arrow
 * is disabled when the pool is empty, but no screen refuses to let the room
 * move on, nothing auto-spreads unspent votes, and nobody is held up waiting
 * for a participant who has stepped out. The count is shown; it is not a gate.
 */
function VoteControl({ vote, score }: { vote: NoteVote; score: NoteScore | null | undefined }) {
  const canSpend = vote.remaining > 0;
  // THE GROUP'S TOTAL, AND HOW MANY PEOPLE ARE BEHIND IT. Drawn here rather
  // than in a chip of its own since item 4 removed that chip; the rule it
  // serves is unchanged, and it is the same rule the leaderboard and the
  // report follow. `perParticipant` false omits the count rather than
  // claiming "1 voter" about a single agreed rating.
  const groupVoters = score?.perParticipant && (score?.voters ?? 0) > 0;
  const denominator = score ? score.contributors || score.voters : 0;
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5">
      <button
        type="button"
        // A note nobody has voted on has nothing to take back, so the down
        // arrow is inert rather than absent — a control that appears and
        // disappears as the number crosses zero is harder to hit than one
        // that is simply dim.
        //
        // NOT DISABLED WHILE A WRITE IS IN FLIGHT any more (item 3): the
        // cache is patched before the request leaves, so there is nothing to
        // wait for, and the window in which a second press used to be
        // swallowed was most of what "the latency is too slow" meant.
        disabled={vote.mine <= 0}
        onClick={() => vote.onChange(vote.mine - 1)}
        title={vote.mine > 0
          ? `Take back one of your ${vote.mine}`
          : "You have not voted on this note"}
        aria-label="Take back a vote"
        className="rounded-sm p-0.5 text-muted-foreground transition-colors hover:text-foreground disabled:opacity-30 disabled:hover:text-muted-foreground"
      >
        <ThumbsDown className="size-3" />
      </button>
      {/* YOUR OWN NUMBER, BESIDE THE GROUP'S. The score pill is what the room
          has said; this is what YOU said, and on a wall where three votes from
          one person looks identical to one each from three, the two have to be
          distinguishable. Drawn only once you have spent something. */}
      {vote.mine > 0 && (
        <span className="font-mono text-[10px] font-semibold tabular-nums" title="Your votes on this note">
          {vote.mine}
        </span>
      )}
      <button
        type="button"
        disabled={!canSpend}
        onClick={() => vote.onChange(vote.mine + 1)}
        title={canSpend
          ? `Add a vote — ${vote.remaining} left in this panel`
          : "You have spent all your votes in this panel"}
        aria-label="Add a vote"
        className="rounded-sm p-0.5 text-muted-foreground transition-colors hover:text-foreground disabled:opacity-30 disabled:hover:text-muted-foreground"
      >
        <ThumbsUp className="size-3" />
      </button>
      {/* THE ROOM'S FIGURE, after the controls and in the muted colour, so it
          cannot be mistaken for your own number between the thumbs. Absent
          until somebody has voted: a zero on every note during capture is
          noise that hides the real ones. */}
      {score && (
        <span
          className="ml-0.5 font-mono text-[10px] tabular-nums text-muted-foreground"
          title={groupVoters
            ? `${score.name}: ${score.value} from ${score.voters} of ${denominator} ${
                denominator === 1 ? "person who has" : "people who have"
              } allocated`
            : `${score.name}: ${score.value}`}
        >
          {score.value}
          {groupVoters && <>·{score.voters}</>}
        </span>
      )}
    </span>
  );
}

function ScorePill({ score, tint }: { score: NoteScore; tint: string }) {
  const showVoters = score.perParticipant && score.voters > 0;
  const denominator = score.contributors || score.voters;
  const title = showVoters
    ? `${score.name}: ${score.value} from ${score.voters} of ${denominator} ${
        denominator === 1 ? "person who has" : "people who have"
      } allocated`
    : `${score.name}: ${score.value}${score.label ? ` (${score.label})` : ""}`;

  return (
    <span
      title={title}
      className="inline-flex shrink-0 items-center gap-1 rounded-sm border px-1 py-px font-mono text-[10px] tabular-nums"
      style={{
        borderColor: `color-mix(in srgb, ${tint} 55%, transparent)`,
        background: `color-mix(in srgb, ${tint} 20%, var(--card))`,
      }}
    >
      <span className="font-semibold">{score.value}</span>
      {showVoters && (
        <span className="text-muted-foreground">
          ·{score.voters}
          <span className="sr-only"> contributors</span>
        </span>
      )}
      {!score.perParticipant && score.label && (
        <span className="text-muted-foreground">{score.label}</span>
      )}
    </span>
  );
}
