// Weights — the generic mechanism behind voting and scoring.
//
// Nothing here knows what is being weighed or on what scale. The definitions
// come from the workshop's methodology, so a methodology that rates risks 1-5
// and one that spends 20 votes run through the same two handlers. See
// pkg/weights for why voting is expressed as a weight rather than beside one.
package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"swot-tows/pkg/audit"
	"swot-tows/pkg/authz"
	"swot-tows/pkg/httpctx"
	"swot-tows/pkg/methodology"
	"swot-tows/pkg/objects"
	"swot-tows/pkg/response"
	"swot-tows/pkg/weights"
)

// WeightsResponse is everything the prioritization or scoring UI needs to
// render: what this methodology defines, what the caller has set, and what
// each object totals across everyone.
type WeightsResponse struct {
	Definitions []weights.Definition `json:"definitions"`
	Mine        []weights.Value      `json:"mine"`
	Totals      []weights.Aggregate  `json:"totals"`
	// Spent is the caller's used budget per budget-constrained weight key, so
	// the UI can show remaining without re-summing.
	Spent map[string]float64 `json:"spent"`
	// SpentByCategory is the same figure split per factor category, for a
	// budget counted per category rather than per workshop (UAT b.vii).
	// Present only for those weights; a workshop-scoped budget is fully
	// answered by Spent, and returning it twice in two shapes would invite a
	// screen to read whichever it happened to reach for.
	SpentByCategory map[string]map[string]float64 `json:"spent_by_category"`
	// Participation is the GROUP's figures per weight key — how many people
	// have allocated and how much. It is what turns a per-object voter count
	// into a statement about agreement: 3 backers out of 4 contributors is
	// consensus, 3 out of 20 is not, and a total alone cannot tell them apart.
	Participation map[string]weights.Participation `json:"participation"`
}

// weightTargetTable resolves the URL's {kind} segment — which is a route like
// "insights" on the generic object path, but "factors" on the factor path — to
// a table and a registry key. Factors are not in the object registry (they
// have their own handlers), so they are named here explicitly rather than
// being absent, which would make factors unweighable.
func weightTargetTable(kind string) (string, string, error) {
	if kind == "factor" || kind == "factors" {
		return "factors", "factor", nil
	}
	k, err := objects.ByRoute(kind)
	if err != nil {
		if k2, err2 := objects.ByKey(kind); err2 == nil {
			return k2.Table, k2.Key, nil
		}
		return "", "", err
	}
	return k.Table, k.Key, nil
}

// GetWeights — GET /workshops/{id}/weights
func GetWeights(w http.ResponseWriter, r *http.Request) {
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

	m, err := methodology.LoadForWorkshop(r2.Context(), pool, workshopID)
	if err != nil {
		failDB(w, err)
		return
	}

	defs := applyWorkshopBudgetOverride(r2.Context(), pool, workshopID, m.Weights)

	mine, err := weights.LoadValues(r2.Context(), pool, workshopID, user.ID)
	if err != nil {
		failDB(w, err)
		return
	}
	totals, err := weights.LoadAggregates(r2.Context(), pool, workshopID, defs)
	if err != nil {
		failDB(w, err)
		return
	}

	spent := map[string]float64{}
	for i := range defs {
		if defs[i].ConstraintType == weights.ConstraintBudget {
			spent[defs[i].Key] = 0
		}
	}
	for _, v := range mine {
		if _, isBudget := spent[v.WeightKey]; isBudget {
			spent[v.WeightKey] += v.Value
		}
	}

	participation, err := weights.LoadParticipation(r2.Context(), pool, workshopID, defs)
	if err != nil {
		failDB(w, err)
		return
	}

	spentByCategory, err := weights.LoadSpentByCategory(r2.Context(), pool, workshopID, user.ID, defs)
	if err != nil {
		failDB(w, err)
		return
	}

	response.OK(w, WeightsResponse{
		Definitions: defs, Mine: mine, Totals: totals, Spent: spent,
		SpentByCategory: spentByCategory, Participation: participation,
	})
}

type setWeightBody struct {
	// A pointer so an explicit null clears the value. Zero is a legitimate
	// value on any scale whose minimum is zero, so it must not mean "clear".
	Value *float64 `json:"value"`
}

// SetWeight — PUT /workshops/{id}/{kind}/{objectId}/weights/{weightKey}
//
// Idempotent: the body carries the caller's total for this object, not an
// increment, so a double-submitted click cannot spend twice.
func SetWeight(w http.ResponseWriter, r *http.Request) {
	setWeightFor(w, r, chi.URLParam(r, "kind"), chi.URLParam(r, "objectId"))
}

