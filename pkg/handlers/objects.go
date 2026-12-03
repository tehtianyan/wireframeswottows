// Generic handlers for every reviewable object kind — syntheses (themes),
// factor relationships (the TOWS matrix), insights and recommendations.
//
// One implementation serves all four, driven by pkg/objects. Adding a fifth
// kind is a registry entry, and a methodology that wants a synthesize stage
// gets these endpoints without any code.
//
// SQL here is assembled from identifiers in the registry, never from request
// input. The only values that reach the database do so as bound parameters.
package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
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

// Object is the wire shape shared by every kind. Kind-specific columns live
// under Fields so one struct serves all four.
type Object struct {
	ID              string   `json:"id"`
	WorkshopID      string   `json:"workshop_id"`
	Kind            string   `json:"kind"`
	Title           *string  `json:"title"`
	Description     *string  `json:"description"`
	State           string   `json:"state"`
	GeneratedBy     string   `json:"generated_by"`
	ConfidenceScore *float64 `json:"confidence_score"`
	CreatedBy       *string  `json:"created_by"`
	// No `reviewed_by`/`reviewed_at`/`review_note` — see the note on Factor.
	// The columns remain as the historical record; nothing reads them, and
	// every object now rests at `submitted`, so returning them would assert a
	// status the product no longer has.
	CreatedAt string                 `json:"created_at"`
	Fields    map[string]interface{} `json:"fields"`
	// Evidence maps a cited kind to the ids this object cites.
	Evidence map[string][]string `json:"evidence"`
	// Set only for kinds with a Pairing (the relationship matrix).
	SourceID           *string `json:"source_id,omitempty"`
	TargetID           *string `json:"target_id,omitempty"`
	RelationshipTypeID *string `json:"relationship_type_id,omitempty"`
	// Set only for a kind with a TypeCol of its own — an initiative belongs
	// to one TOWS quadrant. A paired kind reports the same id through
	// RelationshipTypeID above; both populate that one field, so a client
	// asking "which quadrant is this in?" gets one answer for both kinds.

	// ParentID is the containing object, for a kind with a ParentRef — the
	// initiative an action sits under. Null is legal and ordinary: the seven
	// other methodologies group nothing.
	ParentID *string `json:"parent_id,omitempty"`
	// BoardPosition is the facilitator's hand-set rank, null until they drag.
	// Sent to every client rather than sorted server-side, so the report and
	// the matrix order identically without a second ORDER BY to keep in step.
	BoardPosition *int `json:"board_position,omitempty"`
	// Which kind each endpoint is — "factor" or "synthesis".
	//
	// REPORTED PER ROW, NOT PER STAGE, and that is the point. SWOT-TOWS pairs
	// themes from 2026-11-06 onwards, but relationships already created pair
	// FACTORS, and they are analysis somebody did. Reading the pair kind from
	// the stage's current config would have made every one of them render with
	// two empty endpoints — work silently disappearing from the matrix, which
	// is the shape of defect this codebase keeps finding. So the row says what
	// it joins, and the matrix labels it accordingly.
	//
	// PER ENDPOINT, NOT PER ROW, SINCE a.ix (2026-12-03). A single `pairs_kind`
	// could describe a row only while both ends had to match; with the axes
	// ranking notes and themes together a pair can be one of each, and a field
	// that cannot describe half its rows is worse than two that always can.
	SourceKind *string `json:"source_kind,omitempty"`
	TargetKind *string `json:"target_kind,omitempty"`
}

// pairingColumns returns the extra columns a paired kind selects, in order.
//
// EVERY target's columns, not just the configured one — see Object.PairsKind.
// The order is Pairing.TargetKeys()' stable order and scanObject depends on it.
func pairingColumns(kind *objects.Kind) []string {
	if kind.Pairing == nil {
		return nil
	}
	cols := []string{}
	for _, key := range kind.Pairing.TargetKeys() {
		t := kind.Pairing.Targets[key]
		cols = append(cols, t.SourceCol, t.TargetCol)
	}
	return append(cols, kind.Pairing.TypeCol)
}

// structuralColumns returns the columns that place an object in the structure
// — the config row it belongs to, its container, and its hand-set rank.
//
// Separate from pairingColumns because a kind may have any combination: an
// initiative has a type column and a rank but no pair and no parent; an
// action has a parent and a rank; a relationship has a pair. The order here
// is the order scanObject reads them in, and the two must not drift.
func structuralColumns(kind *objects.Kind) []string {
	cols := []string{}
	if kind.TypeCol != "" {
		cols = append(cols, kind.TypeCol)
	}
	if kind.Parent != nil {
		cols = append(cols, kind.Parent.Column)
	}
	if kind.Ordered {
		cols = append(cols, "board_position")
	}
	return cols
}

// ListObjectKinds — GET /object-kinds. The catalogue the UI builds its forms
// from, so no screen hardcodes what a recommendation's fields are.
func ListObjectKinds(w http.ResponseWriter, r *http.Request) {
	r2, ok := httpctx.RequireAuth(w, r)
	if !ok {
		return
	}
	_ = r2
	response.OK(w, objects.All())
}

// kindFromRoute resolves the {kind} URL segment to a registry entry.
func kindFromRoute(w http.ResponseWriter, r *http.Request) (*objects.Kind, bool) {
	k, err := objects.ByRoute(chi.URLParam(r, "kind"))
	if err != nil {
		response.Fail(w, response.CodeNotFound, err.Error())
		return nil, false
	}
	return k, true
}

// sharedColumns returns the columns present on every reviewable object table
// for this kind. `description` is not universal — factor_relationships uses
// `narrative` instead — so it is included only where the column exists.
func sharedColumns(kind *objects.Kind) []string {
	cols := []string{"id", "workshop_id", "title"}
	if kind.HasDescription {
		cols = append(cols, "description")
	}
	return append(cols, "state", "generated_by", "confidence_score",
		"created_by", "created_at")
}

// ListObjects — GET /workshops/{id}/{kind}?state=submitted
func ListObjects(w http.ResponseWriter, r *http.Request) {
	r2, ok := httpctx.RequireAuth(w, r)
	if !ok {
		return
	}
	kind, ok := kindFromRoute(w, r2)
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

	cols := append(sharedColumns(kind), kind.FieldNames()...)
	cols = append(cols, pairingColumns(kind)...)
	cols = append(cols, structuralColumns(kind)...)
	query := fmt.Sprintf(`select %s from public.%s where workshop_id = $1`,
		strings.Join(cols, ", "), kind.Table)
	args := []interface{}{workshopID}
	if state := r2.URL.Query().Get("state"); state != "" {
		args = append(args, state)
		query += ` and state = $2`
	}
	query += ` order by created_at desc`

	rows, err := pool.Query(r2.Context(), query, args...)
	if err != nil {
		failDB(w, err)
		return
	}

	out := []Object{}
	ids := []string{}
	for rows.Next() {
		obj, err := scanObject(rows, kind)
		if err != nil {
			rows.Close()
			failDB(w, err)
			return
		}
		out = append(out, *obj)
		ids = append(ids, obj.ID)
	}
	rows.Close()

	if err := attachEvidence(r2.Context(), pool, kind, out, ids); err != nil {
		failDB(w, err)
		return
	}
	response.OK(w, out)
}

