// Context assembly and output handling for the AI assistant.
//
// The important idea: what context a stage's AI needs is ALREADY declared in
// methodology config, by the same `factor_category_key` / `groups` / `cites`
// keys the Phase 2 evidence board reads. So nothing here needs a per-function
// list of inputs, and a new methodology's AI gets the right context for free.
package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"

	"swot-tows/pkg/methodology"
	"swot-tows/pkg/objects"
	"swot-tows/pkg/weights"
)

// buildAIContext gathers only what the stage declares it works from, and only
// from this workshop (App Spec §12.24: the assistant may not see data outside
// the user's authorized workspace).
func buildAIContext(ctx context.Context, pool *pgxpool.Pool, m *methodology.Methodology,
	stage *methodology.Stage, workshopID string) (map[string]interface{}, error) {

	out := map[string]interface{}{}
	if stage == nil {
		// A global function (workshop summary, challenge) gets the headline
		// objects rather than a stage's narrow slice.
		factors, err := fetchFactorContext(ctx, pool, workshopID, "")
		if err != nil {
			return nil, err
		}
		out["factors"] = factors
		for _, kindKey := range []string{"synthesis", "insight", "recommendation"} {
			k, err := objects.ByKey(kindKey)
			if err != nil {
				continue
			}
			items, err := fetchObjectContext(ctx, pool, k, workshopID)
			if err != nil {
				return nil, err
			}
			out[k.Route] = items
		}
		// WHERE THE ROOM HAS GOT TO, which is the question Summarize Workshop
		// is actually asked at a coffee break: what is done, what is waiting
		// on somebody, and what to pick up next. Without it the assistant
		// could describe the CONTENT of a workshop in detail and had no way to
		// know that two stages were untouched or that nine items were sitting
		// unreviewed — so "incomplete_items" was a guess dressed as a finding.
		standing, err := fetchWorkshopStanding(ctx, pool, m, workshopID)
		if err != nil {
			return nil, err
		}
		for k, v := range standing {
			out[k] = v
		}
		return out, nil
	}

	// A capture stage works from what has already been captured in its own
	// category — that is what "don't duplicate these" means.
	if catKey, _ := stage.Config["factor_category_key"].(string); catKey != "" {
		factors, err := fetchFactorContext(ctx, pool, workshopID, catKey)
		if err != nil {
			return nil, err
		}
		out["existing_factors"] = factors
	}

	// Everything else works from what it is configured to cite.
	cites := citedKindKeys(stage)
	for _, citeKind := range cites {
		if citeKind == "factor" {
			factors, err := fetchFactorContext(ctx, pool, workshopID, "")
			if err != nil {
				return nil, err
			}
			out["factors"] = factors
			continue
		}
		k, err := objects.ByKey(citeKind)
		if err != nil {
			continue
		}
		items, err := fetchObjectContext(ctx, pool, k, workshopID)
		if err != nil {
			return nil, err
		}
		out[k.Route] = items
	}

	// A prioritize stage works from what has been captured AND how the group
	// has weighted it. Without this the stage's context was literally empty:
	// it declares no factor_category_key and cites nothing, so App Spec
	// §4.12's "suggest prioritization anomalies" had no numbers to look at.
	if stage.StageType == "prioritize" {
		rated, err := fetchWeightedFactorContext(ctx, pool, m, workshopID)
		if err != nil {
			return nil, err
		}
		out["factors"] = rated
		// The scales themselves, so the reviewer knows what a total MEANS.
		// "18" is a lot out of a budget of 20 and unremarkable out of 100, and
		// nothing here may assume which — the bounds are configuration.
		out["scales"] = weightScaleContext(ctx, pool, m, workshopID)
		return out, nil
	}

	// A relate stage needs the factors to pair AND the pairing rules, both
	// from config.
	if stage.StageType == "relate" {
		factors, err := fetchFactorContext(ctx, pool, workshopID, "")
		if err != nil {
			return nil, err
		}
		out["factors"] = factors

		types := []map[string]interface{}{}
		for _, rt := range m.RelationshipTypes {
			entry := map[string]interface{}{"key": rt.Key, "name": rt.Name, "guidance": rt.GuidanceText}
			if c := m.CategoryByID(rt.SourceCategoryID); c != nil {
				entry["source_category"] = c.Key
			}
			if c := m.CategoryByID(rt.TargetCategoryID); c != nil {
				entry["target_category"] = c.Key
			}
			types = append(types, entry)
		}
		out["relationship_types"] = types
	}

	return out, nil
}

