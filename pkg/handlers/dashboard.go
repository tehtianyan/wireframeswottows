// Dashboard data.
//
// Two scopes, matching the two questions people actually ask:
//
//	GET /dashboard                  "what needs me today?", across workshops
//	GET /workshops/{id}/summary     "where is this workshop?", per wireframe §1
//
// Both are assembled from the object registry rather than a fixed list of
// tables, so a new object kind appears in the counts without touching this
// file.
package handlers

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"swot-tows/pkg/authz"
	"swot-tows/pkg/httpctx"
	"swot-tows/pkg/methodology"
	"swot-tows/pkg/objects"
	"swot-tows/pkg/response"
)

// KindCount is how much of each kind a workshop holds.
//
// `approved` and `awaiting_review` are gone with approval (UAT a.iv). Both
// would now be meaningless rather than merely unused: `approved` would be 0
// for every kind in every workshop, and `awaiting_review` would equal the
// total — so a dashboard drawing them would report a room that has agreed
// nothing and has everything queued for a decision nobody can take.
type KindCount struct {
	Kind  string `json:"kind"`
	Label string `json:"label"`
	Total int    `json:"total"`
}

type ActivityEvent struct {
	Action     string  `json:"action"`
	ObjectType string  `json:"object_type"`
	ActorName  string  `json:"actor_name"`
	NewState   *string `json:"new_state"`
	CreatedAt  string  `json:"created_at"`
}

type DashboardWorkshop struct {
	ID              string      `json:"id"`
	Name            string      `json:"name"`
	Status          string      `json:"status"`
	MethodologyName string      `json:"methodology_name"`
	MyRole          string      `json:"my_role"`
	StagesTotal     int         `json:"stages_total"`
	StagesComplete  int         `json:"stages_complete"`
	Counts          []KindCount `json:"counts"`
	FirstStageKey   string      `json:"first_stage_key"`
}

type Dashboard struct {
	Workshops []DashboardWorkshop `json:"workshops"`
	// NO `awaiting_my_review`. It was the dashboard's headline attention
	// signal — "nine things are waiting on you across three workshops" — and
	// with approval removed it would have counted every object in every
	// workshop a facilitator belongs to, every day, for ever. What remains is
	// honest: stage progress, the activity trail, and the commonalities.
	RecentActivity []ActivityEvent `json:"recent_activity"`
	// Commonalities are the things more than one of these workshops raised.
	// A facilitator running six sessions a quarter has had no way to notice
	// that four of them said the same thing — Knowledge can be SEARCHED for a
	// term, which only answers a question you already knew to ask.
	Commonalities []Commonality `json:"commonalities"`
}

// countableKinds is the registry's kinds plus factors, which predate it.
func countableKinds() []struct{ Key, Table, Label string } {
	out := []struct{ Key, Table, Label string }{
		{"factor", "factors", "Factors"},
	}
	for _, k := range objects.All() {
		out = append(out, struct{ Key, Table, Label string }{k.Key, k.Table, k.Label + "s"})
	}
	return out
}

// countsFor counts what each workshop holds: everything the room still stands
// behind, which is everything not withdrawn.
func countsFor(ctx context.Context, pool *pgxpool.Pool, workshopID string) ([]KindCount, error) {
	counts := []KindCount{}
	for _, k := range countableKinds() {
		var total int
		err := pool.QueryRow(ctx, fmt.Sprintf(
			`select count(*) from public.%s where workshop_id = $1 and %s`,
			k.Table, objects.SQLVisible("")), workshopID).Scan(&total)
		if err != nil {
			return nil, err
		}
		counts = append(counts, KindCount{Kind: k.Key, Label: k.Label, Total: total})
	}
	return counts, nil
}