func scanObject(rows pgx.Rows, kind *objects.Kind) (*Object, error) {
	var o Object
	var createdAt time.Time
	fieldVals := make([]interface{}, len(kind.Fields))

	dest := []interface{}{&o.ID, &o.WorkshopID, &o.Title}
	if kind.HasDescription {
		dest = append(dest, &o.Description)
	}
	dest = append(dest, &o.State, &o.GeneratedBy, &o.ConfidenceScore,
		&o.CreatedBy, &createdAt)
	for i := range kind.Fields {
		dest = append(dest, &fieldVals[i])
	}
	// One source/target pair per possible target kind, in TargetKeys() order,
	// then the relationship type. Exactly one SOURCE column and exactly one
	// TARGET column are populated on any row — the DB CHECK makes anything
	// else unrepresentable — but since a.ix they need not be the same kind's.
	var pairKeys []string
	var pairVals [][2]*string
	if kind.Pairing != nil {
		pairKeys = kind.Pairing.TargetKeys()
		pairVals = make([][2]*string, len(pairKeys))
		for i := range pairKeys {
			dest = append(dest, &pairVals[i][0], &pairVals[i][1])
		}
		dest = append(dest, &o.RelationshipTypeID)
	}
	// structuralColumns' order, exactly.
	if kind.TypeCol != "" {
		dest = append(dest, &o.RelationshipTypeID)
	}
	if kind.Parent != nil {
		dest = append(dest, &o.ParentID)
	}
	if kind.Ordered {
		dest = append(dest, &o.BoardPosition)
	}
	if err := rows.Scan(dest...); err != nil {
		return nil, err
	}
	// THE TWO HALVES ARE READ SEPARATELY. The first version broke out of the
	// loop on the first populated COLUMN PAIR, which is correct only while both
	// ends are the same kind: a note-to-theme row populates `source_factor_id`
	// in one pair and `target_synthesis_id` in another, and stopping at the
	// first would have reported the target as null — the endpoint silently
	// missing from the matrix.
	for i, key := range pairKeys {
		k := key
		if pairVals[i][0] != nil && o.SourceID == nil {
			o.SourceID, o.SourceKind = pairVals[i][0], &k
		}
		if pairVals[i][1] != nil && o.TargetID == nil {
			o.TargetID, o.TargetKind = pairVals[i][1], &k
		}
	}

	o.Kind = kind.Key
	// SECOND PRECISION TIES, AND A TIE INVERTS THE ORDER.
	//
	// `time.RFC3339` prints no fraction, so two rows created in the same
	// second come back with identical strings. Every client that sorts
	// oldest-first then falls through to a stable sort, which preserves the
	// API's own `created_at desc` — and the two appear NEWEST first, which is
	// exactly backwards. Found by looking at a screenshot: two initiatives
	// typed seconds apart rendered in reverse.
	//
	// RFC3339Nano keeps the same shape and adds the fraction Postgres already
	// stores. Clients parse it with Date() or compare it lexically; both are
	// unaffected, because the fraction sorts correctly as text.
	o.CreatedAt = createdAt.Format(time.RFC3339Nano)
	o.Fields = map[string]interface{}{}
	for i, f := range kind.Fields {
		o.Fields[f.Name] = fieldVals[i]
	}
	o.Evidence = map[string][]string{}
	for _, e := range kind.Evidence {
		o.Evidence[e.CitesKind] = []string{}
	}
	return &o, nil
}

// attachEvidence fills in each object's cited ids with one query per link
// table rather than one per object.
func attachEvidence(ctx context.Context, pool *pgxpool.Pool, kind *objects.Kind, out []Object, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	byID := map[string]*Object{}
	for i := range out {
		byID[out[i].ID] = &out[i]
	}
	for _, link := range kind.Evidence {
		q := fmt.Sprintf(`select %s, %s from public.%s where %s = any($1)`,
			link.SelfCol, link.OtherCol, link.Table, link.SelfCol)
		rows, err := pool.Query(ctx, q, ids)
		if err != nil {
			return err
		}
		for rows.Next() {
			var self, other string
			if err := rows.Scan(&self, &other); err != nil {
				rows.Close()
				return err
			}
			if o := byID[self]; o != nil {
				o.Evidence[link.CitesKind] = append(o.Evidence[link.CitesKind], other)
			}
		}
		rows.Close()
	}
	return nil
}

type writeObjectBody struct {
	Title       *string                `json:"title"`
	Description *string                `json:"description"`
	Fields      map[string]interface{} `json:"fields"`
	// Evidence replaces the object's citations wholesale when present.
	Evidence map[string][]string `json:"evidence"`
	// Paired kinds only.
	SourceID            *string `json:"source_id"`
	TargetID            *string `json:"target_id"`
	RelationshipTypeKey *string `json:"relationship_type_key"`
	// The containing object, for a kind with a ParentRef. A pointer so that
	// "not supplied" stays distinct from "cleared" on a PATCH — the same
	// reason brandingBody uses pointers and reviewAIBody.Index became one.
	ParentID *string `json:"parent_id"`
}

// CreateObject — POST /workshops/{id}/{kind}
func CreateObject(w http.ResponseWriter, r *http.Request) {
	r2, ok := httpctx.RequireAuth(w, r)
	if !ok {
		return
	}
	kind, ok := kindFromRoute(w, r2)
	if !ok {
		return
	}
	user := httpctx.UserFromContext(r2.Context())
	workshopID := chi.URLParam(r2, "id")
	pool := mustPool(r2, w)
	if pool == nil {
		return
	}
	// THE KIND SAYS WHO MAY WRITE IT, not one list for all five. A participant
	// groups notes into themes (that is the participant flow's Stage 1) and
	// still may not author an insight or a recommendation.
	if _, err := authz.RequireWorkshopRole(r2.Context(), pool, user.ID, workshopID, kind.Contributors()...); err != nil {
		writeAuthzErr(w, err)
		return
	}

	var body writeObjectBody
	if err := json.NewDecoder(r2.Body).Decode(&body); err != nil {
		response.Fail(w, response.CodeValidationError, "invalid request body")
		return
	}

	id, msg, err := insertObject(r2.Context(), pool, kind, workshopID, user.ID, &body, "human", nil)
	if msg != "" {
		response.Fail(w, response.CodeValidationError, msg)
		return
	}
	if err != nil {
		failDB(w, err)
		return
	}

	audit.Record(r2.Context(), pool, user.ID, kind.Key+".created", kind.Key, id, "", "submitted",
		map[string]interface{}{"workshop_id": workshopID})
	response.Created(w, map[string]string{"id": id})
}

