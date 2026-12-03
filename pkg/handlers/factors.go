// Factors: the generic replacement for SWOT "artifacts" — App Spec §6.6's
// SWOT Discovery screens, generalized to any methodology's capture stage.
//
// The lifecycle here is `draft -> submitted -> archived`, shared with every
// other object kind and stated once in pkg/objects/lifecycle.go. Approval was
// removed on 2026-12-03 (UAT a.iv): publishing a report is now the only gate.
package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"swot-tows/pkg/audit"
	"swot-tows/pkg/auth"
	"swot-tows/pkg/authz"
	"swot-tows/pkg/httpctx"
	"swot-tows/pkg/objects"
	"swot-tows/pkg/response"
	"swot-tows/pkg/weights"
)

// reviewerRoles is facilitator-or-analyst, named once rather than as scattered
// string literals. Two things still ask it, and the name is accurate for both:
// reviewing a REPORT (the only gate left after approval was removed), and
// whether the caller may edit content somebody else wrote — App Spec §3.17,
// which is what loadFactorForWrite enforces below.
var reviewerRoles = []string{"facilitator", "analyst"}

type Factor struct {
	ID          string  `json:"id"`
	WorkshopID  string  `json:"workshop_id"`
	CategoryKey string  `json:"category_key"`
	Title       string  `json:"title"`
	Description *string `json:"description"`
	CreatedBy   *string `json:"created_by"`
	// CreatedByName is the author's display name, joined here rather than
	// looked up per note by the client — the capture board puts initials on
	// every sticky, so N notes must not mean N round trips.
	CreatedByName *string `json:"created_by_name"`
	State         string  `json:"state"`
	Votes         int     `json:"votes"`
	// `reviewed_by`, `reviewed_at` and `review_note` are NOT returned any more.
	// The columns survive in the database as the historical record of decisions
	// that were really taken (20261203100000 keeps them deliberately), but no
	// reader remains and a factor that was approved now rests at `submitted`
	// like every other — so shipping "reviewed by Jane" beside it would assert
	// a status the product no longer has. A field nothing reads is the defect
	// shape this codebase keeps removing; one that also misleads is worse.
	CreatedAt string `json:"created_at"`
	// BoardPosition is the capture board's hand-set order within a category.
	// Null means never placed by hand, and the board then falls back to
	// creation order. Nothing else reads it — see the migration's note on why
	// a facilitator's arrangement must not outrank the group's votes.
	BoardPosition *int `json:"board_position"`
}

// ListFactors — GET /workshops/{id}/factors?category=strength&state=submitted
//
// Both filters are optional and neither is methodology-aware: `category` is
// matched against whatever categories the workshop's methodology defines.
func ListFactors(w http.ResponseWriter, r *http.Request) {
	r2, ok := httpctx.RequireAuth(w, r)
	if !ok {
		return
	}
	user := httpctx.UserFromContext(r2.Context())
	workshopID := chi.URLParam(r2, "id")
	pool := mustPool(r2, w)
	if pool == nil {
		return
	}

	if _, err := authz.RequireWorkshopRole(r2.Context(), pool, user.ID, workshopID); err != nil {
		writeAuthzErr(w, err)
		return
	}

	query := `
		select f.id, f.workshop_id, mfc.key, f.title, f.description, f.created_by,
		       coalesce(nullif(trim(p.display_name), ''),
		                nullif(trim(coalesce(p.first_name,'') || ' ' || coalesce(p.last_name,'')), ''),
		                p.email) as created_by_name,
		       f.state,
		       coalesce((select sum(w.value) from public.weights w
		                 where w.object_id = f.id and w.weight_key = 'vote'), 0)::int as votes,
		       f.created_at, f.board_position
		from public.factors f
		join public.methodology_factor_categories mfc on mfc.id = f.factor_category_id
		left join public.profiles p on p.id = f.created_by
		where f.workshop_id = $1`
	args := []interface{}{workshopID}

	if category := r2.URL.Query().Get("category"); category != "" {
		args = append(args, category)
		query += ` and mfc.key = $2`
	}
	if state := r2.URL.Query().Get("state"); state != "" {
		args = append(args, state)
		if len(args) == 2 {
			query += ` and f.state = $2`
		} else {
			query += ` and f.state = $3`
		}
	}

	// Highest-voted first so the prioritize stage gets a ranked list for free;
	// creation order breaks ties for the capture stage.
	query += ` order by votes desc, f.created_at desc`

	rows, err := pool.Query(r2.Context(), query, args...)
	if err != nil {
		failDB(w, err)
		return
	}
	defer rows.Close()

	factors := []Factor{}
	for rows.Next() {
		var f Factor
		var createdAt time.Time
		if err := rows.Scan(&f.ID, &f.WorkshopID, &f.CategoryKey, &f.Title, &f.Description, &f.CreatedBy,
			&f.CreatedByName, &f.State, &f.Votes, &createdAt,
			&f.BoardPosition); err != nil {
			failDB(w, err)
			return
		}
		// Same tie as the object handler — see the note there. The capture
		// board's "oldest note at the top" rule was silently violated for any
		// two notes created in the same second, which is what happens when a
		// facilitator pastes several or accepts a batch of AI suggestions.
		f.CreatedAt = createdAt.Format(time.RFC3339Nano)
		factors = append(factors, f)
	}
	response.OK(w, factors)
}

