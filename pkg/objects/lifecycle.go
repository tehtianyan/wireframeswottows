package objects

// The governance lifecycle, after approval was removed (UAT 2026-12-03).
//
// ONE STATEMENT OF THE RULE, because the thing being removed was spread across
// roughly a hundred and ninety sites in Go and React, each spelling it out for
// itself: `state = 'approved'`, `state <> 'rejected'`, `in ('draft','submitted',
// 'approved')`. That is how `admin` and `platform_admin` came to disagree, and
// how `workspace_members` kept the write policies `workshop_members` had closed.
// Every reader now asks this package.
//
// WHAT THE STATES MEAN NOW:
//
//	draft      being written; not yet shared with the room
//	submitted  present, and part of the workshop. The resting state.
//	archived   withdrawn — kept, never destroyed
//
// There is no approval. The user was asked whether removing it should stop at
// notes and chose to remove it from all five object kinds, having been told
// what it costs. Publishing a report is now the only gate on what reaches an
// executive, which is why `public.reports` keeps a lifecycle of its own and is
// deliberately not described here.
//
// `archived` IS LOAD-BEARING. Deduplicate and Fix folds a duplicate into it,
// and that is the whole reason a merge is undoable rather than destructive.
const (
	StateDraft     = "draft"
	StateSubmitted = "submitted"
	StateArchived  = "archived"
)

// States is the complete vocabulary, in lifecycle order. It mirrors the CHECK
// added by 20261203100000; `tests/suites/objects.js` compares the two against
// `pg_constraint` rather than restating either, because a list written into a
// test agrees with itself and not with the column.
var States = []string{StateDraft, StateSubmitted, StateArchived}

// ValidState reports whether a state is one the schema will accept.
func ValidState(s string) bool {
	for _, v := range States {
		if v == s {
			return true
		}
	}
	return false
}

// SQLVisible is the predicate every reader uses: everything the workshop still
// stands behind.
//
// PHRASED AS AN EXCLUSION ON PURPOSE. `in ('draft','submitted')` is the same set
// today and would silently drop a sixth state the day one is added, which is
// precisely the failure this package exists to prevent — a reader that is
// correct about the vocabulary it was written against and silent about the one
// beside it. Takes a table alias because most of these queries join.
func SQLVisible(alias string) string {
	if alias == "" {
		return "state <> '" + StateArchived + "'"
	}
	return alias + ".state <> '" + StateArchived + "'"
}

// SQLWithdrawn is the opposite, for the surfaces that report what has been taken
// back — the published report's stale-citation alert, chiefly.
func SQLWithdrawn(alias string) string {
	if alias == "" {
		return "state = '" + StateArchived + "'"
	}
	return alias + ".state = '" + StateArchived + "'"
}

// NOTHING IS FROZEN BY STATE ANY MORE, and there is deliberately no Frozen()
// helper here saying so.
//
// Before approval was removed, an approved object's wording was frozen so an
// approval always referred to text somebody had actually approved. With no
// approval there is no such promise to keep. A `func Frozen(string) bool` that
// returns false whatever it is handed would be a guard that cannot fire —
// protection that reads as tested and never is, which this codebase has
// already removed twice. The freeze checks come out at their call sites
// instead.
//
// The freeze that genuinely remains is the WORKSHOP's:
// `refuse_if_workshop_archived()`, a trigger on every workshop-scoped content
// table, enforced in the database precisely so no handler can forget it.