// requireStageForKind refuses an object whose kind the workshop's methodology
// has no stage for.
//
// The registry says what an insight IS; the methodology says whether this
// workshop interprets anything at all. Both have to agree before a row is
// written, or a methodology's declared shape is advisory rather than enforced.
func requireStageForKind(ctx context.Context, pool *pgxpool.Pool, kind *objects.Kind,
	workshopID string) (string, error) {

	// Every way the kind can reach a stage: the type that produces it, plus
	// each hosting rule. An initiative has no stage of its own and is created
	// inside a relate stage, so a single-value check would refuse every one.
	//
	// A HOSTING RULE MAY REQUIRE A CONFIG KEY, and that is what keeps this
	// from leaking: "a relate stage" would have handed initiatives and
	// in-cell actions to Business Model Canvas and Transformation Planning,
	// neither of which asked for them. "A relate stage that DECLARES actions"
	// is something a methodology opts into.
	rules := kind.StageRules()
	if len(rules) == 0 {
		return fmt.Sprintf("A %s cannot be created in any stage.",
			strings.ToLower(kind.Label)), nil
	}

	for _, rule := range rules {
		var exists bool
		// The config condition is expressed in SQL rather than by loading the
		// stage and checking in Go, so a methodology with ten stages costs
		// one round trip either way and the rule cannot be half-applied.
		q := `
			select exists (
				select 1
				from public.methodology_stages s
				join public.workshops w on w.methodology_id = s.methodology_id
				where w.id = $1 and s.stage_type = $2
				  and ($3 = '' or s.config ? $3)
			)`
		if err := pool.QueryRow(ctx, q, workshopID, rule.StageType,
			rule.RequiresConfigKey).Scan(&exists); err != nil {
			return "", err
		}
		if exists {
			return "", nil
		}
	}

	// SAY THE TRUE THING, which is not always "there is no such stage".
	//
	// Business Model Canvas HAS a relate stage; what it does not have is a
	// relate stage that declares initiatives. The first version of this
	// message told it that it had no relate stage at all — false, and the
	// kind of confident wrong diagnosis that sends somebody to fix the thing
	// that was never broken. Same failure as blaming missing SMTP for what
	// was really a rate limit.
	//
	// So: name the kind's own stage when it has one (a methodology with no
	// recommend stage is not doing recommendations, and mentioning the
	// hosting route would only invite the reader to wonder which they were
	// supposed to have). For a kind that NO stage produces, the honest
	// statement is that the methodology does not use it.
	plural := strings.ToLower(kind.Label) + "s"
	if kind.StageType == "" {
		return fmt.Sprintf(
			"This workshop's methodology does not use %s — no stage declares them.",
			plural), nil
	}
	return fmt.Sprintf(
		"This workshop's methodology has no %s stage, so it cannot hold %s.",
		kind.StageType, plural), nil
}

// resolveParent checks that a declared parent exists IN THIS WORKSHOP.
//
// Scoped by workshop_id in the query, not filtered afterwards: a parent id
// from another workshop must be a validation failure and never a row that
// quietly links two workshops' content together. Same rule as expandEvidence
// and the AI's object context.
func resolveParent(ctx context.Context, pool *pgxpool.Pool, kind *objects.Kind,
	workshopID string, parentID *string) (*string, string, error) {

	if kind.Parent == nil || parentID == nil || strings.TrimSpace(*parentID) == "" {
		return nil, "", nil
	}
	id := strings.TrimSpace(*parentID)
	var ok bool
	err := pool.QueryRow(ctx, fmt.Sprintf(
		`select exists (select 1 from public.%s where id = $1 and workshop_id = $2)`,
		kind.Parent.Table), id, workshopID).Scan(&ok)
	if err != nil {
		return nil, "", err
	}
	if !ok {
		return nil, fmt.Sprintf("That %s is not part of this workshop.",
			strings.ToLower(kind.Parent.Kind)), nil
	}
	return &id, "", nil
}

// resolveTypeCol turns a relationship-type KEY into its id for a kind scoped
// to one config row (an initiative lives in one TOWS quadrant).
//
// Scoped through the workshop's own methodology, so a key belonging to a
// different methodology resolves to nothing rather than to another
// methodology's quadrant.
func resolveTypeCol(ctx context.Context, pool *pgxpool.Pool, workshopID string,
	typeKey *string) (string, string, error) {

	if typeKey == nil || strings.TrimSpace(*typeKey) == "" {
		return "", "A relationship type is required.", nil
	}
	var id string
	err := pool.QueryRow(ctx, `
		select t.id
		from public.methodology_relationship_types t
		join public.workshops w on w.methodology_id = t.methodology_id
		where w.id = $1 and t.key = $2`, workshopID, strings.TrimSpace(*typeKey)).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "Unknown relationship type for this workshop's methodology.", nil
	}
	if err != nil {
		return "", "", err
	}
	return id, "", nil
}