// SetFactorWeight — PUT /workshops/{id}/factors/{factorId}/weights/{weightKey}
//
// Factors need their own entry point rather than falling through the {kind}
// wildcard: chi resolves the static "factors" segment first and never reaches
// the wildcard branch, and it refuses two different parameter names at the
// same position, so the id cannot simply be renamed.
func SetFactorWeight(w http.ResponseWriter, r *http.Request) {
	setWeightFor(w, r, "factors", chi.URLParam(r, "factorId"))
}

func setWeightFor(w http.ResponseWriter, r *http.Request, kindSegment, objectID string) {
	r2, ok := httpctx.RequireAuth(w, r)
	if !ok {
		return
	}
	user := httpctx.UserFromContext(r2.Context())
	workshopID := chi.URLParam(r2, "id")
	weightKey := chi.URLParam(r2, "weightKey")
	pool := mustPool(r2, w)
	if pool == nil {
		return
	}

	table, kindKey, err := weightTargetTable(kindSegment)
	if err != nil {
		response.Fail(w, response.CodeNotFound, err.Error())
		return
	}

	var body setWeightBody
	if err := json.NewDecoder(r2.Body).Decode(&body); err != nil {
		response.Fail(w, response.CodeValidationError, "invalid request body")
		return
	}

	role, err := authz.RequireWorkshopRole(r2.Context(), pool, user.ID, workshopID)
	if err != nil {
		writeAuthzErr(w, err)
		return
	}

	m, err := methodology.LoadForWorkshop(r2.Context(), pool, workshopID)
	if err != nil {
		failDB(w, err)
		return
	}
	defs := applyWorkshopBudgetOverride(r2.Context(), pool, workshopID, m.Weights)
	def := weights.ByKey(defs, weightKey)
	if def == nil {
		response.Fail(w, response.CodeNotFound,
			fmt.Sprintf("This workshop's methodology defines no %q weight.", weightKey))
		return
	}
	if def.AppliesTo != kindKey {
		response.Fail(w, response.CodeValidationError,
			fmt.Sprintf("%s applies to %s, not %s.", def.Name, def.AppliesTo, kindKey))
		return
	}
	if !def.AllowsRole(role) {
		response.Fail(w, response.CodeForbidden,
			fmt.Sprintf("your role in this workshop does not allow setting %s", def.Name))
		return
	}

	if msg := checkWeightTarget(r2, pool, table, objectID, workshopID); msg != "" {
		if msg == notFoundSentinel {
			response.Fail(w, response.CodeNotFound, "object not found in this workshop")
		} else {
			response.Fail(w, response.CodeInvalidStateTransition, msg)
		}
		return
	}

	if body.Value == nil {
		if err := weights.Clear(r2.Context(), pool, workshopID, def, objectID, user.ID); err != nil {
			failDB(w, err)
			return
		}
		auditWeight(r2, pool, user.ID, kindKey, objectID, workshopID, weightKey, nil)
		writeWeightSummary(w, r2, pool, workshopID, user.ID, def)
		return
	}

	if msg := def.ValidateValue(*body.Value); msg != "" {
		response.Fail(w, response.CodeValidationError, msg)
		return
	}
	if msg, err := def.CheckBudget(r2.Context(), pool, workshopID, objectID, user.ID, *body.Value); err != nil {
		failDB(w, err)
		return
	} else if msg != "" {
		response.Fail(w, response.CodeValidationError, msg)
		return
	}

	if err := weights.Set(r2.Context(), pool, workshopID, def,
		kindKey, objectID, user.ID, *body.Value); err != nil {
		failDB(w, err)
		return
	}

	auditWeight(r2, pool, user.ID, kindKey, objectID, workshopID, weightKey, body.Value)
	writeWeightSummary(w, r2, pool, workshopID, user.ID, def)
}

const notFoundSentinel = "\x00notfound"

