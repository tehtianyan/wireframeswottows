package router

import (
	"testing"

	"github.com/go-chi/chi/v5"
)

// Phase 2 introduced a wildcard route, /workshops/{id}/{kind}, that sits at
// the same depth as literal routes like /workshops/{id}/factors and
// /workshops/{id}/votes. If chi ever resolved the wildcard first, those
// endpoints would silently start 404ing as "unknown object kind" — a failure
// that would look like a data bug rather than a routing bug.
//
// This asserts which pattern actually wins for each path.
func TestRoutePrecedence(t *testing.T) {
	r := New()

	cases := []struct {
		method string
		path   string
		want   string
	}{
		// Literals must beat the {kind} wildcard.
		{"GET", "/api/v1/workshops/abc/factors", "/api/v1/workshops/{id}/factors"},
		{"POST", "/api/v1/workshops/abc/factors", "/api/v1/workshops/{id}/factors"},
		{"GET", "/api/v1/workshops/abc/votes", "/api/v1/workshops/{id}/votes"},
		{"GET", "/api/v1/workshops/abc/activities", "/api/v1/workshops/{id}/activities"},
		{"POST", "/api/v1/workshops/abc/configure", "/api/v1/workshops/{id}/configure"},
		{"POST", "/api/v1/workshops/abc/complete", "/api/v1/workshops/{id}/complete"},
		{"PATCH", "/api/v1/workshops/abc/factors/f1", "/api/v1/workshops/{id}/factors/{factorId}"},
		{"PUT", "/api/v1/workshops/abc/factors/f1/vote", "/api/v1/workshops/{id}/factors/{factorId}/vote"},

		// The capture board's hand-set order. "order" is a literal sitting at
		// the same depth as {factorId}, so this asserts the literal wins —
		// otherwise a reorder would arrive at a handler expecting a factor id
		// called "order" and fail as a missing factor rather than a route.
		{"PUT", "/api/v1/workshops/abc/factors/order", "/api/v1/workshops/{id}/factors/order"},

		// Weights. "weights" is a literal at the same depth as {kind}, and the
		// factor variant exists because chi resolves the static "factors"
		// segment first and never falls back to the wildcard branch — so if
		// this route were missing, scoring a factor would 404 while scoring an
		// insight worked, which is exactly the kind of half-broken routing
		// this test exists to catch.
		{"GET", "/api/v1/workshops/abc/weights", "/api/v1/workshops/{id}/weights"},
		// The per-workshop allowance a facilitator sets mid-session (UAT b.vii).
		// "weights" is a literal at the depth {kind} also occupies, and this
		// pattern is three segments longer than the object weights route below —
		// so it is here to prove chi tells them apart rather than matching
		// /{id}/{kind}/{objectId}/weights with kind="weights".
		{"PUT", "/api/v1/workshops/abc/weights/vote/budget",
			"/api/v1/workshops/{id}/weights/{weightKey}/budget"},
		{"PUT", "/api/v1/workshops/abc/factors/f1/weights/likelihood",
			"/api/v1/workshops/{id}/factors/{factorId}/weights/{weightKey}"},
		{"PUT", "/api/v1/workshops/abc/syntheses/s1/weights/intensity",
			"/api/v1/workshops/{id}/{kind}/{objectId}/weights/{weightKey}"},
		{"PUT", "/api/v1/workshops/abc/recommendations/r1/weights/value",
			"/api/v1/workshops/{id}/{kind}/{objectId}/weights/{weightKey}"},

		// The facilitator's running order on the TOWS matrix. "order" sits
		// where {objectId} sits, the same collision /factors/order has — and
		// here the two patterns do not even differ by verb from each other,
		// only from the PATCH and DELETE on {objectId}. If the wildcard won,
		// a reorder would arrive at UpdateObject looking for an object whose
		// id is the literal "order" and come back 404 "not found in this
		// workshop", which reads as missing data rather than a bad route.
		{"PUT", "/api/v1/workshops/abc/recommendations/order",
			"/api/v1/workshops/{id}/{kind}/order"},
		{"PUT", "/api/v1/workshops/abc/initiatives/order",
			"/api/v1/workshops/{id}/{kind}/order"},
		// ...and an ordinary object id must still reach the object routes.
		{"PATCH", "/api/v1/workshops/abc/initiatives/i1", "/api/v1/workshops/{id}/{kind}/{objectId}"},
		{"DELETE", "/api/v1/workshops/abc/recommendations/r1", "/api/v1/workshops/{id}/{kind}/{objectId}"},

		// "ai" must not be swallowed by the {kind} wildcard.
		{"GET", "/api/v1/workshops/abc/ai", "/api/v1/workshops/{id}/ai"},
		{"POST", "/api/v1/workshops/abc/ai/execute", "/api/v1/workshops/{id}/ai/execute"},
		{"GET", "/api/v1/workshops/abc/ai/outputs", "/api/v1/workshops/{id}/ai/outputs"},
		{"POST", "/api/v1/workshops/abc/ai/outputs/o1/review", "/api/v1/workshops/{id}/ai/outputs/{outputId}/review"},

		// The board tidy-up. "cleanup" is a literal at the same depth as
		// {kind}, so if the wildcard ever won, running it would 404 as an
		// unknown object kind rather than as a routing mistake.
		{"POST", "/api/v1/workshops/abc/cleanup", "/api/v1/workshops/{id}/cleanup"},
		{"GET", "/api/v1/workshops/abc/cleanup/runs", "/api/v1/workshops/{id}/cleanup/runs"},
		{"POST", "/api/v1/workshops/abc/cleanup/runs/r1/undo",
			"/api/v1/workshops/{id}/cleanup/runs/{runId}/undo"},
		{"POST", "/api/v1/workshops/abc/cleanup/changes/c1/undo",
			"/api/v1/workshops/{id}/cleanup/changes/{changeId}/undo"},

		// The delivery board. "delivery" is a literal beside {kind}, and the
		// export sits one level deeper than the per-object PUT — so this also
		// asserts that a GET of ".../delivery/export/jira.csv" is not read as
		// a PUT target called "export".
		{"GET", "/api/v1/workshops/abc/delivery", "/api/v1/workshops/{id}/delivery"},
		{"GET", "/api/v1/workshops/abc/delivery/export/jira.csv",
			"/api/v1/workshops/{id}/delivery/export/jira.csv"},
		{"PUT", "/api/v1/workshops/abc/delivery/r1", "/api/v1/workshops/{id}/delivery/{objectId}"},
		// The plan sits one level BELOW the per-object PUT, so this asserts
		// that ".../delivery/r1/plan" is not read as the state route with an
		// object id of "r1" and a stray segment — which would silently route
		// every plan save to the column-move handler.
		{"PUT", "/api/v1/workshops/abc/delivery/r1/plan",
			"/api/v1/workshops/{id}/delivery/{objectId}/plan"},

		// Participants and archiving: more literals beside the {kind}
		// wildcard, and these carry membership writes, so a routing mistake
		// here would surface as "unknown object kind" on a security-relevant
		// endpoint.
		{"GET", "/api/v1/workshops/abc/participants", "/api/v1/workshops/{id}/participants"},
		{"POST", "/api/v1/workshops/abc/participants", "/api/v1/workshops/{id}/participants"},
		{"PATCH", "/api/v1/workshops/abc/participants/u1",
			"/api/v1/workshops/{id}/participants/{userId}"},
		{"DELETE", "/api/v1/workshops/abc/participants/u1",
			"/api/v1/workshops/{id}/participants/{userId}"},
		{"POST", "/api/v1/workshops/abc/archive", "/api/v1/workshops/{id}/archive"},
		{"POST", "/api/v1/workshops/abc/unarchive", "/api/v1/workshops/{id}/unarchive"},

		{"POST", "/api/v1/admin/users", "/api/v1/admin/users"},
		{"POST", "/api/v1/admin/users/u1/reset-password", "/api/v1/admin/users/{userId}/reset-password"},
		{"GET", "/api/v1/admin/workshops", "/api/v1/admin/workshops"},
		{"GET", "/api/v1/admin/workshops/w1/participants", "/api/v1/admin/workshops/{id}/participants"},

		// Branding: the read is open to any authenticated caller and the
		// write is administration, so they sit at different paths. A routing
		// slip that merged them would put a facilitator in charge of the
		// client's report cover.
		{"GET", "/api/v1/branding", "/api/v1/branding"},
		{"GET", "/api/v1/admin/organizations", "/api/v1/admin/organizations"},
		{"PUT", "/api/v1/admin/organizations/o1/branding",
			"/api/v1/admin/organizations/{orgId}/branding"},

		{"GET", "/api/v1/dashboard", "/api/v1/dashboard"},

		{"GET", "/api/v1/executive", "/api/v1/executive"},

		// Knowledge, notifications and administration.
		{"GET", "/api/v1/knowledge/search", "/api/v1/knowledge/search"},
		{"GET", "/api/v1/knowledge/trace", "/api/v1/knowledge/trace"},
		{"GET", "/api/v1/knowledge/assets", "/api/v1/knowledge/assets"},
		{"POST", "/api/v1/knowledge/assets", "/api/v1/knowledge/assets"},
		{"POST", "/api/v1/knowledge/assets/a1/publish", "/api/v1/knowledge/assets/{assetId}/publish"},
		{"GET", "/api/v1/notifications", "/api/v1/notifications"},
		{"POST", "/api/v1/notifications/read-all", "/api/v1/notifications/read-all"},
		{"POST", "/api/v1/notifications/n1/read", "/api/v1/notifications/{notificationId}/read"},
		{"GET", "/api/v1/admin/users", "/api/v1/admin/users"},
		{"PUT", "/api/v1/admin/users/u1/role", "/api/v1/admin/users/{userId}/role"},
		{"GET", "/api/v1/audit-events", "/api/v1/audit-events"},
		{"GET", "/api/v1/workshops/abc/summary", "/api/v1/workshops/{id}/summary"},

		// Reporting must not be swallowed by the {kind} wildcard either.
		{"GET", "/api/v1/workshops/abc/report-types", "/api/v1/workshops/{id}/report-types"},
		{"GET", "/api/v1/workshops/abc/reports", "/api/v1/workshops/{id}/reports"},
		{"POST", "/api/v1/workshops/abc/reports", "/api/v1/workshops/{id}/reports"},
		{"GET", "/api/v1/workshops/abc/reports/r1", "/api/v1/workshops/{id}/reports/{reportId}"},
		{"PUT", "/api/v1/workshops/abc/reports/r1/sections", "/api/v1/workshops/{id}/reports/{reportId}/sections"},
		{"PATCH", "/api/v1/workshops/abc/reports/r1/sections/s1", "/api/v1/workshops/{id}/reports/{reportId}/sections/{sectionId}"},
		// THE REPORT'S REVIEW IS THE ONLY CONTENT GATE LEFT, so it is the one
		// review route that must still resolve. The factor and object ones were
		// removed with approval (UAT a.iv) and are asserted ABSENT below —
		// which is a claim worth making explicitly, because a route that
		// survives a handler deletion is a nil-pointer panic rather than a 404.
		{"POST", "/api/v1/workshops/abc/reports/r1/review", "/api/v1/workshops/{id}/reports/{reportId}/review"},
		{"POST", "/api/v1/workshops/abc/reports/r1/publish", "/api/v1/workshops/{id}/reports/{reportId}/publish"},
		{"POST", "/api/v1/workshops/abc/reports/r1/versions", "/api/v1/workshops/{id}/reports/{reportId}/versions"},
		{"GET", "/api/v1/workshops/abc/reports/r1/export.html", "/api/v1/workshops/{id}/reports/{reportId}/export.html"},

		// The generic object routes.
		{"GET", "/api/v1/workshops/abc/syntheses", "/api/v1/workshops/{id}/{kind}"},
		{"POST", "/api/v1/workshops/abc/insights", "/api/v1/workshops/{id}/{kind}"},
		{"GET", "/api/v1/workshops/abc/relationships", "/api/v1/workshops/{id}/{kind}"},
		{"PATCH", "/api/v1/workshops/abc/recommendations/o1", "/api/v1/workshops/{id}/{kind}/{objectId}"},

		// Top-level catalogues.
		{"GET", "/api/v1/methodologies", "/api/v1/methodologies"},
		{"GET", "/api/v1/object-kinds", "/api/v1/object-kinds"},
		{"GET", "/api/v1/workspaces", "/api/v1/workspaces"},
		{"GET", "/api/v1/health", "/api/v1/health"},
	}

	for _, c := range cases {
		rctx := chi.NewRouteContext()
		if !r.(*chi.Mux).Match(rctx, c.method, c.path) {
			t.Errorf("%s %s did not match any route", c.method, c.path)
			continue
		}
		if got := rctx.RoutePattern(); got != c.want {
			t.Errorf("%s %s matched %q, want %q", c.method, c.path, got, c.want)
		}
	}
}