// insertObject is the single path by which any analysis object is created.
//
// AI-accepted suggestions go through here too, with generatedBy "ai", so an
// AI suggestion cannot bypass the validation a human's input gets: the same
// pairing rules, the same evidence-belongs-to-this-workshop check, the same
// "submitted" starting state. App Spec §12.19 — AI output is never final and
// never self-approving.
//
// Returns (id, userFacingValidationMessage, internalError).
func insertObject(ctx context.Context, pool *pgxpool.Pool, kind *objects.Kind,
	workshopID, userID string, body *writeObjectBody, generatedBy string, sourceAIOutputID *string,
) (string, string, error) {

	// The workshop's methodology must actually have a stage that produces this
	// kind. Without this check a methodology could accumulate objects no stage
	// renders and no report shows: PESTLE deliberately ends at implications,
	// and was nonetheless accepting recommendations.
	//
	// Relationships were already refused, but only because their type lookup
	// fails for a methodology with no relationship types — a different
	// mechanism that happened to cover one case out of four.
	if msg, err := requireStageForKind(ctx, pool, kind, workshopID); err != nil {
		return "", "", err
	} else if msg != "" {
		return "", msg, nil
	}

	title := trimPtr(body.Title)
	if kind.TitleRequired && (title == nil || *title == "") {
		return "", "Title is required.", nil
	}
	if title != nil && len([]rune(*title)) > MaxObjectTitle {
		return "", fmt.Sprintf("Title must be %d characters or fewer.", MaxObjectTitle), nil
	}

	// Only for a kind whose column is NOT NULL — otherwise the caller gets a
	// raw Postgres error with a SQLSTATE in it. This used to read
	// `if kind.HasDescription`, on the stated assumption that the column is
	// NOT NULL wherever it exists; `syntheses.description` is nullable, so the
	// check invented a requirement for themes that no other layer had. See
	// objects.Kind.DescriptionRequired.
	if kind.HasDescription && kind.DescriptionRequired {
		if d := trimPtr(body.Description); d == nil {
			label := kind.DescriptionLabel
			if label == "" {
				label = "Description"
			}
			return "", fmt.Sprintf("%s is required.", label), nil
		}
	}

	fieldVals, msg := coerceFields(kind, body.Fields)
	if msg != "" {
		return "", msg, nil
	}
	if msg := applyExclusivePairs(kind, fieldVals); msg != "" {
		return "", msg, nil
	}
	if msg, err := requireMemberFields(ctx, pool, kind, workshopID, fieldVals); err != nil {
		return "", "", err
	} else if msg != "" {
		return "", msg, nil
	}
	if msg := validateEvidence(kind, body.Evidence); msg != "" {
		return "", msg, nil
	}

	cols := []string{"workshop_id", "title", "created_by", "state", "generated_by"}
	args := []interface{}{workshopID, title, userID, "submitted", generatedBy}
	if kind.HasDescription {
		cols = append(cols, "description")
		args = append(args, trimPtr(body.Description))
	}
	if sourceAIOutputID != nil {
		cols = append(cols, "source_ai_output_id")
		args = append(args, *sourceAIOutputID)
	}
	for _, f := range kind.Fields {
		if v, present := fieldVals[f.Name]; present {
			cols = append(cols, f.Name)
			args = append(args, v)
		}
	}

	if kind.Pairing != nil {
		// EACH ENDPOINT PICKS ITS OWN COLUMN. The other columns are left NULL,
		// which the DB CHECK still requires — but per HALF now (UAT a.ix): one
		// source column and one target column, independently, so a note paired
		// against a theme is a legal row and a row with two sources or no
		// target remains unrepresentable.
		p, msg := resolvePairing(ctx, pool, kind, workshopID, body)
		if msg != "" {
			return "", msg, nil
		}
		cols = append(cols, p.SourceCol, p.TargetCol, kind.Pairing.TypeCol)
		args = append(args, p.SourceID, p.TargetID, p.TypeID)
	}

	// A kind scoped to a config row rather than to a pair — an initiative
	// belongs to one quadrant. NOT NULL in the schema, so a missing key is
	// refused here with a sentence instead of reaching Postgres.
	if kind.TypeCol != "" {
		typeID, msg, err := resolveTypeCol(ctx, pool, workshopID, body.RelationshipTypeKey)
		if err != nil {
			return "", "", err
		}
		if msg != "" {
			return "", msg, nil
		}
		cols = append(cols, kind.TypeCol)
		args = append(args, typeID)
	}

	// The container, when one was named. Deliberately NOT required: the
	// column is nullable, because seven methodologies group nothing and the
	// Recommendations stage creates actions with no initiative at all.
	// Inventing a requirement the schema does not have is what made stacking
	// two notes impossible for a week — see Kind.DescriptionRequired.
	if kind.Parent != nil {
		parentID, msg, err := resolveParent(ctx, pool, kind, workshopID, body.ParentID)
		if err != nil {
			return "", "", err
		}
		if msg != "" {
			return "", msg, nil
		}
		if parentID != nil {
			cols = append(cols, kind.Parent.Column)
			args = append(args, *parentID)
		}
	}

	placeholders := make([]string, len(args))
	for i := range args {
		placeholders[i] = fmt.Sprintf("$%d", i+1)
	}

	var id string
	err := pool.QueryRow(ctx, fmt.Sprintf(
		`insert into public.%s (%s) values (%s) returning id`,
		kind.Table, strings.Join(cols, ", "), strings.Join(placeholders, ", ")),
		args...).Scan(&id)
	if err != nil {
		return "", "", err
	}

	if err := replaceEvidence(ctx, pool, kind, id, workshopID, body.Evidence); err != nil {
		return "", err.Error(), nil
	}
	return id, "", nil
}

// UpdateObject — PATCH /workshops/{id}/{kind}/{objectId}
func UpdateObject(w http.ResponseWriter, r *http.Request) {
	ctx, pool, kind, user, row, ok := loadObjectForWrite(w, r)
	if !ok {
		return
	}
	// NOTHING IS FROZEN BY STATE HERE ANY MORE except withdrawal. Approval was
	// removed (UAT a.iv) and with it the promise that an approved wording stays
	// as approved, so the freeze that kept that promise has nothing left to
	// keep. `archived` is a different rule and stays: Deduplicate and Fix folds
	// a duplicate into it and stores the before-state, so editing a folded item
	// afterwards would make the undo restore text nobody wrote.
	if row.state == objects.StateArchived {
		response.Fail(w, response.CodeInvalidStateTransition,
			"This "+strings.ToLower(kind.Label)+" has been withdrawn. "+
				"Restore it first if you want to change it.")
		return
	}

	var body writeObjectBody
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		response.Fail(w, response.CodeValidationError, "invalid request body")
		return
	}

	sets := []string{}
	args := []interface{}{}
	add := func(col string, v interface{}) {
		args = append(args, v)
		sets = append(sets, fmt.Sprintf("%s = $%d", col, len(args)))
	}
	if body.Title != nil {
		t := trimPtr(body.Title)
		if kind.TitleRequired && (t == nil || *t == "") {
			response.Fail(w, response.CodeValidationError, "Title is required.")
			return
		}
		add("title", t)
	}
	if body.Description != nil && kind.HasDescription {
		d := trimPtr(body.Description)
		// Same asymmetry as the create path: clearing a theme's description is
		// legal, clearing an insight's is a NOT NULL violation, and a SQLSTATE
		// is not an answer to give somebody editing a form.
		if kind.DescriptionRequired && d == nil {
			label := kind.DescriptionLabel
			if label == "" {
				label = "Description"
			}
			response.Fail(w, response.CodeValidationError, fmt.Sprintf("%s is required.", label))
			return
		}
		add("description", d)
	}
	fieldVals, msg := coerceFields(kind, body.Fields)
	if msg != "" {
		response.Fail(w, response.CodeValidationError, msg)
		return
	}
	// Same two rules as the create path, from the same helpers. The PATCH case
	// is the one that matters most for the pair: naming an owner on a card
	// that already carries a typed name must replace it, not collide with the
	// CHECK and hand back a SQLSTATE.
	if msg := applyExclusivePairs(kind, fieldVals); msg != "" {
		response.Fail(w, response.CodeValidationError, msg)
		return
	}
	if msg, err := requireMemberFields(ctx, pool, kind, row.workshopID, fieldVals); err != nil {
		failDB(w, err)
		return
	} else if msg != "" {
		response.Fail(w, response.CodeValidationError, msg)
		return
	}
	for _, f := range kind.Fields {
		if v, present := fieldVals[f.Name]; present {
			add(f.Name, v)
		}
	}

	// Moving an action from one initiative to another — dragging a card
	// between headings in the same quadrant. Only when the key was SENT, so a
	// PATCH that changes the title does not silently unparent the action.
	if body.ParentID != nil && kind.Parent != nil {
		if strings.TrimSpace(*body.ParentID) == "" {
			add(kind.Parent.Column, nil)
		} else {
			parentID, msg, err := resolveParent(ctx, pool, kind, row.workshopID, body.ParentID)
			if err != nil {
				failDB(w, err)
				return
			}
			if msg != "" {
				response.Fail(w, response.CodeValidationError, msg)
				return
			}
			add(kind.Parent.Column, parentID)
		}
	}

	if len(sets) > 0 {
		args = append(args, row.id)
		if _, err := pool.Exec(ctx, fmt.Sprintf(`update public.%s set %s where id = $%d`,
			kind.Table, strings.Join(sets, ", "), len(args)), args...); err != nil {
			failDB(w, err)
			return
		}
	}

	if body.Evidence != nil {
		if msg := validateEvidence(kind, body.Evidence); msg != "" {
			response.Fail(w, response.CodeValidationError, msg)
			return
		}
		if err := replaceEvidence(ctx, pool, kind, row.id, row.workshopID, body.Evidence); err != nil {
			response.Fail(w, response.CodeValidationError, err.Error())
			return
		}
	}

	audit.Record(ctx, pool, user.ID, kind.Key+".updated", kind.Key, row.id, row.state, row.state,
		map[string]interface{}{"workshop_id": row.workshopID})
	response.OK(w, map[string]string{"id": row.id})
}