type createFactorBody struct {
	CategoryKey string  `json:"category_key"`
	Title       string  `json:"title"`
	Description *string `json:"description"`
}

// CreateFactor — POST /workshops/{id}/factors. App Spec §3.17: Create=Yes for
// Participant+. Title required, capped at MaxFactorTitle.
func CreateFactor(w http.ResponseWriter, r *http.Request) {
	r2, ok := httpctx.RequireAuth(w, r)
	if !ok {
		return
	}
	user := httpctx.UserFromContext(r2.Context())
	workshopID := chi.URLParam(r2, "id")
	pool := mustPool(r2, w)
	if pool == nil {
		return
	}

	if _, err := authz.RequireWorkshopRole(r2.Context(), pool, user.ID, workshopID); err != nil {
		writeAuthzErr(w, err)
		return
	}

	var body createFactorBody
	if err := json.NewDecoder(r2.Body).Decode(&body); err != nil {
		response.Fail(w, response.CodeValidationError, "invalid request body")
		return
	}
	title := strings.TrimSpace(body.Title)
	if msg := validateFactorTitle(title); msg != "" {
		response.Fail(w, response.CodeValidationError, msg)
		return
	}

	var categoryID string
	err := pool.QueryRow(r2.Context(), `
		select mfc.id from public.methodology_factor_categories mfc
		join public.workshops w on w.methodology_id = mfc.methodology_id
		where w.id = $1 and mfc.key = $2`, workshopID, body.CategoryKey,
	).Scan(&categoryID)
	if err != nil {
		response.Fail(w, response.CodeValidationError, "unknown factor category for this workshop's methodology")
		return
	}

	// Resolve the open activity for this stage, if one exists, so the factor
	// is linked to it (mirrors the existing activities.stage_id relationship).
	var activityID *string
	pool.QueryRow(r2.Context(), `
		select a.id from public.activities a
		join public.methodology_stages ms on ms.id = a.stage_id
		join public.methodology_factor_categories mfc on mfc.key = $2 and mfc.methodology_id = ms.methodology_id
		where a.workshop_id = $1 and (ms.config->>'factor_category_key') = $2
		limit 1`, workshopID, body.CategoryKey,
	).Scan(&activityID)

	var id string
	err = pool.QueryRow(r2.Context(), `
		insert into public.factors (workshop_id, activity_id, factor_category_id, title, description, created_by, state)
		values ($1, $2, $3, $4, $5, $6, 'submitted')
		returning id`,
		workshopID, activityID, categoryID, title, body.Description, user.ID,
	).Scan(&id)
	if err != nil {
		failDB(w, err)
		return
	}

	audit.Record(r2.Context(), pool, user.ID, "factor.created", "factor", id, "", "submitted", map[string]interface{}{
		"workshop_id": workshopID, "category_key": body.CategoryKey,
	})
	response.Created(w, map[string]string{"id": id})
}