// checkWeightTarget confirms the object belongs to this workshop — otherwise a
// caller could weigh another workshop's objects through their own membership —
// and refuses withdrawn ones.
func checkWeightTarget(r *http.Request, pool *pgxpool.Pool, table, objectID, workshopID string) string {
	var state string
	err := pool.QueryRow(r.Context(), fmt.Sprintf(
		`select coalesce(state, '') from public.%s where id = $1 and workshop_id = $2`, table),
		objectID, workshopID).Scan(&state)
	if errors.Is(err, pgx.ErrNoRows) {
		return notFoundSentinel
	}
	if err != nil {
		return err.Error()
	}
	// Same rule as voting, and for the same reason: a withdrawn item must not
	// keep collecting a rating that is read as the group's judgement.
	if state == objects.StateArchived {
		return "This item has been withdrawn, so it cannot be rated."
	}
	return ""
}

func auditWeight(r *http.Request, pool *pgxpool.Pool, userID, kindKey, objectID,
	workshopID, weightKey string, value *float64) {

	meta := map[string]interface{}{"workshop_id": workshopID, "weight_key": weightKey}
	if value != nil {
		meta["value"] = *value
	} else {
		meta["cleared"] = true
	}
	// Voting keeps its original event name so existing audit assertions and
	// the activity feed's vocabulary do not change under the refactor.
	action := kindKey + ".weighted"
	if weightKey == "vote" {
		action = "factor.voted"
		if value != nil {
			meta["vote_value"] = *value
		}
	}
	audit.Record(r.Context(), pool, userID, action, kindKey, objectID, "", "", meta)
}

// writeWeightSummary answers with the caller's position on this one weight,
// which is what a control needs to re-render after a click.
func writeWeightSummary(w http.ResponseWriter, r *http.Request, pool *pgxpool.Pool,
	workshopID, userID string, def *weights.Definition) {

	var used float64
	if err := pool.QueryRow(r.Context(), `
		select coalesce(sum(value), 0) from public.weights
		where workshop_id = $1 and weight_key = $2 and user_id = $3`,
		workshopID, def.Key, userID).Scan(&used); err != nil {
		failDB(w, err)
		return
	}

	out := map[string]interface{}{
		"weight_key": def.Key,
		"used":       used,
	}
	if def.ConstraintTotal != nil {
		out["budget"] = *def.ConstraintTotal
		out["remaining"] = *def.ConstraintTotal - used
	}
	response.OK(w, out)
}

// applyWorkshopBudgetOverride lays this workshop's own budgets over the
// methodology's, so a facilitator can change them mid-session (UAT b.vii).
//
// IT NAMES NO WEIGHT. The version this replaces read
// `workshops.votes_per_participant` and matched on the literal key `"vote"` —
// a column named after one methodology's vocabulary and a hardcoded key in the
// engine, which is the thing the weights package forbids everywhere else. Any
// weight of any methodology can be overridden now, and
// `workshop_weight_budgets` is keyed on (workshop_id, weight_key).
//
// A FAILED READ LEAVES THE METHODOLOGY'S OWN NUMBERS IN PLACE rather than
// clearing them. An override is a refinement; losing the connection should not
// remove the budget and let somebody spend without limit.
func applyWorkshopBudgetOverride(ctx context.Context, pool *pgxpool.Pool, workshopID string,
	defs []weights.Definition) []weights.Definition {

	rows, err := pool.Query(ctx, `
		select weight_key, constraint_total::float8
		from public.workshop_weight_budgets where workshop_id = $1`, workshopID)
	if err != nil {
		return defs
	}
	defer rows.Close()

	byKey := map[string]float64{}
	for rows.Next() {
		var key string
		var total float64
		if err := rows.Scan(&key, &total); err != nil {
			return defs
		}
		byKey[key] = total
	}
	if rows.Err() != nil || len(byKey) == 0 {
		return defs
	}

	out := make([]weights.Definition, len(defs))
	copy(out, defs)
	for i := range out {
		total, ok := byKey[out[i].Key]
		if !ok {
			continue
		}
		t := total
		out[i].ConstraintTotal = &t
		out[i].BudgetIsOverridden = true
	}
	return out
}