// DeleteObject — DELETE /workshops/{id}/{kind}/{objectId}
func DeleteObject(w http.ResponseWriter, r *http.Request) {
	ctx, pool, kind, user, row, ok := loadObjectForWrite(w, r)
	if !ok {
		return
	}
	// See delete_blockers.go. This matters most for an initiative, where
	// `recommendations.initiative_id` cascades: deleting one heading would
	// delete every action filed under it and report a 200.
	refused, err := refuseDeleteIfDepended(ctx, pool, w, kind.Key, strings.ToLower(kind.Label), row.id)
	if err != nil {
		failDB(w, err)
		return
	}
	if refused {
		return
	}

	// Same as factors: a weight has no foreign key back to its object, so it
	// outlives the row unless removed here — and an orphan still counts.
	if err := weights.DeleteForObject(ctx, pool, row.workshopID, row.id); err != nil {
		failDB(w, err)
		return
	}

	if _, err := pool.Exec(ctx, fmt.Sprintf(`delete from public.%s where id = $1`, kind.Table), row.id); err != nil {
		failDB(w, err)
		return
	}
	audit.Record(ctx, pool, user.ID, kind.Key+".deleted", kind.Key, row.id, row.state, "deleted",
		map[string]interface{}{"workshop_id": row.workshopID})
	response.OK(w, map[string]string{"id": row.id})
}

// ---- helpers ----

// contributorRoles is the rule for things that are NOT registry object kinds:
// building and publishing reports, and running an AI function.
//
// OBJECT KINDS NO LONGER READ THIS (2026-11-14) — each one declares its own
// through `objects.Kind.Contributors()`, because the answer stopped being the
// same for all of them when participants began grouping notes into themes.
// Reaching for this var in an object handler would quietly re-close that.
// It stays identical to objects.DefaultContributorRoles by construction.
var contributorRoles = objects.DefaultContributorRoles

type setObjectOrderBody struct {
	// The initiative whose actions these are, or the quadrant whose
	// initiatives these are. Optional: a kind with neither a parent nor a
	// type column is ordered across the whole workshop.
	ScopeID *string  `json:"scope_id"`
	IDs     []string `json:"ids"`
}