type updateFactorBody struct {
	Title       *string `json:"title"`
	Description *string `json:"description"`
	// CategoryKey moves a factor to another category — what dragging a sticky
	// note into a different quadrant does on the capture board. Omitted leaves
	// it where it is. Resolved through the workshop's own methodology, exactly
	// as CreateFactor does, so a key from a different methodology is refused.
	CategoryKey *string `json:"category_key"`
}

// UpdateFactor — PATCH /workshops/{id}/factors/{factorId}.
//
// An author may edit their own factor; a facilitator or analyst may edit any
// factor in the workshop (App Spec §3.17, enforced in loadFactorForWrite).
//
// NOTHING IS FROZEN BY STATE HERE ANY MORE. Until 2026-12-03 an approved or
// rejected factor could only be reworded by a reviewer, and not recategorised
// at all, so that an approval always referred to text somebody had actually
// approved. With approval removed there is no such promise left to keep, and a
// freeze whose justification has gone is a guard that cannot fire. The author
// check is what remains, and it is the real one — it is also the fix for the
// drag that silently sprang back (UAT c.ii).
func UpdateFactor(w http.ResponseWriter, r *http.Request) {
	ctx, pool, user, f, ok := loadFactorForWrite(w, r)
	if !ok {
		return
	}

	var body updateFactorBody
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		response.Fail(w, response.CodeValidationError, "invalid request body")
		return
	}

	// AN ARCHIVED NOTE IS THE ONE THING STILL REFUSED, and this is not a
	// remnant of approval — it is what `archived` means. Deduplicate and Fix
	// folds a duplicate into it and stores the before-state so the merge can be
	// undone; editing a folded note afterwards would make that undo restore
	// text nobody ever wrote. Withdrawn work is kept, not edited.
	if f.state == objects.StateArchived {
		response.Fail(w, response.CodeInvalidStateTransition,
			"This note has been withdrawn. Restore it first if you want to change it.")
		return
	}

	title := f.title
	if body.Title != nil {
		title = strings.TrimSpace(*body.Title)
		if msg := validateFactorTitle(title); msg != "" {
			response.Fail(w, response.CodeValidationError, msg)
			return
		}
	}
	description := f.description
	if body.Description != nil {
		trimmed := strings.TrimSpace(*body.Description)
		if trimmed == "" {
			description = nil
		} else {
			description = &trimmed
		}
	}

	// Moving between categories. Refused above for a decided factor, so this
	// path only ever sees one still open for review.
	categoryID := ""
	if body.CategoryKey != nil {
		key := strings.TrimSpace(*body.CategoryKey)
		if key == "" {
			response.Fail(w, response.CodeValidationError, "category_key cannot be empty")
			return
		}
		err := pool.QueryRow(ctx, `
			select mfc.id from public.methodology_factor_categories mfc
			join public.workshops w on w.methodology_id = mfc.methodology_id
			where w.id = $1 and mfc.key = $2`, f.workshopID, key,
		).Scan(&categoryID)
		if errors.Is(err, pgx.ErrNoRows) {
			response.Fail(w, response.CodeValidationError,
				"unknown factor category for this workshop's methodology")
			return
		}
		if err != nil {
			failDB(w, err)
			return
		}
	}

	if categoryID != "" {
		// The activity is re-pointed too, so the factor belongs to the stage
		// that captures its new category rather than the one it came from.
		if _, err := pool.Exec(ctx, `
			update public.factors
			set title = $2, description = $3, factor_category_id = $4,
			    activity_id = (
			      select a.id from public.activities a
			      join public.methodology_stages ms on ms.id = a.stage_id
			      where a.workshop_id = $5 and (ms.config->>'factor_category_key') = $6
			      limit 1)
			where id = $1`,
			f.id, title, description, categoryID, f.workshopID, strings.TrimSpace(*body.CategoryKey)); err != nil {
			failDB(w, err)
			return
		}
	} else if _, err := pool.Exec(ctx,
		`update public.factors set title = $2, description = $3 where id = $1`,
		f.id, title, description); err != nil {
		failDB(w, err)
		return
	}

	meta := map[string]interface{}{"workshop_id": f.workshopID}
	if body.CategoryKey != nil {
		meta["moved_to_category"] = strings.TrimSpace(*body.CategoryKey)
	}
	// A CORRECTION BY SOMEBODY ELSE RECORDS WHAT THE NOTE USED TO SAY.
	//
	// The author's own edits can be read against their own note, but a
	// facilitator rewording somebody else's is a change to what another person
	// put on the wall, and the trail has to carry the wording that was there.
	// Keyed on authorship rather than on state, which is what it was always
	// really about: the previous version keyed it on `decided`, so the day
	// approval went away the record would have quietly stopped capturing it.
	if f.createdBy == nil || *f.createdBy != user.ID {
		meta["corrected_by_other"] = true
		meta["previous_title"] = f.title
		if f.description != nil {
			meta["previous_description"] = *f.description
		}
	}
	audit.Record(ctx, pool, user.ID, "factor.updated", "factor", f.id, f.state, f.state, meta)
	response.OK(w, map[string]string{"id": f.id})
}