// citedKindKeys mirrors the front end's citedKinds(): `cites` as a list, or a
// synthesize stage's single `groups` value.
func citedKindKeys(stage *methodology.Stage) []string {
	if raw, ok := stage.Config["cites"].([]interface{}); ok {
		out := make([]string, 0, len(raw))
		for _, v := range raw {
			if s, ok := v.(string); ok {
				out = append(out, s)
			}
		}
		return out
	}
	if s, ok := stage.Config["groups"].(string); ok && s != "" {
		return []string{s}
	}
	return nil
}

func fetchFactorContext(ctx context.Context, pool *pgxpool.Pool, workshopID, categoryKey string) ([]map[string]interface{}, error) {
	query := `
		select f.id, mfc.key, f.title, coalesce(f.description, ''), f.state,
		       coalesce((select sum(w.value) from public.weights w
		                 where w.object_id = f.id and w.weight_key = 'vote'), 0)::int
		from public.factors f
		join public.methodology_factor_categories mfc on mfc.id = f.factor_category_id
		where f.workshop_id = $1 and ` + objects.SQLVisible("f")
	args := []interface{}{workshopID}
	if categoryKey != "" {
		args = append(args, categoryKey)
		query += ` and mfc.key = $2`
	}
	query += ` order by 6 desc, f.created_at limit 200`

	rows, err := pool.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []map[string]interface{}{}
	for rows.Next() {
		var id, cat, title, desc, state string
		var votes int
		if err := rows.Scan(&id, &cat, &title, &desc, &state, &votes); err != nil {
			return nil, err
		}
		out = append(out, map[string]interface{}{
			"id": id, "category": cat, "title": title,
			"description": desc, "state": state, "votes": votes,
		})
	}
	return out, nil
}