// SetObjectOrder — PUT /workshops/{id}/{kind}/order
//
// The facilitator's running order: dragging actions into priority sequence in
// front of the room, or dragging the initiative headings within a quadrant.
//
// FACILITATOR ONLY, and a real boundary rather than an affordance. The matrix
// is what the whole room is looking at, and a participant silently resequencing
// it is an edit to the room, not a contribution.
//
// THIS ORDER IS AUTHORITATIVE, WHICH IS THE OPPOSITE OF THE CAPTURE BOARD'S
// RULE, and the difference is deliberate. `factors.board_position` is read by
// the capture board ONLY — never by the leaderboard or the report — because
// tidying a wall of notes is not the group's priority decision and must not
// outrank their votes. Here the user asked for exactly that and gave the
// reason: the facilitator ranks "even if it disagrees with the aggregated
// ranking during a live discussion". Ranking actions in front of the room IS
// the decision, taken by a named person who can be asked why.
// So both numbers survive: this order, and the 1-5 average on each card. The
// disagreement is shown rather than resolved, which is the point.
//
// THE WHOLE SCOPE IS SENT, NOT ONE MOVE — positions rewritten 0..n-1 in one
// transaction, so it is idempotent, needs no fractional-index rebalancing,
// and two facilitators dragging at once resolve to one arrangement instead of
// interleaving. Same shape as SetFactorOrder.
func SetObjectOrder(w http.ResponseWriter, r *http.Request) {
	r2, ok := httpctx.RequireAuth(w, r)
	if !ok {
		return
	}
	kind, ok := kindFromRoute(w, r2)
	if !ok {
		return
	}
	if !kind.Ordered {
		response.Fail(w, response.CodeValidationError,
			fmt.Sprintf("A %s has no hand-set order.", strings.ToLower(kind.Label)))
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

	var body setObjectOrderBody
	if err := json.NewDecoder(r2.Body).Decode(&body); err != nil {
		response.Fail(w, response.CodeValidationError, "invalid request body")
		return
	}
	if len(body.IDs) == 0 {
		response.Fail(w, response.CodeValidationError, "ids is required")
		return
	}
	// A duplicated id would make two slots claim one card and silently drop
	// another out of the order.
	seen := map[string]bool{}
	for _, id := range body.IDs {
		if seen[id] {
			response.Fail(w, response.CodeValidationError,
				"the same item appears twice in this order")
			return
		}
		seen[id] = true
	}

	// Scope the UPDATE itself rather than filtering afterwards, so an id from
	// another workshop — or from another quadrant — matches no row and the
	// count check below refuses the whole request instead of reordering the
	// part it recognised.
	where := "id = $1 and workshop_id = $2"
	scopeArgs := []interface{}{}
	if body.ScopeID != nil && strings.TrimSpace(*body.ScopeID) != "" {
		col := kind.TypeCol
		if col == "" && kind.Parent != nil {
			col = kind.Parent.Column
		}
		if col == "" {
			response.Fail(w, response.CodeValidationError,
				fmt.Sprintf("A %s is not scoped, so scope_id does not apply.",
					strings.ToLower(kind.Label)))
			return
		}
		where += fmt.Sprintf(" and %s = $4", col)
		scopeArgs = append(scopeArgs, strings.TrimSpace(*body.ScopeID))
	}

	tx, err := pool.Begin(r2.Context())
	if err != nil {
		failDB(w, err)
		return
	}
	defer func() { _ = tx.Rollback(r2.Context()) }()

	stmt := fmt.Sprintf(`update public.%s set board_position = $3 where %s`, kind.Table, where)
	placed := 0
	for i, id := range body.IDs {
		args := append([]interface{}{id, workshopID, i}, scopeArgs...)
		tag, err := tx.Exec(r2.Context(), stmt, args...)
		if err != nil {
			failDB(w, err)
			return
		}
		placed += int(tag.RowsAffected())
	}
	if placed != len(body.IDs) {
		response.Fail(w, response.CodeValidationError,
			"that order names something that is not in this workshop")
		return
	}
	if err := tx.Commit(r2.Context()); err != nil {
		failDB(w, err)
		return
	}

	audit.Record(r2.Context(), pool, user.ID, kind.Key+".reordered", kind.Key, "", "", "",
		map[string]interface{}{"workshop_id": workshopID, "count": len(body.IDs)})
	response.OK(w, map[string]interface{}{"ordered": len(body.IDs)})
}

type objectRow struct {
	id         string
	workshopID string
	state      string
	createdBy  *string
}

func loadObjectForWrite(w http.ResponseWriter, r *http.Request) (
	context.Context, *pgxpool.Pool, *objects.Kind, *auth.User, objectRow, bool,
) {
	var empty objectRow
	r2, ok := httpctx.RequireAuth(w, r)
	if !ok {
		return nil, nil, nil, nil, empty, false
	}
	kind, ok := kindFromRoute(w, r2)
	if !ok {
		return nil, nil, nil, nil, empty, false
	}
	ctx := r2.Context()
	user := httpctx.UserFromContext(ctx)
	workshopID := chi.URLParam(r2, "id")
	objectID := chi.URLParam(r2, "objectId")

	pool := mustPool(r2, w)
	if pool == nil {
		return nil, nil, nil, nil, empty, false
	}
	// Same rule as the create path, from the same place — editing a theme you
	// made by stacking two notes has to be as open as making it was, or the
	// gesture half works.
	if _, err := authz.RequireWorkshopRole(ctx, pool, user.ID, workshopID, kind.Contributors()...); err != nil {
		writeAuthzErr(w, err)
		return nil, nil, nil, nil, empty, false
	}

	var row objectRow
	err := pool.QueryRow(ctx, fmt.Sprintf(
		`select id, workshop_id, state, created_by from public.%s where id = $1 and workshop_id = $2`,
		kind.Table), objectID, workshopID,
	).Scan(&row.id, &row.workshopID, &row.state, &row.createdBy)
	if errors.Is(err, pgx.ErrNoRows) {
		response.Fail(w, response.CodeNotFound, "not found in this workshop")
		return nil, nil, nil, nil, empty, false
	}
	if err != nil {
		failDB(w, err)
		return nil, nil, nil, nil, empty, false
	}
	return ctx, pool, kind, user, row, true
}

// relatePairsKinds returns the registry keys a workshop's relate stage pairs.
//
// From `methodology_stages.config->'pairs'`, defaulting to the Pairing's own
// default. Methodology config, so SWOT-TOWS pairs themes while Business Model
// Canvas and Transformation Planning go on pairing factors with no code aware
// of either.
//
// A LIST OR A STRING, AND BOTH HAVE TO KEEP WORKING (UAT a.ix, 2026-12-03).
// `"pairs": "synthesis"` is what three deployed methodologies' config says, and
// a migration that rewrote them all to arrays would have had to run before the
// code that reads arrays — so every pairing in between would have been refused.
// jsonb_typeof decides, and a scalar is read as a one-element list.
func relatePairsKinds(ctx context.Context, pool *pgxpool.Pool, kind *objects.Kind,
	workshopID string) ([]string, error) {

	var raw []byte
	err := pool.QueryRow(ctx, `
		select case jsonb_typeof(s.config->'pairs')
		         when 'array'  then s.config->'pairs'
		         when 'string' then jsonb_build_array(s.config->'pairs')
		         else null
		       end
		from public.methodology_stages s
		join public.workshops w on w.methodology_id = s.methodology_id
		where w.id = $1 and s.stage_type = $2
		order by s.sequence_number
		limit 1`, workshopID, kind.StageType).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		// requireStageForKind has already refused this case with a better
		// message; the default keeps us from returning no target at all.
		return []string{kind.Pairing.DefaultTarget}, nil
	}
	if err != nil {
		return nil, err
	}
	if len(raw) == 0 {
		return []string{kind.Pairing.DefaultTarget}, nil
	}
	var keys []string
	if err := json.Unmarshal(raw, &keys); err != nil {
		return nil, err
	}
	if len(keys) == 0 {
		return []string{kind.Pairing.DefaultTarget}, nil
	}
	return keys, nil
}

// resolvedPair is where one relationship's endpoints go and what they are.
//
// THE COLUMNS ARE PER ENDPOINT, not per stage, which is the whole of the
// platform change behind a.ix. A note paired against a theme writes
// `source_factor_id` and `target_synthesis_id`, so one target kind could not
// have supplied both column names.
type resolvedPair struct {
	SourceCol, TargetCol   string
	SourceKind, TargetKind string
	SourceID, TargetID     string
	TypeID                 string
}