// DeleteFactor — DELETE /workshops/{id}/factors/{factorId}. Same authority
// rule as editing; votes cascade away with the row.
func DeleteFactor(w http.ResponseWriter, r *http.Request) {
	ctx, pool, user, f, ok := loadFactorForWrite(w, r)
	if !ok {
		return
	}

	// See delete_blockers.go: `synthesis_factors.factor_id` cascades, so a note
	// that is part of a theme would be removed from it silently.
	refused, err := refuseDeleteIfDepended(ctx, pool, w, "factor", "note", f.id)
	if err != nil {
		failDB(w, err)
		return
	}
	if refused {
		return
	}

	// Weights carry no foreign key to the object — the reference is polymorphic
	// across five tables — so they must be removed explicitly. Without this the
	// rows survive their factor and keep counting towards a participant's
	// budget, so deleting a factor you voted on silently spends those votes
	// forever.
	if err := weights.DeleteForObject(ctx, pool, f.workshopID, f.id); err != nil {
		failDB(w, err)
		return
	}

	if _, err := pool.Exec(ctx, `delete from public.factors where id = $1`, f.id); err != nil {
		failDB(w, err)
		return
	}

	audit.Record(ctx, pool, user.ID, "factor.deleted", "factor", f.id, f.state, "deleted", map[string]interface{}{
		"workshop_id": f.workshopID, "title": f.title,
	})
	response.OK(w, map[string]string{"id": f.id})
}

type setFactorOrderBody struct {
	CategoryKey string   `json:"category_key"`
	FactorIDs   []string `json:"factor_ids"`
}