// TestContentReviewRoutesAreGone asserts the two routes approval removal took
// away, as an ABSENCE rather than by their simply not being in the table above.
//
// A removed route is easy to leave half-removed, and the halves fail
// differently: delete the handler and leave the route and Go will not build;
// delete the route and leave a client calling it and the caller gets a 404 it
// has no branch for. The table above would stay green either way, because a
// case nobody wrote asserts nothing — the same reason `client_write_gaps` had
// to assert its own scope. This states the claim.
func TestContentReviewRoutesAreGone(t *testing.T) {
	r := New()
	gone := []struct{ method, path, what string }{
		{"POST", "/api/v1/workshops/abc/factors/f1/review", "the factor Review Board"},
		{"POST", "/api/v1/workshops/abc/insights/o1/review", "the object Review Board"},
		{"POST", "/api/v1/workshops/abc/syntheses/s1/review", "the object Review Board"},
	}
	for _, c := range gone {
		rctx := chi.NewRouteContext()
		if r.(*chi.Mux).Match(rctx, c.method, c.path) {
			t.Errorf("%s %s still routes (to %q) — %s was removed with approval "+
				"on 2026-12-03 and publishing a report is the only gate left",
				c.method, c.path, rctx.RoutePattern(), c.what)
		}
	}
}