// resolvePairing validates a paired kind's endpoints and relationship type,
// and reports WHICH columns the endpoints belong in.
//
// The category rule is the interesting part and it is entirely config-driven:
// methodology_relationship_types says an "so" relationship runs from a
// strength to an opportunity, so pairing a weakness into an SO cell is
// refused without this file knowing what SO, strength or opportunity mean. A
// methodology with different pairings gets its own rules for free.
//
// A THEME'S CATEGORY IS DERIVED FROM ITS NOTES (2026-11-06). `syntheses` has no
// category column, because whether a theme may span categories is a
// methodology question the engine deliberately refuses to answer. So the
// category comes from the factors the theme cites, which also keeps it correct
// when notes are regrouped. A theme spanning two categories has no single one
// and is REFUSED with both named — not silently resolved to the first, and not
// reported as "invalid category", which would send somebody looking for a
// mistake they did not make.
// EACH ENDPOINT IS RESOLVED ON ITS OWN (UAT a.ix, 2026-12-03). The stage says
// which kinds it ADMITS; which kind an endpoint IS comes from finding the id.
// That is what lets the top-rated items of a category be notes and themes
// ranked together and still be pairable against one another.
func resolvePairing(ctx context.Context, pool *pgxpool.Pool, kind *objects.Kind,
	workshopID string, body *writeObjectBody) (out resolvedPair, msg string) {

	pairsKinds, err := relatePairsKinds(ctx, pool, kind, workshopID)
	if err != nil {
		return out, err.Error()
	}
	admitted := kind.Pairing.TargetsFor(pairsKinds)
	admittedNouns := kind.Pairing.NounsFor(admitted)

	if body.SourceID == nil || body.TargetID == nil || body.RelationshipTypeKey == nil {
		return out, "source_id, target_id and relationship_type_key are all required."
	}
	if *body.SourceID == *body.TargetID {
		return out, "A relationship must join two different things."
	}

	var srcCat, tgtCat string
	for _, p := range []struct {
		id    string
		cat   *string
		col   *string
		kindP *string
		which string
		isSrc bool
	}{
		{*body.SourceID, &srcCat, &out.SourceCol, &out.SourceKind, "source", true},
		{*body.TargetID, &tgtCat, &out.TargetCol, &out.TargetKind, "target", false},
	} {
		// WHICH ADMITTED KIND IS THIS? Asked of the admitted set in a stable
		// order, so a mixed stage resolves deterministically. An id can only be
		// in one of these tables anyway — they are separate uuid primary keys —
		// so the order decides nothing but the SQL's shape.
		var found objects.PairTarget
		var foundKey string
		for _, key := range kind.Pairing.TargetKeys() {
			t, ok := admitted[key]
			if !ok {
				continue
			}
			var exists bool
			if err := pool.QueryRow(ctx, fmt.Sprintf(
				`select exists (select 1 from public.%s where id = $1 and workshop_id = $2)`,
				t.Table), p.id, workshopID).Scan(&exists); err != nil {
				return out, err.Error()
			}
			if exists {
				found, foundKey = t, key
				break
			}
		}
		if foundKey == "" {
			// WRONG KIND IS NOT WRONG WORKSHOP, and saying so matters.
			// Passing a factor id to a stage that pairs themes used to be
			// refused with "Both themes must belong to this workshop" — the id
			// IS in the workshop, so that sends somebody checking membership
			// for a problem that is really "this stage pairs themes now".
			// Same family as explainMailFailure blaming missing SMTP for a rate
			// limit: name the actual cause or quote nothing.
			for _, key := range kind.Pairing.TargetKeys() {
				if _, ok := admitted[key]; ok {
					continue
				}
				other := kind.Pairing.Targets[key]
				var isOther bool
				if err := pool.QueryRow(ctx, fmt.Sprintf(
					`select exists (select 1 from public.%s where id = $1 and workshop_id = $2)`,
					other.Table), p.id, workshopID).Scan(&isOther); err == nil && isOther {
					return out, fmt.Sprintf(
						"The %s is a %s, but this stage pairs %s.", p.which, other.Noun, admittedNouns)
				}
			}
			return out, fmt.Sprintf("Both ends must be %s in this workshop.", admittedNouns)
		}
		*p.col = found.SourceCol
		if !p.isSrc {
			*p.col = found.TargetCol
		}
		*p.kindP = foundKey

		cats, err := categoriesOf(ctx, pool, found, p.id, workshopID)
		if err != nil {
			return out, err.Error()
		}
		switch len(cats) {
		case 1:
			*p.cat = cats[0]
		case 0:
			return out, fmt.Sprintf(
				"The %s %s has no category yet — a theme takes its category from the notes it groups, so it needs at least one.",
				p.which, found.Noun)
		default:
			names, err := categoryNames(ctx, pool, cats)
			if err != nil {
				return out, err.Error()
			}
			return out, fmt.Sprintf(
				"The %s %s spans %s, so it has no single category to pair on. Split it, or pair a %s whose notes are all from one category.",
				p.which, found.Noun, strings.Join(names, " and "), found.Noun)
		}
	}

	var wantSrc, wantTgt, typeName string
	err = pool.QueryRow(ctx, `
		select mrt.id::text, coalesce(mrt.source_category_id::text,''), coalesce(mrt.target_category_id::text,''), mrt.name
		from public.methodology_relationship_types mrt
		join public.workshops w on w.methodology_id = mrt.methodology_id
		where w.id = $1 and mrt.key = $2`, workshopID, *body.RelationshipTypeKey,
	).Scan(&out.TypeID, &wantSrc, &wantTgt, &typeName)
	if errors.Is(err, pgx.ErrNoRows) {
		return out, "Unknown relationship type for this workshop's methodology."
	}
	if err != nil {
		return out, err.Error()
	}

	if wantSrc != "" && srcCat != wantSrc {
		return out, fmt.Sprintf("The source %s's category is not valid for %s.",
			kind.Pairing.Targets[out.SourceKind].Noun, typeName)
	}
	if wantTgt != "" && tgtCat != wantTgt {
		return out, fmt.Sprintf("The target %s's category is not valid for %s.",
			kind.Pairing.Targets[out.TargetKind].Noun, typeName)
	}
	out.SourceID, out.TargetID = *body.SourceID, *body.TargetID
	return out, ""
}