func fetchObjectContext(ctx context.Context, pool *pgxpool.Pool, kind *objects.Kind, workshopID string) ([]map[string]interface{}, error) {
	cols := []string{"id", "title"}
	if kind.HasDescription {
		cols = append(cols, "description")
	}
	cols = append(cols, "state")
	rows, err := pool.Query(ctx, fmt.Sprintf(
		`select %s from public.%s where workshop_id = $1 and %s order by created_at limit 200`,
		strings.Join(cols, ", "), kind.Table, objects.SQLVisible("")), workshopID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []map[string]interface{}{}
	for rows.Next() {
		var id string
		var title, desc *string
		var state string
		dest := []interface{}{&id, &title}
		if kind.HasDescription {
			dest = append(dest, &desc)
		}
		dest = append(dest, &state)
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		entry := map[string]interface{}{"id": id, "state": state}
		if title != nil {
			entry["title"] = *title
		}
		if desc != nil {
			entry["description"] = *desc
		}
		out = append(out, entry)
	}
	return out, nil
}

// buildUserPrompt renders the configured template and appends the context as
// JSON, with an explicit instruction to use only what is supplied.
func buildUserPrompt(prompt *methodology.AIPrompt, vars map[string]string, promptCtx map[string]interface{}) string {
	rendered := prompt.PromptTemplate
	for k, v := range vars {
		rendered = strings.ReplaceAll(rendered, "{{"+k+"}}", v)
	}

	ctxJSON, _ := json.MarshalIndent(promptCtx, "", "  ")
	var b strings.Builder
	b.WriteString(rendered)
	b.WriteString("\n\nWorkshop context (use ONLY this data; do not invent anything beyond it):\n")
	b.Write(ctxJSON)
	if prompt.OutputSchema != "" {
		b.WriteString("\n\nReturn a single JSON object matching this shape exactly, and nothing else:\n")
		b.WriteString(prompt.OutputSchema)
	}
	b.WriteString("\n\nEvery id you reference must come from the context above.")
	return b.String()
}

// sanitizeAIOutput applies the §12.30 checklist that can be checked
// server-side: confidence scores in range, and every referenced id belongs to
// this workshop.
//
// It DROPS the individual suggestions that fail and keeps the rest, rather
// than discarding the whole output. The previous version returned on the first
// bad id, which threw away every suggestion because one of them echoed a id
// the model had mangled — the user saw "AI could not complete this request"
// with no way to tell that five good suggestions had been binned with the bad
// one, and it looked intermittent because it depended on the model getting
// every id right.
//
// Nothing invalid reaches storage either way, which is what §12.30 requires.
// Returns how many were kept, how many were dropped, and a fatal reason only
// when there is nothing usable left.
func sanitizeAIOutput(ctx context.Context, pool *pgxpool.Pool, workshopID string,
	content map[string]interface{}) (kept int, dropped int, fatal string) {

	if content == nil {
		return 0, 0, "empty output"
	}
	key := suggestionsKey(content)
	if key == "" {
		// A narrative output has no suggestion array at all; there is nothing
		// per-item to check and the output stands as written.
		return 0, 0, ""
	}
	items, _ := content[key].([]interface{})
	if len(items) == 0 {
		return 0, 0, ""
	}

	clean := make([]interface{}, 0, len(items))
	for _, raw := range items {
		item, ok := raw.(map[string]interface{})
		if !ok {
			dropped++
			continue
		}
		if reason := checkSuggestion(ctx, pool, workshopID, item); reason != "" {
			dropped++
			continue
		}
		clean = append(clean, raw)
	}

	content[key] = clean
	kept = len(clean)
	if kept == 0 {
		return 0, dropped, "every suggestion referenced data outside this workshop"
	}
	return kept, dropped, ""
}

// checkSuggestion returns why one suggestion is unusable, or "" if it is fine.
func checkSuggestion(ctx context.Context, pool *pgxpool.Pool, workshopID string,
	item map[string]interface{}) string {

	for key, v := range item {
		if key == "confidence_score" {
			if f, ok := v.(float64); ok && (f < 0 || f > 1) {
				return fmt.Sprintf("confidence_score %v is outside [0,1]", f)
			}
			continue
		}
		// Any *_id or *_ids value must name something in this workshop.
		if strings.HasSuffix(key, "_ids") {
			list, ok := v.([]interface{})
			if !ok {
				continue
			}
			for _, idRaw := range list {
				if id, ok := idRaw.(string); ok && id != "" {
					if !idInWorkshop(ctx, pool, workshopID, id) {
						return "referenced an id that is not in this workshop"
					}
				}
			}
		} else if strings.HasSuffix(key, "_id") {
			if id, ok := v.(string); ok && id != "" {
				if !idInWorkshop(ctx, pool, workshopID, id) {
					return "referenced an id that is not in this workshop"
				}
			}
		}
	}
	return ""
}

// idInWorkshop checks an id against every table an AI output may legitimately
// reference. A model that invents a plausible UUID fails here.
func idInWorkshop(ctx context.Context, pool *pgxpool.Pool, workshopID, id string) bool {
	tables := []string{"factors", "syntheses", "factor_relationships", "insights", "recommendations"}
	for _, t := range tables {
		var exists bool
		if err := pool.QueryRow(ctx, fmt.Sprintf(
			`select exists(select 1 from public.%s where id::text = $1 and workshop_id = $2)`, t),
			id, workshopID).Scan(&exists); err == nil && exists {
			return true
		}
	}
	return false
}

// suggestionsArray returns the array of suggestions in an AI output object,
// chosen DETERMINISTICALLY.
//
// This replaced a version that ranged over the map and took the first array it
// happened to see. Go randomises map iteration order, so with more than one
// array-valued key the choice differed between calls — and because the accept
// path resolves the user's clicked INDEX against this array
// (ReviewAIOutput), the server could index a different array than the one the
// client displayed and create the wrong object. It also made a failure look
// intermittent, which is the hardest kind to report.
//
// The client applies the same rule (aiSuggestions in src/lib/api.ts), so both
// sides always agree on which array they are talking about.
func suggestionsArray(content map[string]interface{}) []interface{} {
	keys := make([]string, 0, len(content))
	for k, v := range content {
		if _, ok := v.([]interface{}); ok {
			keys = append(keys, k)
		}
	}
	if len(keys) == 0 {
		return nil
	}
	sort.Strings(keys)
	arr, _ := content[keys[0]].([]interface{})
	return arr
}

// suggestionsKey is suggestionsArray's key, for writing a cleaned array back.
func suggestionsKey(content map[string]interface{}) string {
	keys := make([]string, 0, len(content))
	for k, v := range content {
		if _, ok := v.([]interface{}); ok {
			keys = append(keys, k)
		}
	}
	if len(keys) == 0 {
		return ""
	}
	sort.Strings(keys)
	return keys[0]
}

// suggestionToObjectInput maps one suggestion onto the generic object shape,
// using the kind's own field list rather than knowledge of the function.
//
// Convention in the seeded schemas: `title` and `description` are shared,
// anything matching a kind field name is that field, and `*_ids` keys name
// the evidence (supporting_factor_ids -> factor).
func suggestionToObjectInput(kind *objects.Kind, item map[string]interface{}) *writeObjectBody {
	body := &writeObjectBody{Fields: map[string]interface{}{}, Evidence: map[string][]string{}}

	if s, ok := item["title"].(string); ok && strings.TrimSpace(s) != "" {
		t := strings.TrimSpace(s)
		body.Title = &t
	}
	if s, ok := item["description"].(string); ok && strings.TrimSpace(s) != "" {
		d := strings.TrimSpace(s)
		body.Description = &d
	}

	for _, f := range kind.Fields {
		if v, ok := item[f.Name]; ok && v != nil {
			body.Fields[f.Name] = v
		}
	}

	for key, v := range item {
		if !strings.HasSuffix(key, "_ids") {
			continue
		}
		citeKind := strings.TrimSuffix(strings.TrimPrefix(key, "supporting_"), "_ids")
		if kind.EvidenceFor(citeKind) == nil {
			continue
		}
		list, ok := v.([]interface{})
		if !ok {
			continue
		}
		ids := []string{}
		for _, raw := range list {
			if id, ok := raw.(string); ok && id != "" {
				ids = append(ids, id)
			}
		}
		body.Evidence[citeKind] = ids
	}

	if kind.Pairing != nil {
		if s, ok := item["source_factor_id"].(string); ok && s != "" {
			body.SourceID = &s
		}
		if s, ok := item["target_factor_id"].(string); ok && s != "" {
			body.TargetID = &s
		}
		if s, ok := item["relationship_type_key"].(string); ok && s != "" {
			body.RelationshipTypeKey = &s
		}
	}
	return body
}

// applyOverrides lets a human edit a suggestion before accepting it — the
// difference between "accepted" and "edited" in App Spec §12.19.
func applyOverrides(base *writeObjectBody, ov *writeObjectBody) {
	if ov.Title != nil {
		base.Title = ov.Title
	}
	if ov.Description != nil {
		base.Description = ov.Description
	}
	for k, v := range ov.Fields {
		base.Fields[k] = v
	}
	for k, v := range ov.Evidence {
		base.Evidence[k] = v
	}
	if ov.SourceID != nil {
		base.SourceID = ov.SourceID
	}
	if ov.TargetID != nil {
		base.TargetID = ov.TargetID
	}
	if ov.RelationshipTypeKey != nil {
		base.RelationshipTypeKey = ov.RelationshipTypeKey
	}
}

// acceptAsFactor converts a capture-stage suggestion into a factor. Factors
// predate the object registry and have their own table, so they get this
// small dedicated path rather than an artificial registry entry.
func acceptAsFactor(ctx context.Context, pool *pgxpool.Pool, m *methodology.Methodology,
	stage *methodology.Stage, workshopID, userID string, item map[string]interface{},
	overrides *writeObjectBody, outputID string) (string, string) {

	catKey, _ := stage.Config["factor_category_key"].(string)
	if catKey == "" {
		return "", "This capture stage has no factor category configured."
	}
	cat := m.CategoryByKey(catKey)
	if cat == nil {
		return "", "Unknown factor category for this workshop's methodology."
	}

	title, _ := item["title"].(string)
	var description *string
	if s, ok := item["description"].(string); ok && strings.TrimSpace(s) != "" {
		d := strings.TrimSpace(s)
		description = &d
	}
	if overrides != nil {
		if overrides.Title != nil {
			title = *overrides.Title
		}
		if overrides.Description != nil {
			description = overrides.Description
		}
	}
	title = strings.TrimSpace(title)
	if msg := validateFactorTitle(title); msg != "" {
		return "", msg
	}

	var id string
	err := pool.QueryRow(ctx, `
		insert into public.factors
		  (workshop_id, factor_category_id, title, description, created_by, state, is_ai_generated, source_ai_output_id)
		values ($1, $2, $3, $4, $5, 'submitted', true, $6)
		returning id`,
		workshopID, cat.ID, title, description, userID, outputID,
	).Scan(&id)
	if err != nil {
		return "", err.Error()
	}
	return id, ""
}

func nullableString(s string) interface{} {
	if s == "" {
		return nil
	}
	return s
}

// fetchWeightedFactorContext lists factors with every weight the methodology
// defines, its total and HOW MANY PEOPLE are behind that total.
//
// The voter count is not decoration. A factor with 12 points from one person is
// not the same finding as 12 points from six, and a reviewer told only the
// total will call the first one consensus. Nothing here names a weight: it
// reads methodology_weights, so it reports intensity for Five Forces and
// likelihood for ISO 31000 without change.
func fetchWeightedFactorContext(ctx context.Context, pool *pgxpool.Pool,
	m *methodology.Methodology, workshopID string) ([]map[string]interface{}, error) {

	factorWeights := []string{}
	labels := map[string]string{}
	for _, d := range m.Weights {
		if d.AppliesTo == "factor" {
			factorWeights = append(factorWeights, d.Key)
			labels[d.Key] = d.Name
		}
	}

	rows, err := pool.Query(ctx, `
		select f.id::text, mfc.key, f.title, coalesce(f.description, ''), f.state
		from public.factors f
		join public.methodology_factor_categories mfc on mfc.id = f.factor_category_id
		where f.workshop_id = $1 and f.state <> 'archived'
		order by mfc.sort_order, f.created_at
		limit 300`, workshopID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []map[string]interface{}{}
	order := []string{}
	byID := map[string]map[string]interface{}{}
	for rows.Next() {
		var id, cat, title, desc, state string
		if err := rows.Scan(&id, &cat, &title, &desc, &state); err != nil {
			return nil, err
		}
		entry := map[string]interface{}{
			"id": id, "category": cat, "title": title, "description": desc, "state": state,
		}
		byID[id] = entry
		order = append(order, id)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(factorWeights) > 0 && len(order) > 0 {
		wRows, err := pool.Query(ctx, `
			select object_id::text, weight_key, sum(value)::float8,
			       count(distinct user_id)::int
			from public.weights
			where workshop_id = $1 and object_kind = 'factor' and weight_key = any($2)
			group by object_id, weight_key`, workshopID, factorWeights)
		if err != nil {
			return nil, err
		}
		defer wRows.Close()
		for wRows.Next() {
			var objectID, key string
			var total float64
			var voters int
			if err := wRows.Scan(&objectID, &key, &total, &voters); err != nil {
				return nil, err
			}
			entry, ok := byID[objectID]
			if !ok {
				continue
			}
			name := labels[key]
			if name == "" {
				name = key
			}
			entry[key] = map[string]interface{}{
				"label": name, "total": total, "contributors": voters,
			}
		}
	}
	for _, id := range order {
		out = append(out, byID[id])
	}
	return out, nil
}

// buildObjectContext assembles the "Selected Object" + "Supporting Evidence"
// that App Spec §13.11 (Challenge) and §13.12 (Explain Why) both ask for.
//
// The evidence comes from expandEvidence — the SAME walk the traceability
// screen and the report's evidence_chain use — so an explanation cites the
// actual link rows rather than the model's recollection of them. The walk is
// scoped to this workshop, so a target outside it resolves to nothing.
func buildObjectContext(ctx context.Context, pool *pgxpool.Pool,
	workshopID, kindKey, objectID string) (map[string]interface{}, error) {

	kind, err := objects.ByKey(kindKey)
	if err != nil {
		return nil, fmt.Errorf("unknown object kind %q", kindKey)
	}

	cols := []string{"coalesce(title, '')"}
	if kind.HasDescription {
		cols = append(cols, "coalesce(description, '')")
	}
	cols = append(cols, "state")
	for _, f := range kind.Fields {
		cols = append(cols, fmt.Sprintf("coalesce(%s::text, '')", f.Name))
	}

	dest := make([]interface{}, len(cols))
	vals := make([]string, len(cols))
	for i := range vals {
		dest[i] = &vals[i]
	}
	// Scoped by workshop_id, so this can never reach an object the caller's
	// membership check did not cover.
	if err := pool.QueryRow(ctx, fmt.Sprintf(
		`select %s from public.%s where id = $1 and workshop_id = $2`,
		strings.Join(cols, ", "), kind.Table), objectID, workshopID,
	).Scan(dest...); err != nil {
		return nil, fmt.Errorf("that %s is not part of this workshop", kind.Label)
	}

	selected := map[string]interface{}{"id": objectID, "kind": kind.Label}
	i := 0
	selected["title"] = vals[i]
	i++
	if kind.HasDescription {
		selected["description"] = vals[i]
		i++
	}
	selected["state"] = vals[i]
	i++
	for _, f := range kind.Fields {
		if vals[i] != "" {
			selected[f.Name] = vals[i]
		}
		i++
	}

	evidence := map[string][]SectionItem{}
	if err := expandEvidence(ctx, pool, workshopID, kind, objectID, evidence, 0); err != nil {
		return nil, err
	}
	supporting := map[string]interface{}{}
	for citeKind, items := range evidence {
		list := []map[string]interface{}{}
		for _, it := range items {
			list = append(list, map[string]interface{}{
				"id": it.ID, "title": it.Title, "state": it.State,
			})
		}
		supporting[citeKind] = list
	}

	var objective string
	_ = pool.QueryRow(ctx,
		`select coalesce(objective, '') from public.workshops where id = $1`, workshopID).Scan(&objective)

	return map[string]interface{}{
		"selected_object":     selected,
		"supporting_evidence": supporting,
		"workshop_objective":  objective,
	}, nil
}

// weightScaleContext describes each factor weight's scale and budget, so a
// total can be read against what was available rather than in the abstract.
//
// THE SCALE IS CONFIGURATION. Nothing here hardcodes a bound, a step or a
// budget, and the per-workshop override is applied so the number quoted is the
// one people actually had.
//
// IT READS THE OVERRIDE THE PRODUCT ACTUALLY USES, which it did not until
// 2026-12-04. This went to `workshops.votes_per_participant` — the column named
// after one methodology's vocabulary that `workshop_weight_budgets` replaced —
// so after the per-category change it told the model the allowance was 20 when
// the real pool was 5 per grid. The §4.12 prompt exists to read a total
// AGAINST its budget, which is the one thing a wrong budget makes impossible:
// 18 of 20 is a near-unanimous grid and 18 of 5 is four people's worth.
//
// It also now reports the SCOPE, because "5" means something different
// depending on whether it is counted per grid or across the workshop, and a
// model given the number without the unit will read it as the latter.
func weightScaleContext(ctx context.Context, pool *pgxpool.Pool,
	m *methodology.Methodology, workshopID string) []map[string]interface{} {

	defs := applyWorkshopBudgetOverride(ctx, pool, workshopID, m.Weights)

	out := []map[string]interface{}{}
	for i := range defs {
		d := &defs[i]
		if d.AppliesTo != "factor" {
			continue
		}
		entry := map[string]interface{}{
			"key": d.Key, "label": d.Name,
			"min": d.ScaleMin, "step": d.ScaleStep,
			"constraint": d.ConstraintType, "per_participant": d.PerParticipant,
		}
		if d.ScaleMax != nil {
			entry["max"] = *d.ScaleMax
		}
		if len(d.ScaleLabels) > 0 {
			entry["labels"] = d.ScaleLabels
		}
		if d.ConstraintType == weights.ConstraintBudget {
			// Already resolved against `workshop_weight_budgets` above, so
			// there is no second override to apply here — and no second place
			// for the two to disagree about what the allowance is.
			if d.ConstraintTotal != nil {
				entry["budget_per_participant"] = *d.ConstraintTotal
			}
			// WHAT THE POOL IS COUNTED OVER. Without it a budget of 5 reads as
			// five votes for the whole workshop, which is a quarter of what
			// somebody actually had to spend.
			entry["budget_scope"] = d.ConstraintScope
		}
		out = append(out, entry)
	}
	return out
}