// SetWorkshopBudget — PUT /workshops/{id}/weights/{weightKey}/budget
//
// FACILITATOR ONLY, AND THAT IS A BOUNDARY. Changing the budget mid-session
// changes what every participant may still spend, so it is the same kind of
// act as closing a stage or rearranging the wall, not an affordance.
//
// IT DOES NOT TOUCH VOTES ALREADY CAST. Lowering the budget below what
// somebody has already spent leaves their allocation alone and simply refuses
// the next one — the alternative is taking back a vote they made in good
// faith, silently, because a number changed on somebody else's screen. The
// response reports who is already over, so the facilitator finds out from the
// product rather than from a participant.
func SetWorkshopBudget(w http.ResponseWriter, r *http.Request) {
	r2, ok := httpctx.RequireAuth(w, r)
	if !ok {
		return
	}
	user := httpctx.UserFromContext(r2.Context())
	workshopID := chi.URLParam(r2, "id")
	weightKey := chi.URLParam(r2, "weightKey")
	pool := mustPool(r2, w)
	if pool == nil {
		return
	}
	if _, err := authz.RequireWorkshopRole(r2.Context(), pool, user.ID, workshopID, "facilitator"); err != nil {
		writeAuthzErr(w, err)
		return
	}

	var body struct {
		// Pointer so "absent" differs from 0, and null means "back to the
		// methodology's own number" rather than "no budget at all".
		Total *float64 `json:"constraint_total"`
	}
	if err := json.NewDecoder(r2.Body).Decode(&body); err != nil {
		response.Fail(w, response.CodeValidationError, "invalid request body")
		return
	}

	m, err := methodology.LoadForWorkshop(r2.Context(), pool, workshopID)
	if err != nil {
		failDB(w, err)
		return
	}
	def := weights.ByKey(m.Weights, weightKey)
	if def == nil {
		response.Fail(w, response.CodeNotFound,
			"this workshop's methodology does not define that weight")
		return
	}
	// A BUDGET ON SOMETHING THAT HAS NO POOL IS NOT A SMALLER NUMBER, IT IS A
	// CATEGORY ERROR. Storing one would leave a row nothing reads.
	if def.ConstraintType != weights.ConstraintBudget {
		response.Fail(w, response.CodeValidationError, fmt.Sprintf(
			"%s is not a budgeted weight, so it has no allowance to set.", def.Name))
		return
	}

	if body.Total == nil {
		if _, err := pool.Exec(r2.Context(),
			`delete from public.workshop_weight_budgets where workshop_id = $1 and weight_key = $2`,
			workshopID, weightKey); err != nil {
			failDB(w, err)
			return
		}
		audit.Record(r2.Context(), pool, user.ID, "workshop.budget_reset", "workshop", workshopID,
			"", "", map[string]interface{}{"weight_key": weightKey})
		response.OK(w, map[string]interface{}{
			"weight_key": weightKey, "constraint_total": def.ConstraintTotal, "overridden": false,
		})
		return
	}
	if *body.Total <= 0 {
		response.Fail(w, response.CodeValidationError,
			"An allowance has to be at least 1.")
		return
	}

	if _, err := pool.Exec(r2.Context(), `
		insert into public.workshop_weight_budgets
		       (workshop_id, weight_key, constraint_total, updated_by, updated_at)
		values ($1, $2, $3, $4, now())
		on conflict (workshop_id, weight_key)
		do update set constraint_total = excluded.constraint_total,
		              updated_by = excluded.updated_by, updated_at = now()`,
		workshopID, weightKey, *body.Total, user.ID); err != nil {
		failDB(w, err)
		return
	}

	// WHO IS ALREADY PAST THE NEW NUMBER. Counted in the same scope the budget
	// is counted in, or the figure would answer a different question from the
	// one the facilitator just changed.
	overspent := 0
	scopeSQL := `
		select count(*) from (
		  select user_id from public.weights
		  where workshop_id = $1 and weight_key = $2 and user_id is not null
		  group by user_id having sum(value) > $3
		) t`
	if def.ConstraintScope == weights.ScopeCategory && def.AppliesTo == "factor" {
		scopeSQL = `
			select count(*) from (
			  select wt.user_id, f.factor_category_id
			  from public.weights wt
			  join public.factors f on f.id = wt.object_id
			  where wt.workshop_id = $1 and wt.weight_key = $2 and wt.user_id is not null
			  group by wt.user_id, f.factor_category_id having sum(wt.value) > $3
			) t`
	}
	_ = pool.QueryRow(r2.Context(), scopeSQL, workshopID, weightKey, *body.Total).Scan(&overspent)

	audit.Record(r2.Context(), pool, user.ID, "workshop.budget_set", "workshop", workshopID,
		"", "", map[string]interface{}{"weight_key": weightKey, "constraint_total": *body.Total})

	response.OK(w, map[string]interface{}{
		"weight_key":       weightKey,
		"constraint_total": *body.Total,
		"constraint_scope": def.ConstraintScope,
		"overridden":       true,
		// Deliberately not phrased as an error: nothing was taken away, and
		// the facilitator is being told so they can say something to the room.
		"already_over": overspent,
	})
}