// categoriesOf returns the factor categories one endpoint belongs to.
//
// One row for a factor, which has a category column. Zero or more for a theme,
// which does not — see objects.PairTarget.CategoriesSQL. The SQL is a registry
// constant and never request input, the same property the generic SQL builder
// depends on throughout this file.
func categoriesOf(ctx context.Context, pool *pgxpool.Pool, target objects.PairTarget,
	objectID, workshopID string) ([]string, error) {

	rows, err := pool.Query(ctx, target.CategoriesSQL, objectID, workshopID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cats := []string{}
	for rows.Next() {
		var c *string
		if err := rows.Scan(&c); err != nil {
			return nil, err
		}
		// A factor with a null category is possible in the schema; it has no
		// category to pair on, which the caller reports as the zero case.
		if c != nil && *c != "" {
			cats = append(cats, *c)
		}
	}
	return cats, rows.Err()
}

// categoryNames turns category ids into the methodology's own labels, so a
// refusal names "Strengths and Weaknesses" rather than two uuids.
func categoryNames(ctx context.Context, pool *pgxpool.Pool, ids []string) ([]string, error) {
	// `sort_order`, which is what methodology.Load orders categories by —
	// `sequence_number` is methodology_stages' column, and naming it here cost
	// a 42703 that the suite caught at once.
	rows, err := pool.Query(ctx, `
		select name from public.methodology_factor_categories
		where id::text = any($1) order by sort_order`, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	names := []string{}
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err != nil {
			return nil, err
		}
		names = append(names, n)
	}
	return names, rows.Err()
}

func trimPtr(s *string) *string {
	if s == nil {
		return nil
	}
	t := strings.TrimSpace(*s)
	if t == "" {
		return nil
	}
	return &t
}

// applyExclusivePairs makes a kind's "at most one of these two" rules
// unreachable rather than merely refused: setting one side clears the other.
//
// The database states the same rule as a CHECK, which is what protects direct
// SQL — but a CHECK violation surfaces as a SQLSTATE, and nobody filling in a
// form can act on "23514". Supplying BOTH sides with values in ONE request is
// a genuine contradiction and is refused in words.
//
// It mutates `vals` in place and returns a message when the request itself
// contradicts.
func applyExclusivePairs(kind *objects.Kind, vals map[string]interface{}) string {
	for _, pair := range kind.ExclusivePairs {
		a, b := pair[0], pair[1]
		av, aSet := vals[a]
		bv, bSet := vals[b]
		aHas := aSet && av != nil
		bHas := bSet && bv != nil
		if aHas && bHas {
			fa, fb := kind.Field(a), kind.Field(b)
			la, lb := a, b
			if fa != nil {
				la = fa.Label
			}
			if fb != nil {
				lb = fb.Label
			}
			return fmt.Sprintf("Set %s or %s, not both.", la, lb)
		}
		// One side given a value clears the other, INCLUDING on a PATCH that
		// never mentioned it — which is the case the CHECK would otherwise
		// catch: naming a person on a row that already carries a typed name.
		if aHas {
			vals[b] = nil
		} else if bHas {
			vals[a] = nil
		}
	}
	return ""
}

// requireMemberFields checks that every `member`-typed field names somebody on
// THIS workshop's roster.
//
// coerceFields cannot do it: it has no workshop. Without this an owner could
// be any uuid in profiles — somebody from another client's workshop — and the
// foreign key would accept it happily, because the FK only asks whether the
// person exists.
func requireMemberFields(ctx context.Context, pool *pgxpool.Pool, kind *objects.Kind,
	workshopID string, vals map[string]interface{}) (string, error) {

	for _, f := range kind.Fields {
		if f.Type != "member" {
			continue
		}
		v, present := vals[f.Name]
		if !present || v == nil {
			continue
		}
		id, _ := v.(string)
		var ok bool
		err := pool.QueryRow(ctx, `
			select exists (
			  select 1 from public.workshop_members
			  where workshop_id = $1 and user_id = $2)`, workshopID, id).Scan(&ok)
		if err != nil {
			return "", err
		}
		if !ok {
			return fmt.Sprintf("%s must be somebody in this workshop.", f.Label), nil
		}
	}
	return "", nil
}

// coerceFields validates the kind-specific fields and returns only those the
// caller actually supplied, so PATCH can distinguish "unset" from "cleared".
func coerceFields(kind *objects.Kind, in map[string]interface{}) (map[string]interface{}, string) {
	out := map[string]interface{}{}
	if in == nil {
		return out, ""
	}
	for name, raw := range in {
		f := kind.Field(name)
		if f == nil {
			return nil, fmt.Sprintf("unknown field %q for %s", name, kind.Label)
		}
		if raw == nil {
			out[name] = nil
			continue
		}
		switch f.Type {
		case "int":
			n, ok := raw.(float64)
			if !ok {
				return nil, fmt.Sprintf("%s must be a number", f.Label)
			}
			if n != math.Trunc(n) {
				return nil, fmt.Sprintf("%s must be a whole number.", f.Label)
			}
			v := int(n)
			// The bounds are the registry's, not a literal here — a field with
			// none is unbounded. Before this, "Impact (1-10)" was enforced by
			// nothing and a recommendation could be scored 500.
			if f.Min != nil && v < *f.Min {
				return nil, fmt.Sprintf("%s cannot be below %d.", f.Label, *f.Min)
			}
			if f.Max != nil && v > *f.Max {
				return nil, fmt.Sprintf("%s cannot be above %d.", f.Label, *f.Max)
			}
			out[name] = v
		case "decimal":
			// A NUMBER THAT MAY HAVE A FRACTION. Half a person-day is a real
			// estimate, and a value of 0.5 days rounded to 0 or 1 by an `int`
			// field would be silently wrong rather than refused.
			n, ok := raw.(float64)
			if !ok {
				return nil, fmt.Sprintf("%s must be a number", f.Label)
			}
			if math.IsNaN(n) || math.IsInf(n, 0) {
				return nil, fmt.Sprintf("%s must be a number", f.Label)
			}
			if f.Min != nil && n < float64(*f.Min) {
				return nil, fmt.Sprintf("%s cannot be below %d.", f.Label, *f.Min)
			}
			if f.Max != nil && n > float64(*f.Max) {
				return nil, fmt.Sprintf("%s cannot be above %d.", f.Label, *f.Max)
			}
			out[name] = n
		case "date":
			s, ok := raw.(string)
			if !ok {
				return nil, fmt.Sprintf("%s must be a date", f.Label)
			}
			t := strings.TrimSpace(s)
			if t == "" {
				out[name] = nil
				continue
			}
			// ISO ONLY, PARSED RATHER THAN PATTERN-MATCHED. A regex accepts
			// 2026-02-31; time.Parse does not, and the difference is a date
			// the database would then refuse with a SQLSTATE nobody can read.
			if _, err := time.Parse("2006-01-02", t); err != nil {
				return nil, fmt.Sprintf("%s must be a date like 2026-03-31.", f.Label)
			}
			out[name] = t
		case "member":
			// The id is checked against the workshop's roster by the caller,
			// which is the only place that knows which workshop this is. Here
			// it only has to be a string or an explicit clear.
			s, ok := raw.(string)
			if !ok {
				return nil, fmt.Sprintf("%s must be a person", f.Label)
			}
			t := strings.TrimSpace(s)
			if t == "" {
				out[name] = nil
			} else {
				out[name] = t
			}
		case "enum":
			s, ok := raw.(string)
			if !ok {
				return nil, fmt.Sprintf("%s must be text", f.Label)
			}
			if strings.TrimSpace(s) == "" {
				// Clearing an optional enum. A required one is caught by the
				// NOT NULL column, not by refusing the empty string here.
				out[name] = nil
				continue
			}
			valid := false
			for _, o := range f.Options {
				if o == s {
					valid = true
					break
				}
			}
			if !valid {
				return nil, fmt.Sprintf("%s must be one of: %s", f.Label, strings.Join(f.Options, ", "))
			}
			out[name] = s
		default:
			s, ok := raw.(string)
			if !ok {
				return nil, fmt.Sprintf("%s must be text", f.Label)
			}
			t := strings.TrimSpace(s)
			if t == "" {
				out[name] = nil
			} else {
				out[name] = t
			}
		}
	}
	return out, ""
}

func validateEvidence(kind *objects.Kind, evidence map[string][]string) string {
	for citesKind := range evidence {
		if kind.EvidenceFor(citesKind) == nil {
			return fmt.Sprintf("a %s cannot cite %s", strings.ToLower(kind.Label), citesKind)
		}
	}
	return ""
}

// replaceEvidence rewrites this object's citations. Cited ids are checked to
// belong to the same workshop — traceability that pointed at another
// workshop's evidence would be worse than none.
func replaceEvidence(ctx context.Context, pool *pgxpool.Pool, kind *objects.Kind,
	objectID, workshopID string, evidence map[string][]string) error {
	if evidence == nil {
		return nil
	}
	for citesKind, ids := range evidence {
		link := kind.EvidenceFor(citesKind)
		if link == nil {
			return fmt.Errorf("a %s cannot cite %s", strings.ToLower(kind.Label), citesKind)
		}
		if _, err := pool.Exec(ctx, fmt.Sprintf(`delete from public.%s where %s = $1`,
			link.Table, link.SelfCol), objectID); err != nil {
			return err
		}
		for _, id := range ids {
			var belongs bool
			if err := pool.QueryRow(ctx, fmt.Sprintf(
				`select exists(select 1 from public.%s where id = $1 and workshop_id = $2)`,
				link.OtherTable), id, workshopID).Scan(&belongs); err != nil {
				return err
			}
			if !belongs {
				return fmt.Errorf("cited %s does not belong to this workshop", citesKind)
			}
			if _, err := pool.Exec(ctx, fmt.Sprintf(
				`insert into public.%s (%s, %s) values ($1, $2) on conflict do nothing`,
				link.Table, link.SelfCol, link.OtherCol), objectID, id); err != nil {
				return err
			}
		}
	}
	return nil
}
