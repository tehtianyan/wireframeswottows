package objects

import "testing"

// A RELATE STAGE MAY ADMIT MORE THAN ONE KIND (UAT a.ix, 2026-12-03).
//
// These are pure, so they are tested here rather than over HTTP: a rule that
// costs a running database and a seeded workshop to check is a rule nobody
// checks on the way past. The same argument as `planCleanup` being pure.

func TestTargetsForAdmitsSeveral(t *testing.T) {
	rel, err := ByKey("factor_relationship")
	if err != nil {
		t.Fatalf("factor_relationship is not in the registry: %v", err)
	}
	p := rel.Pairing
	if p == nil {
		t.Fatal("factor_relationship has no Pairing")
	}

	both := p.TargetsFor([]string{"synthesis", "factor"})
	if len(both) != 2 {
		t.Fatalf("a stage admitting both kinds resolves to %d targets, want 2", len(both))
	}
	if both["factor"].SourceCol != "source_factor_id" {
		t.Errorf("factor source column = %q", both["factor"].SourceCol)
	}
	if both["synthesis"].TargetCol != "target_synthesis_id" {
		t.Errorf("synthesis target column = %q", both["synthesis"].TargetCol)
	}
	// THE POINT OF THE CHANGE: the two halves come from DIFFERENT targets, so
	// a note paired against a theme writes one column from each. A single
	// resolved target could not have supplied both.
	if both["factor"].SourceCol == both["synthesis"].SourceCol {
		t.Error("the two admitted kinds share a source column, so a mixed pair is unrepresentable")
	}
}

func TestTargetsForKeepsTheOldSingleForm(t *testing.T) {
	// Three deployed methodologies carry `"pairs": "factor"` or `"synthesis"`,
	// read as a one-element list. If this stopped working, every pairing in
	// Business Model Canvas and Transformation Planning would be refused.
	rel, _ := ByKey("factor_relationship")
	one := rel.Pairing.TargetsFor([]string{"factor"})
	if len(one) != 1 {
		t.Fatalf("a stage admitting one kind resolves to %d targets, want 1", len(one))
	}
	if _, ok := one["factor"]; !ok {
		t.Error("the single admitted kind is not the one asked for")
	}
}

func TestTargetsForFallsBackRatherThanEmptying(t *testing.T) {
	// A TYPO IN CONFIG MUST NOT MAKE A STAGE UNUSABLE, which is the rule
	// TargetFor already followed. An empty result would mean no endpoint could
	// ever be resolved, so every pairing on that stage would be refused with a
	// message about belonging to the workshop — a confidently wrong cause.
	rel, _ := ByKey("factor_relationship")
	for _, pairs := range [][]string{
		{},
		{"sythesis"}, // misspelt
		{"insight"},  // a real registry key, but not a pair target
	} {
		got := rel.Pairing.TargetsFor(pairs)
		if len(got) != 1 {
			t.Fatalf("TargetsFor(%v) resolved %d targets, want the 1 default", pairs, len(got))
		}
		if _, ok := got[rel.Pairing.DefaultTarget]; !ok {
			t.Errorf("TargetsFor(%v) did not fall back to %q", pairs, rel.Pairing.DefaultTarget)
		}
	}
}

func TestNounsForNamesEveryAdmittedKind(t *testing.T) {
	rel, _ := ByKey("factor_relationship")
	p := rel.Pairing

	// ONE KIND READS AS IT ALWAYS DID, so the refusals the other methodologies
	// produce are unchanged by this work.
	if got := p.NounsFor(p.TargetsFor([]string{"factor"})); got != "factors" {
		t.Errorf("one admitted kind = %q, want %q", got, "factors")
	}

	// TWO KINDS NAME BOTH. The previous wording was built on there being
	// exactly one admitted noun ("this stage pairs themes"), and with a mixed
	// set it would have named one of two — sending somebody looking for a rule
	// that is not there, which is the explainMailFailure mistake.
	got := p.NounsFor(p.TargetsFor([]string{"synthesis", "factor"}))
	if got != "factors and themes" {
		t.Errorf("two admitted kinds = %q, want %q", got, "factors and themes")
	}

	// STABLE ORDER, because TargetKeys() sorts and the message is read by
	// people. A refusal whose wording changed between requests would look like
	// two different rules.
	if second := p.NounsFor(p.TargetsFor([]string{"factor", "synthesis"})); second != got {
		t.Errorf("the noun list depends on config order: %q vs %q", got, second)
	}
}

func TestCatalogueStatesContributorsRatherThanNil(t *testing.T) {
	// THE CLIENT NEEDS THE ANSWER, NOT THE OVERRIDE (UAT b.v). A nil list means
	// "the platform default" in the registry; serving that as `null` would make
	// React re-derive the default, and two places answering one question is how
	// the capture board came to offer a stacking gesture Go refused with a 403.
	for _, k := range All() {
		if len(k.ContributorRoles) == 0 {
			t.Errorf("%s reaches the catalogue with no contributor roles", k.Key)
		}
	}

	// AND THE REGISTRY ITSELF IS UNTOUCHED by that resolution — All() copies,
	// because the registry is a package variable read by every request and
	// writing to it would be a data race on the first concurrent call.
	syn := registry["synthesis"]
	if len(syn.ContributorRoles) != 0 {
		t.Errorf("All() wrote resolved roles back into the registry: %v", syn.ContributorRoles)
	}

	// PARTICIPANTS SEE THEMES READ-ONLY (b.v), and the other kinds were never
	// open. Both halves, or this becomes "nobody may write anything".
	byKey := map[string][]string{}
	for _, k := range All() {
		byKey[k.Key] = k.ContributorRoles
	}
	for _, kind := range []string{"synthesis", "insight", "recommendation"} {
		for _, role := range byKey[kind] {
			if role == "participant" {
				t.Errorf("%s admits a participant as a contributor", kind)
			}
		}
	}
	for _, kind := range []string{"synthesis", "insight", "recommendation"} {
		if len(byKey[kind]) == 0 {
			t.Errorf("%s admits nobody at all", kind)
		}
	}
}