// SetFactorOrder — PUT /workshops/{id}/factors/order
//
// The facilitator's hand-set order for one category on the capture board:
// dragging a note above or below another one. Physically this is sliding a
// sticky into a different place in the column, which is a thing only the
// person running the room does to the shared wall.
//
// FACILITATOR ONLY, and this is a real boundary rather than an affordance —
// unlike "who may add to which panel". The wall is shared, and a participant
// silently rearranging what everyone else is looking at is not a contribution,
// it is an edit to the room.
//
// THE WHOLE CATEGORY IS SENT, NOT ONE MOVE. Positions are then rewritten
// 0..n-1 in one transaction, so the operation is idempotent, needs no
// fractional-index rebalancing, and cannot leave two notes claiming one slot
// if two facilitators drag at the same time — the second write simply wins
// whole. Omitting a note from the list is not a way to hide it: an id that
// does not belong to this workshop and category is refused outright.
func SetFactorOrder(w http.ResponseWriter, r *http.Request) {
	r2, ok := httpctx.RequireAuth(w, r)
	if !ok {
		return
	}
	user := httpctx.UserFromContext(r2.Context())
	workshopID := chi.URLParam(r2, "id")
	pool := mustPool(r2, w)
	if pool == nil {
		return
	}
	if _, err := authz.RequireWorkshopRole(r2.Context(), pool, user.ID, workshopID, "facilitator"); err != nil {
		writeAuthzErr(w, err)
		return
	}

	var body setFactorOrderBody
	if err := json.NewDecoder(r2.Body).Decode(&body); err != nil {
		response.Fail(w, response.CodeValidationError, "invalid request body")
		return
	}
	categoryKey := strings.TrimSpace(body.CategoryKey)
	if categoryKey == "" {
		response.Fail(w, response.CodeValidationError, "category_key is required")
		return
	}
	if len(body.FactorIDs) == 0 {
		response.Fail(w, response.CodeValidationError, "factor_ids is required")
		return
	}

	// A duplicated id would make two slots claim one note and silently drop
	// another from the order. Caught here rather than producing a half-applied
	// arrangement.
	seen := map[string]bool{}
	for _, id := range body.FactorIDs {
		if seen[id] {
			response.Fail(w, response.CodeValidationError, "the same note appears twice in this order")
			return
		}
		seen[id] = true
	}

	var categoryID string
	err := pool.QueryRow(r2.Context(), `
		select mfc.id from public.methodology_factor_categories mfc
		join public.workshops w on w.methodology_id = mfc.methodology_id
		where w.id = $1 and mfc.key = $2`, workshopID, categoryKey,
	).Scan(&categoryID)
	if errors.Is(err, pgx.ErrNoRows) {
		response.Fail(w, response.CodeValidationError,
			"unknown factor category for this workshop's methodology")
		return
	}
	if err != nil {
		failDB(w, err)
		return
	}

	tx, err := pool.Begin(r2.Context())
	if err != nil {
		failDB(w, err)
		return
	}
	defer func() { _ = tx.Rollback(r2.Context()) }()

	// Scoped by workshop AND category in the UPDATE itself, so a factor id
	// belonging to another workshop matches no row — the count check below
	// then refuses the whole request rather than reordering what it could.
	placed := 0
	for i, id := range body.FactorIDs {
		tag, err := tx.Exec(r2.Context(), `
			update public.factors
			set board_position = $4
			where id = $1 and workshop_id = $2 and factor_category_id = $3`,
			id, workshopID, categoryID, i)
		if err != nil {
			failDB(w, err)
			return
		}
		placed += int(tag.RowsAffected())
	}
	if placed != len(body.FactorIDs) {
		response.Fail(w, response.CodeValidationError,
			"One of those notes is not in this category of this workshop. Nothing was reordered.")
		return
	}

	if err := tx.Commit(r2.Context()); err != nil {
		failDB(w, err)
		return
	}

	// The order itself is not recorded in the audit row: it is presentation,
	// it changes often during a live session, and a full id list per drag
	// would bury the decisions that matter in the trail.
	audit.Record(r2.Context(), pool, user.ID, "factor.reordered", "factor_category", categoryID, "", "", map[string]interface{}{
		"workshop_id": workshopID, "category_key": categoryKey, "notes": len(body.FactorIDs),
	})
	response.OK(w, map[string]interface{}{"category_key": categoryKey, "ordered": len(body.FactorIDs)})
}

// ---- shared helpers ----

