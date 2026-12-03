import { useState } from "react";
import { Check, Loader2, Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { MAX_FACTOR_TITLE } from "@/lib/limits";
import type { Factor, FactorCategory, FactorState } from "@/lib/api";

// One card shape for every stage that displays a factor — capture, review and
// prioritization all render this. Which controls appear is decided by the
// caller's props, not by the factor's methodology.

/**
 * The states that get a badge — and `submitted` deliberately does not.
 *
 * IT USED TO SAY "IN REVIEW", IN AMBER, ON EVERY NOTE. That was right while
 * there was a Review Board to clear: the pill answered "is this note still
 * open?". With approval removed (UAT a.iv) `submitted` is the resting state,
 * so the badge would appear on every note, every theme and every action in
 * every workshop — and a badge that cannot vary says nothing while looking
 * like it says something. It is the same reason the dashboard's
 * `awaiting_my_review` count came out rather than being left reading zero.
 *
 * Two states still mean something and still show: `draft`, which is work not
 * yet shared, and `archived`, which is work withdrawn — and that one has to
 * be visible, because "Deduplicate and Fix" folding a duplicate away is the
 * thing somebody may want to undo.
 */
const STATE_STYLES: Partial<Record<FactorState, { label: string; className: string }>> = {
  draft: { label: "Draft", className: "border-border text-muted-foreground" },
  // A note "Deduplicate and Fix" folded into a near-duplicate. Kept rather than
  // deleted so the merge can be undone; the label says what happened to it.
  archived: { label: "Merged", className: "border-border text-muted-foreground" },
};

export function FactorStatePill({
  state,
  className,
  compact = false,
}: {
  state: FactorState;
  className?: string;
  /**
   * A DOT INSTEAD OF A WORD, for the capture board's 120px tiles.
   *
   * "In review" wrapped to two lines there and took a third of the note,
   * leaving two lines for the text somebody had actually written — and on
   * production, where every note is `submitted`, that was every note on the
   * wall. It also crowded the footer until the delete icon sat over the
   * expand control and swallowed its clicks.
   *
   * On a wall the pill answers one question, and a coloured dot answers it
   * from across the room better than a word that has to be read. The word
   * stays in the `title`.
   *
   * Since approval was removed this only ever draws for a draft or a merged
   * note, so on a normal board there is now no pill at all — which is what
   * gives the note's text back the third of the tile the "IN REVIEW" badge
   * was taking.
   */
  compact?: boolean;
}) {
  // RENDERS NOTHING for a state that carries no meaning, rather than an empty
  // bordered box. A `submitted` note is simply a note.
  const s = STATE_STYLES[state];
  if (!s) return null;
  if (compact) {
    return (
      <span
        title={s.label}
        className={cn("inline-flex shrink-0 items-center", className)}
      >
        <span className={cn("size-2 rounded-full border-2", s.className)} />
        <span className="sr-only">{s.label}</span>
      </span>
    );
  }
  return (
    <span
      className={cn(
        "inline-flex items-center whitespace-nowrap rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider",
        s.className,
        className,
      )}
    >
      {s.label}
    </span>
  );
}

export function FactorCard({
  factor,
  category,
  showCategory = false,
  canEdit = false,
  onSave,
  onDelete,
  isSaving = false,
  isDeleting = false,
  footer,
  actions,
}: {
  factor: Factor;
  category?: FactorCategory | undefined;
  showCategory?: boolean;
  canEdit?: boolean;
  onSave?: (input: { title: string; description: string }) => void;
  onDelete?: () => void;
  isSaving?: boolean;
  isDeleting?: boolean;
  /** Extra content under the body — e.g. a vote stepper. */
  footer?: React.ReactNode;
  /** Extra controls in the top-right — e.g. approve/reject. */
  actions?: React.ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(factor.title);
  const [description, setDescription] = useState(factor.description ?? "");

  // Only a WITHDRAWN factor is frozen now, and that rule is about undo
  // rather than governance: "Deduplicate and Fix" stores a merged note's
  // before-state, so editing it afterwards would make the undo restore text
  // nobody wrote. The API enforces this too.
  const editable = canEdit && factor.state !== "archived";

  function save() {
    if (!title.trim() || !onSave) return;
    onSave({ title: title.trim(), description: description.trim() });
    setEditing(false);
  }

  function cancel() {
    setTitle(factor.title);
    setDescription(factor.description ?? "");
    setEditing(false);
  }

  if (editing) {
    return (
      <div className="space-y-2 bg-elevated/40 px-4 py-3">
        <Input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={MAX_FACTOR_TITLE}
          autoFocus
        />
        <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} />
        <div className="flex items-center justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={cancel}>
            Cancel
          </Button>
          <Button size="sm" onClick={save} disabled={!title.trim() || isSaving}>
            {isSaving ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
            Save
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className={cn("px-4 py-3", isDeleting && "opacity-50")}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="mb-1 flex flex-wrap items-center gap-1.5">
            {showCategory && category && (
              <span
                className="inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider"
                style={{
                  borderColor: `var(--${category.color_token})`,
                  color: `var(--${category.color_token})`,
                }}
              >
                {category.name}
              </span>
            )}
            <FactorStatePill state={factor.state} />
          </div>
          <p className="text-sm font-medium">{factor.title}</p>
          {factor.description && (
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{factor.description}</p>
          )}
          <p className="mt-1.5 font-mono text-[10px] text-muted-foreground">
            {new Date(factor.created_at).toLocaleDateString()} · {factor.votes} vote
            {factor.votes === 1 ? "" : "s"}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {actions}
          {editable && onSave && (
            <Button size="icon" variant="ghost" className="size-7" onClick={() => setEditing(true)} aria-label="Edit factor">
              <Pencil className="size-3.5" />
            </Button>
          )}
          {editable && onDelete && (
            <Button
              size="icon"
              variant="ghost"
              className="size-7 text-muted-foreground hover:text-destructive"
              onClick={onDelete}
              disabled={isDeleting}
              aria-label="Delete factor"
            >
              {isDeleting ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
            </Button>
          )}
        </div>
      </div>
      {footer && <div className="mt-2">{footer}</div>}
    </div>
  );
}