// GetDashboard — GET /dashboard
func GetDashboard(w http.ResponseWriter, r *http.Request) {
	r2, ok := httpctx.RequireAuth(w, r)
	if !ok {
		return
	}
	user := httpctx.UserFromContext(r2.Context())
	pool := mustPool(r2, w)
	if pool == nil {
		return
	}

	// Joined through workspace_members as well as workshop_members, matching
	// authz.WorkshopRole. Listing a workshop the caller can no longer open
	// would be a smaller leak than granting access, but it is still a leak.
	rows, err := pool.Query(r2.Context(), `
		select w.id, w.name, w.status, m.name, wm.role
		from public.workshops w
		join public.workshop_members wm on wm.workshop_id = w.id and wm.user_id = $1
		join public.workspace_members wsm
		     on wsm.workspace_id = w.workspace_id and wsm.user_id = $1
		join public.methodologies m on m.id = w.methodology_id
		order by w.updated_at desc nulls last, w.created_at desc`, user.ID)
	if err != nil {
		failDB(w, err)
		return
	}

	type row struct{ id, name, status, methodology, role string }
	found := []row{}
	for rows.Next() {
		var x row
		if err := rows.Scan(&x.id, &x.name, &x.status, &x.methodology, &x.role); err != nil {
			rows.Close()
			failDB(w, err)
			return
		}
		found = append(found, x)
	}
	rows.Close()

	// THE SAME DENOMINATOR THE HEALTH PANEL USES — the steps the room walks,
	// not every stage the methodology declares. This card said "0 of 10 stages"
	// for a SWOT-TOWS workshop whose flow is six, and fixing only the panel
	// that was reported would have left the identical misreading one screen
	// away. One query for every workshop in the list; see stage_flow.go.
	ids := make([]string, 0, len(found))
	for _, x := range found {
		ids = append(ids, x.id)
	}
	steps, err := loadStepCounts(r2.Context(), pool, ids)
	if err != nil {
		failDB(w, err)
		return
	}

	out := Dashboard{Workshops: []DashboardWorkshop{}, RecentActivity: []ActivityEvent{}}
	for _, x := range found {
		counts, err := countsFor(r2.Context(), pool, x.id)
		if err != nil {
			failDB(w, err)
			return
		}

		stagesTotal, stagesComplete := steps[x.id].Total, steps[x.id].Complete

		var firstStage string
		pool.QueryRow(r2.Context(), `
			select ms.key from public.methodology_stages ms
			join public.workshops w on w.methodology_id = ms.methodology_id
			where w.id = $1 order by ms.sequence_number limit 1`, x.id).Scan(&firstStage)

		d := DashboardWorkshop{
			ID: x.id, Name: x.name, Status: x.status, MethodologyName: x.methodology,
			MyRole: x.role, StagesTotal: stagesTotal, StagesComplete: stagesComplete,
			Counts: counts, FirstStageKey: firstStage,
		}
		out.Workshops = append(out.Workshops, d)
	}

	// The activity feed is the audit trail, scoped to workshops this user
	// belongs to. It is real history, not a sample.
	actRows, err := pool.Query(r2.Context(), `
		select a.action, a.object_type, coalesce(p.display_name, p.email, 'Someone'),
		       a.new_state, a.created_at
		from public.audit_events a
		left join public.profiles p on p.id = a.actor_id
		where a.metadata->>'workshop_id' in (
		  select wm.workshop_id::text
		  from public.workshop_members wm
		  join public.workshops w on w.id = wm.workshop_id
		  join public.workspace_members wsm
		       on wsm.workspace_id = w.workspace_id and wsm.user_id = wm.user_id
		  where wm.user_id = $1
		)
		order by a.created_at desc limit 20`, user.ID)
	if err == nil {
		for actRows.Next() {
			var e ActivityEvent
			var createdAt time.Time
			if err := actRows.Scan(&e.Action, &e.ObjectType, &e.ActorName, &e.NewState, &createdAt); err != nil {
				break
			}
			e.CreatedAt = createdAt.Format(time.RFC3339)
			out.RecentActivity = append(out.RecentActivity, e)
		}
		actRows.Close()
	}

	// WHAT KEEPS COMING UP. Best effort, and said out loud when it fails: the
	// dashboard's job is the workshop list and the review queue, and a
	// roll-up that cannot be computed must not take those down with it.
	out.Commonalities = []Commonality{}
	if common, err := loadCommonalities(r2.Context(), pool, user.ID, 8); err == nil {
		out.Commonalities = common
	} else {
		fmt.Fprintf(os.Stderr, "dashboard: could not load commonalities: %v\n", err)
	}

	response.OK(w, out)
}

type StageProgressItem struct {
	Key       string `json:"key"`
	Name      string `json:"name"`
	StageType string `json:"stage_type"`
	Sequence  int    `json:"sequence_number"`
	Status    string `json:"status"`
	ItemCount int    `json:"item_count"`
}

type HealthSignal struct {
	Key     string `json:"key"`
	Label   string `json:"label"`
	Value   int    `json:"value"`
	Target  int    `json:"target"`
	Message string `json:"message"`
}

type WorkshopSummary struct {
	Counts         []KindCount         `json:"counts"`
	ByCategory     []CategoryCount     `json:"factors_by_category"`
	Stages         []StageProgressItem `json:"stages"`
	Participants   int                 `json:"participants"`
	HealthScore    int                 `json:"health_score"`
	HealthSignals  []HealthSignal      `json:"health_signals"`
	RecentActivity []ActivityEvent     `json:"recent_activity"`
	// Standing is what the room has produced and what is still waiting on
	// somebody — the same answer the break-time summary is given, from the
	// same function, so the panel and the summary cannot disagree in front of
	// a room (UAT 2026-11-14).
	Standing *WorkshopStanding `json:"standing,omitempty"`
}

