import { Loader2, Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { FactorStatePill } from "./FactorCard";
import type { CitableItem } from "./useStageObjects";
import type { ObjectKind, WorkObject } from "@/lib/api";

// Display for any reviewable analysis object. Which fields it shows comes
// from the kind's registry entry, so a recommendation renders its priority
// and an insight its significance without this file naming either.

export function ObjectCard({
  object,
  kind,
  citable,
  canEdit,
  onEdit,
  onDelete,
  isBusy,
  extraHeader,
  aiActions,
}: {
  object: WorkObject;
  kind: ObjectKind;
  /** Lookup for resolving cited ids to labels. */
  citable: Map<string, CitableItem>;
  canEdit: boolean;
  onEdit?: () => void;
  onDelete?: () => void;
  isBusy?: boolean;
  extraHeader?: React.ReactNode;
  /**
   * Per-object assistant actions — "Challenge this", "Explain why". Passed in
   * rather than built here so this stays a presentational card, and offered on
   * the card because that is the trigger App Spec §13.11-13.12 specifies.
   */
  aiActions?: React.ReactNode;
}) {
  // Only withdrawal freezes an object now — see StickyNote for the argument.
  const withdrawn = object.state === "archived";
  const citedEntries = Object.entries(object.evidence).filter(([, ids]) => (ids ?? []).length > 0);

  return (
    <div className={cn("px-4 py-3", isBusy && "opacity-60")}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="mb-1 flex flex-wrap items-center gap-1.5">
            <FactorStatePill state={object.state} />
            {object.generated_by !== "human" && (
              <span className="rounded border border-border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
                {object.generated_by}
              </span>
            )}
            {extraHeader}
          </div>

          {object.title && <p className="text-sm font-medium">{object.title}</p>}
          {object.description && (
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{object.description}</p>
          )}

          {kind.fields.map((f) => {
            const v = object.fields[f.name];
            if (v === null || v === undefined || v === "") return null;
            return (
              <p key={f.name} className="mt-1.5 text-xs">
                <span className="label-caps">{f.label}</span>{" "}
                <span className="text-muted-foreground">{String(v)}</span>
              </p>
            );
          })}

          {citedEntries.length > 0 && (
            <div className="mt-2 border-l-2 border-border pl-2.5">
              <p className="label-caps">Evidence</p>
              <ul className="mt-1 space-y-0.5">
                {citedEntries.flatMap(([, ids]) =>
                  (ids ?? []).map((id) => (
                    <li key={id} className="text-xs text-muted-foreground">
                      · {citable.get(id)?.label ?? <span className="italic">(no longer available)</span>}
                    </li>
                  )),
                )}
              </ul>
            </div>
          )}

          <p className="mt-1.5 font-mono text-[10px] text-muted-foreground">
            {new Date(object.created_at).toLocaleDateString()}
          </p>

          {aiActions}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {/* The approve/reject pair stood here. Removed with approval (UAT
              a.iv, 2026-12-03): publishing a report is now the only gate on
              what reaches an executive, so there is no per-object decision
              for a card to offer. */}
          {canEdit && !withdrawn && onEdit && (
            <Button size="icon" variant="ghost" className="size-7" onClick={onEdit} aria-label="Edit">
              <Pencil className="size-3.5" />
            </Button>
          )}
          {canEdit && !withdrawn && onDelete && (
            <Button
              size="icon"
              variant="ghost"
              className="size-7 text-muted-foreground hover:text-destructive"
              onClick={onDelete}
              disabled={isBusy}
              aria-label="Delete"
            >
              {isBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