// MaxFactorTitle is the one place the cap is stated. Every form that writes a
// factor reads it from here (the client mirrors it in src/lib/limits.ts), so
// the browser and the server cannot drift into disagreeing about what fits.
//
// 500 OVERRIDES BOTH SPEC NUMBERS, DELIBERATELY. Wireframe §2.11 says 120 and
// App Spec §6.6 says 250; 120 shipped. UAT found it too short for the way
// people actually write a note in a live session — a capture note is often a
// full sentence with its qualifier, and 120 characters truncates mid-thought,
// which pushes the real content into a description nobody reads on the wall.
// Raised on the user's explicit instruction (2026-11-03). The display cost is
// paid in StickyNote: a note sizes itself to its content and stops growing at
// roughly a square, with the remainder behind a "Show more" rather than either
// clipped silently or allowed to make the wall unscannable.
const MaxFactorTitle = 500

// MaxObjectTitle caps a theme's, insight's or recommendation's title
// (mirrored in src/lib/limits.ts). Deliberately shorter than a note's: a note
// is something somebody said and may be a whole sentence, while an object's
// title is a NAME chosen for a group of them.
const MaxObjectTitle = 200

func validateFactorTitle(title string) string {
	if title == "" {
		return "Title is required."
	}
	// Runes, not bytes — a cap counted in bytes refuses fewer characters in
	// every language that needs more than one byte per character.
	if len([]rune(title)) > MaxFactorTitle {
		return fmt.Sprintf("Title must be %d characters or fewer.", MaxFactorTitle)
	}
	return ""
}

type factorRow struct {
	id          string
	workshopID  string
	title       string
	description *string
	state       string
	createdBy   *string
}

// loadFactorForWrite resolves the factor named in the URL and authorizes the
// caller to modify it: a facilitator or analyst may modify any factor in the
// workshop, anyone else only their own (App Spec §3.17). Writes the error
// envelope and returns ok=false on failure.
//
// THIS IS THE RULE THE CAPTURE BOARD HAS TO MIRROR. Until 2026-12-02 the board
// offered the drag to everybody, Go refused it here, the optimistic move rolled
// back and the note sprang home in silence — indistinguishable from a broken
// feature (UAT c.ii). `isMine` in CaptureBoard.tsx answers the same question
// before anything is sent.
func loadFactorForWrite(w http.ResponseWriter, r *http.Request) (
	context.Context, *pgxpool.Pool, *auth.User, factorRow, bool,
) {
	var empty factorRow

	r2, ok := httpctx.RequireAuth(w, r)
	if !ok {
		return nil, nil, nil, empty, false
	}
	ctx := r2.Context()
	user := httpctx.UserFromContext(ctx)
	workshopID := chi.URLParam(r2, "id")
	factorID := chi.URLParam(r2, "factorId")

	pool := mustPool(r2, w)
	if pool == nil {
		return nil, nil, nil, empty, false
	}

	role, err := authz.RequireWorkshopRole(ctx, pool, user.ID, workshopID)
	if err != nil {
		writeAuthzErr(w, err)
		return nil, nil, nil, empty, false
	}

	var f factorRow
	err = pool.QueryRow(ctx, `
		select id, workshop_id, title, description, state, created_by
		from public.factors where id = $1 and workshop_id = $2`,
		factorID, workshopID,
	).Scan(&f.id, &f.workshopID, &f.title, &f.description, &f.state, &f.createdBy)
	if errors.Is(err, pgx.ErrNoRows) {
		response.Fail(w, response.CodeNotFound, "factor not found in this workshop")
		return nil, nil, nil, empty, false
	}
	if err != nil {
		failDB(w, err)
		return nil, nil, nil, empty, false
	}

	isReviewer := false
	for _, rr := range reviewerRoles {
		if role == rr {
			isReviewer = true
			break
		}
	}
	isAuthor := f.createdBy != nil && *f.createdBy == user.ID
	if !isReviewer && !isAuthor {
		response.Fail(w, response.CodeForbidden, "you can only modify factors you created")
		return nil, nil, nil, empty, false
	}

	return ctx, pool, user, f, true
}