type CategoryCount struct {
	Key        string `json:"key"`
	Name       string `json:"name"`
	ColorToken string `json:"color_token"`
	Count      int    `json:"count"`
}

// GetWorkshopSummary — GET /workshops/{id}/summary
//
// The numbers behind the workshop dashboard (wireframe §1.13, §1.17, §1.19).
func GetWorkshopSummary(w http.ResponseWriter, r *http.Request) {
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

	counts, err := countsFor(r2.Context(), pool, workshopID)
	if err != nil {
		failDB(w, err)
		return
	}

	summary := WorkshopSummary{
		Counts:     counts,
		ByCategory: []CategoryCount{}, Stages: []StageProgressItem{},
		HealthSignals: []HealthSignal{}, RecentActivity: []ActivityEvent{},
	}

	// Factors per configured category — six buckets for PESTLE, four for SWOT.
	for _, c := range m.FactorCategories {
		var n int
		pool.QueryRow(r2.Context(), `
			select count(*) from public.factors f
			join public.methodology_factor_categories mfc on mfc.id = f.factor_category_id
			where f.workshop_id = $1 and mfc.key = $2`, workshopID, c.Key).Scan(&n)
		summary.ByCategory = append(summary.ByCategory, CategoryCount{
			Key: c.Key, Name: c.Name, ColorToken: c.ColorToken, Count: n,
		})
	}

	// Stage progress, with how much each stage has actually produced.
	for _, s := range m.Stages {
		item := StageProgressItem{
			Key: s.Key, Name: s.Name, StageType: s.StageType,
			Sequence: s.SequenceNumber, Status: "not_started",
		}
		pool.QueryRow(r2.Context(), `
			select a.status from public.activities a
			join public.methodology_stages ms on ms.id = a.stage_id
			where a.workshop_id = $1 and ms.key = $2 limit 1`, workshopID, s.Key).Scan(&item.Status)
		item.ItemCount = stageItemCount(r2.Context(), pool, workshopID, &s)
		summary.Stages = append(summary.Stages, item)
	}

	pool.QueryRow(r2.Context(),
		`select count(*) from public.workshop_members where workshop_id = $1`, workshopID).
		Scan(&summary.Participants)

	summary.HealthSignals, summary.HealthScore = workshopHealth(summary, m)

	// WHAT THE ROOM HAS PRODUCED, AND WHAT IS WAITING ON SOMEBODY. Best
	// effort: this panel is an addition to a screen that already works, and a
	// failure here must not take the whole overview down with it — the
	// counts, the stages and the health score above are what the page is for.
	if st, err := loadWorkshopStanding(r2.Context(), pool, m, workshopID); err == nil {
		summary.Standing = st
	} else {
		// Said out loud rather than swallowed, the same rule audit.Record had
		// to learn: a best-effort helper that fails in silence is how an empty
		// panel becomes "there is nothing here" instead of "this broke".
		fmt.Fprintf(os.Stderr,
			"summary: could not load the standing for workshop %s: %v\n", workshopID, err)
	}

	actRows, err := pool.Query(r2.Context(), `
		select a.action, a.object_type, coalesce(p.display_name, p.email, 'Someone'),
		       a.new_state, a.created_at
		from public.audit_events a
		left join public.profiles p on p.id = a.actor_id
		where a.metadata->>'workshop_id' = $1
		order by a.created_at desc limit 15`, workshopID)
	if err == nil {
		for actRows.Next() {
			var e ActivityEvent
			var createdAt time.Time
			if err := actRows.Scan(&e.Action, &e.ObjectType, &e.ActorName, &e.NewState, &createdAt); err != nil {
				break
			}
			e.CreatedAt = createdAt.Format(time.RFC3339)
			summary.RecentActivity = append(summary.RecentActivity, e)
		}
		actRows.Close()
	}

	response.OK(w, summary)
}

// stageItemCount says how much a stage has produced, addressed through the
// registry so it works for any stage type.
func stageItemCount(ctx context.Context, pool *pgxpool.Pool, workshopID string, s *methodology.Stage) int {
	var n int
	if catKey, _ := s.Config["factor_category_key"].(string); catKey != "" {
		pool.QueryRow(ctx, `
			select count(*) from public.factors f
			join public.methodology_factor_categories mfc on mfc.id = f.factor_category_id
			where f.workshop_id = $1 and mfc.key = $2`, workshopID, catKey).Scan(&n)
		return n
	}
	if s.StageType == "report" {
		pool.QueryRow(ctx, `select count(*) from public.reports where workshop_id = $1`, workshopID).Scan(&n)
		return n
	}
	kind, err := objects.ByStageType(s.StageType)
	if err != nil {
		return 0
	}
	pool.QueryRow(ctx, fmt.Sprintf(`select count(*) from public.%s where workshop_id = $1`, kind.Table),
		workshopID).Scan(&n)
	return n
}

