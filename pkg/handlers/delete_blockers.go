package handlers

// WHAT STOPS A DELETE, now that approval does not (UAT a.iv, 2026-12-03).
//
// Until approval was removed, `DeleteFactor` and `DeleteObject` refused an
// APPROVED row and said "reject it instead so the decision stays on the
// record". That read as a governance rule, and it was doing a second job
// nobody had written down: standing in front of the cascades.
//
// Every citation foreign key in this schema is ON DELETE CASCADE. Read from
// the catalogue rather than assumed, because the whole argument rests on it:
//
//	factors              <- synthesis_factors.factor_id            CASCADE
//	factors              <- factor_relationships.source/target     SET NULL
//	syntheses            <- factor_relationships.source/target     CASCADE
//	syntheses            <- insight_syntheses.synthesis_id         CASCADE
//	factor_relationships <- insight_factor_relationships           CASCADE
//	insights             <- recommendation_insights.insight_id     CASCADE
//	initiatives          <- recommendations.initiative_id          CASCADE  (containment)
//	recommendations      <- actions.recommendation_id              CASCADE  (containment)
//
// So deleting one theme can take a TOWS pairing and an insight's evidence with
// it, and deleting one initiative deletes every action filed under it —
// silently, with a 200 and nothing in the trail but the one row the caller
// asked about. Removing the approval gate without replacing it would have made
// the product materially less safe while every test went on passing, which is
// the shape this codebase keeps finding.
//
// THE REPLACEMENT IS THE RULE THAT WAS ALWAYS THE REAL ONE: something else
// rests on this, so archive it instead of deleting it. `archived` already
// means withdrawn-but-kept — it is what Deduplicate and Fix folds a duplicate
// into, and what `report_stale_citations` fires on — so the alternative the
// refusal offers is a state the product already has, not advice to go away.
//
// CITATION CASCADES ARE THE BUG; CONTAINMENT CASCADES ARE THE DESIGN.
//
// That distinction is the whole rule, and the first version of this file got
// it wrong — it blocked an initiative that still had actions under it, and
// `tows-matrix.js` went red on an assertion that says in its own words why
// the cascade is wanted: "the action is gone too — an orphan would sit in a
// quadrant under no heading". `ParentRef` is CONTAINMENT (an action's
// initiative is a column on the child, exactly one of them), so deleting the
// container is a request to delete what it contains, and the screen says so.
// Only CITATION — the many-to-many link tables that traceability walks — can
// lose somebody else's work without their asking.
//
// So `initiative` and `recommendation` declare no dependants here: their
// children are contained, not cited. Three more judgements worth stating:
//
//   - A theme's OWN MEMBERS are not a blocker. `synthesis_factors` cascading
//     from the synthesis side releases the notes, which is what deleting a
//     theme should do — the capture board's detach already works that way.
//     What blocks is what points at the theme from OUTSIDE it.
//   - An object's EVIDENCE is not a blocker either. An insight cites themes;
//     that is what it points at, not what points at it. Only the reverse
//     direction can lose work. (`cleanupSubjects` reaches the same conclusion
//     for an action's insights.)
//   - A MERGE is not a DELETE. `cleanupSubjects` refuses to fold away an
//     action that has delivery tasks, and that is right there and wrong here:
//     the tidy-up was not asked to destroy anything, while somebody pressing
//     delete on a card was.
//
// Weights are deliberately absent. Both delete paths already call
// `weights.DeleteForObject` on purpose, so the votes go with the row rather
// than outliving it — that is existing, considered behaviour and not something
// this gate should start refusing.

import (
	"context"
	"fmt"
	"net/http"

	"github.com/jackc/pgx/v5/pgxpool"

	"swot-tows/pkg/response"
)

// a dependant: one table that would lose rows if the object were deleted, and
// the sentence to put in front of a person who tried.
type dependant struct {
	table  string // table to count in
	column string // its column holding the object's id
	reason string // "...is paired in the strategy matrix", etc.
}

// dependantsFor returns what rests on an object of this kind. The keys are
// `pkg/objects` registry keys plus "factor", which predates the registry.
func dependantsFor(kind string) []dependant {
	switch kind {
	case "factor":
		return []dependant{
			{"synthesis_factors", "factor_id", "is part of a theme"},
		}
	case "synthesis":
		return []dependant{
			{"factor_relationships", "source_synthesis_id", "is paired in the strategy matrix"},
			{"factor_relationships", "target_synthesis_id", "is paired in the strategy matrix"},
			{"insight_syntheses", "synthesis_id", "is cited by an insight"},
		}
	case "factor_relationship":
		return []dependant{
			{"insight_factor_relationships", "factor_relationship_id", "is cited by an insight"},
		}
	case "insight":
		return []dependant{
			{"recommendation_insights", "insight_id", "is cited by a recommendation"},
		}
		// `initiative` and `recommendation` are deliberately absent — see the
		// containment-versus-citation note above. An initiative's actions and an
		// action's delivery tasks are CONTAINED by it, so they go with it.
	}
	return nil
}

// deleteBlocker reports why an object may not be deleted, or "" if it may.
//
// It also covers `report_section_items`, which is every kind's blocker and the
// only one with NO foreign key at all: its `object_id` is polymorphic, so a
// deleted object leaves a citation pointing at nothing. That is worse than a
// cascade rather than better — the row survives, the stale-citation view's
// lateral join finds no state for it and drops it, and a published report ends
// up quoting something the alert cannot report as withdrawn.
func deleteBlocker(ctx context.Context, pool *pgxpool.Pool, kind, objectID string) (string, error) {
	for _, d := range dependantsFor(kind) {
		var n int
		// Table and column names come from the switch above and never from
		// request input — the same rule the generic object SQL builder depends
		// on.
		q := fmt.Sprintf(`select count(*) from public.%s where %s = $1`, d.table, d.column)
		if err := pool.QueryRow(ctx, q, objectID).Scan(&n); err != nil {
			return "", err
		}
		if n > 0 {
			return d.reason, nil
		}
	}

	var n int
	if err := pool.QueryRow(ctx, `
		select count(*) from public.report_section_items
		where object_kind = $1 and object_id = $2`, kind, objectID).Scan(&n); err != nil {
		return "", err
	}
	if n > 0 {
		return "appears in a report", nil
	}
	return "", nil
}

// refuseDeleteIfDepended writes the refusal and reports whether it did.
//
// ONE SENTENCE, NAMING THE REASON AND THE WAY FORWARD. The message this
// replaces said "reject it instead", which stopped being an action anybody
// could take; archiving is, and it is on the same screen.
func refuseDeleteIfDepended(ctx context.Context, pool *pgxpool.Pool, w http.ResponseWriter,
	kind, label, objectID string) (bool, error) {

	reason, err := deleteBlocker(ctx, pool, kind, objectID)
	if err != nil {
		return false, err
	}
	if reason == "" {
		return false, nil
	}
	response.Fail(w, response.CodeInvalidStateTransition, fmt.Sprintf(
		"This %s %s, so deleting it would take that with it. "+
			"Archive it instead — it stays on the record and stops counting.",
		label, reason))
	return true, nil
}