// workshopHealth reports signals and a score derived transparently from them.
//
// Deliberately NOT a single opaque number: the old mock dashboard showed "84"
// with nothing behind it. Each signal states what it measured and what it
// wanted, so a facilitator can act on it rather than admire it.
func workshopHealth(s WorkshopSummary, m *methodology.Methodology) ([]HealthSignal, int) {
	signals := []HealthSignal{}

	// 1. Is every configured category being used? An empty category usually
	//    means a blind spot, not an absence.
	emptyCats := 0
	for _, c := range s.ByCategory {
		if c.Count == 0 {
			emptyCats++
		}
	}
	covered := len(s.ByCategory) - emptyCats
	signals = append(signals, HealthSignal{
		Key: "coverage", Label: "Category coverage", Value: covered, Target: len(s.ByCategory),
		Message: coverageMessage(emptyCats),
	})

	// 2. THE APPROVAL SIGNAL IS GONE, NOT ZEROED (UAT 2026-12-03).
	//
	//    It read "N of M captured factors approved" and averaged into the
	//    health score. With approval removed from every object kind there is
	//    nothing to count: every factor rests at `submitted`, so the signal
	//    would have reported either a constant 0 or a constant 100 forever.
	//
	//    Either would be worse than its absence. A score built from a constant
	//    still moves the average and still draws a bar, so it reads as a
	//    measurement — and this product has already shipped three things that
	//    stated a fact nobody had established. The same reasoning as the health
	//    denominator that could not reach its own target, and as refusing to
	//    draw a trend direction from a single workshop.
	//
	//    Health is now the mean of coverage and stage progress, minus the
	//    backlog penalty. The capture counts themselves are untouched and still
	//    reported; it is only the derived judgement that goes.

	// 3. How far through the methodology — THE STEPS THE ROOM WALKS, not every
	//    stage the methodology declares.
	//
	//    This counted all ten SWOT-TOWS stages, four of which are the
	//    facilitator's analysis tools: screens used between steps that nobody
	//    marks complete. So the panel read "0 of 10" under a Stages panel
	//    saying six, and a facilitator who ran the whole methodology to the end
	//    would still have read 6 of 10 — a target the signal cannot reach.
	//    See stage_flow.go; the numerator is filtered with it too, or a
	//    facilitator who closes a tool as well reads 7 of 6.
	toolKeys := map[string]bool{}
	for _, st := range m.Stages {
		if stageIsFacilitatorOnly(st) {
			toolKeys[st.Key] = true
		}
	}
	done, steps := 0, 0
	for _, st := range s.Stages {
		if toolKeys[st.Key] {
			continue
		}
		steps++
		if st.Status == "completed" {
			done++
		}
	}
	progress := 0
	if steps > 0 {
		progress = done * 100 / steps
	}
	signals = append(signals, HealthSignal{
		Key: "progress", Label: "Stages complete", Value: done, Target: steps,
		Message: fmt.Sprintf("%d of %d %s stages complete", done, steps, m.Name),
	})

	// 4. THE REVIEW BACKLOG SIGNAL GOES TOO, AND IT HAD TO.
	//
	//    It counted objects in `submitted` — which, before, meant "captured and
	//    waiting for a decision". After the approval removal `submitted` is the
	//    RESTING state, so this counted every note, theme, insight and
	//    recommendation in the workshop and called them a backlog. A busy
	//    workshop would have reported a queue of ninety and taken the ten-point
	//    penalty permanently, with nothing a facilitator could do to clear it.
	//
	//    Not a cosmetic removal: left in, it would have made the score fall as
	//    the room did more work.

	// Score: the mean of coverage and stage progress. It was a mean of three
	// with a backlog penalty; approval and the backlog both stopped being
	// things that can be measured on the same day, and a term that cannot vary
	// does not belong in an average.
	coveragePct := 0
	if len(s.ByCategory) > 0 {
		coveragePct = covered * 100 / len(s.ByCategory)
	}
	score := (coveragePct + progress) / 2
	if score < 0 {
		score = 0
	}
	if score > 100 {
		score = 100
	}
	return signals, score
}

func coverageMessage(empty int) string {
	switch empty {
	case 0:
		return "Every category has captured factors"
	case 1:
		return "1 category still has nothing captured"
	default:
		return fmt.Sprintf("%d categories still have nothing captured", empty)
	}
}

// queueMessage was deleted with the review-backlog signal it phrased. Go does
// not report an unused function, so it would have compiled and shipped as dead
// weight that reads like a live feature to the next person.
