// Package objects is the registry of reviewable object kinds — synthesis,
// factor_relationship, initiative, insight, recommendation.
//
// Phase 1 showed that a factor's list/create/edit/delete/review handlers are
// almost entirely shape-independent: what varies is the table, a handful of
// columns, and what the object may cite as evidence. Rather than write that
// same code four more times, the variation is described as data here and one
// generic handler set reads it.
//
// Everything in this file is a platform-level constant, NOT methodology
// config. A methodology decides WHICH stages exist and what they cite (that
// lives in methodology_stages.config); this registry describes what an
// insight *is*. Table and column names are therefore fixed identifiers from
// this file and never request input — the generic SQL builder relies on that.
package objects

import (
	"fmt"
	"sort"
	"strings"
)

// Field is a kind-specific column beyond the shared ones. The UI renders its
// form from these rather than hardcoding what a recommendation looks like.
type Field struct {
	Name  string `json:"name"`
	Label string `json:"label"`
	// text | textarea | enum | int | date | decimal | member
	//
	// `date` is an ISO calendar date, `decimal` a number that may have a
	// fraction (half a person-day is a real estimate), and `member` a
	// reference to somebody on the workshop's roster — the client renders a
	// picker and the server checks the id really is a member.
	Type     string   `json:"type"`
	Required bool     `json:"required"`
	Options  []string `json:"options,omitempty"`
	// OptionLabels, where present, are what a person reads for each Options
	// entry, in the same order. The stored value stays a stable key, so
	// rewording a label cannot orphan the rows already written with it.
	OptionLabels []string `json:"option_labels,omitempty"`
	Help         string   `json:"help,omitempty"`
	// Group puts a field in a named section of the form instead of the main
	// body. Delivery details are eight fields filled on the kanban, long after
	// the action was written, and inlining them would have turned the stage's
	// create form into a thirteen-field wall for something typed in front of a
	// room. The client decides how to present a group; the server does not
	// care which one a field is in.
	Group string `json:"group,omitempty"`
	// Min and Max bound an `int` field. They used to live only inside the
	// label — "Impact (1-10)" — so nothing enforced them and a recommendation
	// could be scored 500 from the form or the API. Sent to the client so the
	// input carries the same bounds the server checks.
	Min *int `json:"min,omitempty"`
	Max *int `json:"max,omitempty"`
}

func intPtr(n int) *int { return &n }

// DeliveryGroup is the form section holding what it takes to deliver an
// action — owner, dates, effort, value. Named once so the registry and the
// client cannot disagree about which string means this group.
const DeliveryGroup = "delivery"

// EvidenceLink is a many-to-many table joining this kind to the kind it cites.
// This is what makes traceability (CLAUDE.md: "Traceability First") structural
// rather than advisory — an insight's supporting themes are rows, not prose.
type EvidenceLink struct {
	CitesKind  string `json:"cites_kind"`
	Table      string `json:"-"`
	SelfCol    string `json:"-"`
	OtherCol   string `json:"-"`
	OtherTable string `json:"-"`
}

// Pairing describes a kind whose evidence is an ordered pair held in its own
// columns rather than a link table — a TOWS relationship pairs one thing
// with another under a relationship type. Kinds without a Pairing simply
// leave it nil and the generic handlers skip those columns entirely.
//
// WHAT IT PAIRS IS METHODOLOGY CONFIGURATION (DECIDED 2026-11-06).
//
// UAT asked for the TOWS matrix to pair THEMES rather than individual factors,
// which follows the participant flow: the room captures strengths, groups them
// into themes and rates those themes, so the thing worth pairing against an
// opportunity theme is a strength theme, not one sticky note.
//
// It could not become the engine's new behaviour, because two other configured
// methodologies use a relate stage over factors — Business Model Canvas pairs
// revenue streams with cost structures, and Transformation Planning declares an
// any-to-any dependency between factors. Changing the engine would have
// silently rewritten both. So `Targets` lists what a relationship MAY join and
// the relate stage's own config picks one with `"pairs": "<registry key>"`,
// defaulting to `DefaultTarget`. A new methodology still needs no code.
type Pairing struct {
	TypeCol string `json:"-"`
	// Keyed by object registry key: "factor", "synthesis".
	Targets map[string]PairTarget `json:"-"`
	// Used when the relate stage's config declares no `pairs`.
	DefaultTarget string `json:"default_target"`
}

// PairTarget is one kind of thing a relationship may join, with the columns
// that hold it and the SQL that answers "which factor category is this?".
type PairTarget struct {
	SourceCol string
	TargetCol string
	// Table holding the endpoints, for the belongs-to-this-workshop check.
	Table string
	// Noun used in validation messages the user reads ("factor", "theme").
	Noun string
	// CategoriesSQL takes ($1 = object id, $2 = workshop id) and returns zero
	// or more factor category ids.
	//
	// A factor HAS a category, so it returns exactly one row. A theme does
	// NOT — `syntheses` has no category column, deliberately: whether a theme
	// may span categories is a methodology question the engine refuses to
	// answer, so the category is DERIVED from the notes the theme cites. That
	// also means it stays correct when notes are regrouped, which a column
	// stamped at creation would not.
	//
	// More than one row is therefore a real state and not an error: a theme
	// holding both strengths and weaknesses has no single category, so it
	// cannot sit in an SO cell. resolvePairing refuses it and says which
	// categories it found, rather than picking one.
	CategoriesSQL string
}

// TargetKeys returns every pair target's registry key in a STABLE order.
//
// Go map iteration is randomised, and the generic SQL builder selects these
// columns positionally — the read path's column list and the scanner's
// destination list have to agree every time or a relationship comes back with
// its endpoints swapped between kinds, intermittently. Sorted, so the order is
// a property of the registry rather than of one process's hash seed.
func (p *Pairing) TargetKeys() []string {
	keys := make([]string, 0, len(p.Targets))
	for k := range p.Targets {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// TargetFor returns the pair target a relate stage's config selects.
//
// An unknown `pairs` value falls back to the default rather than failing: the
// value comes from methodology config, and a typo there should not make the
// stage unusable — but it must not invent a table either, which is why only
// registry keys resolve.
func (p *Pairing) TargetFor(pairs string) PairTarget {
	if t, ok := p.Targets[pairs]; ok {
		return t
	}
	return p.Targets[p.DefaultTarget]
}

// TargetsFor resolves a relate stage's `pairs` list to the targets it admits,
// in TargetKeys() order.
//
// A STAGE MAY NOW ADMIT MORE THAN ONE KIND AT ONCE (UAT a.ix, 2026-12-03), and
// that is why this exists beside TargetFor rather than replacing it.
//
// The requirement is that only the top-rated items of each category carry onto
// the matrix axes, "and to accept both notes and themes as the ranked items".
// Ranked together, a strength axis can perfectly well offer two notes and one
// theme while the opportunity axis offers three themes — so the pair the room
// then drags out is a note against a theme. Resolving ONE target kind for the
// whole stage cannot express that: it is the endpoints, not the stage, that
// have a kind.
//
// Unknown keys are dropped rather than refused, and an empty result falls back
// to the default, for the same reason TargetFor does: the list is methodology
// configuration and a typo there must not make the stage unusable.
func (p *Pairing) TargetsFor(pairs []string) map[string]PairTarget {
	out := map[string]PairTarget{}
	for _, key := range pairs {
		if t, ok := p.Targets[key]; ok {
			out[key] = t
		}
	}
	if len(out) == 0 {
		out[p.DefaultTarget] = p.Targets[p.DefaultTarget]
	}
	return out
}

// NounsFor lists the admitted targets' nouns, plural, for a message somebody
// reads — "themes", or "notes and themes".
//
// It exists so a refusal can name what the stage DOES pair without the handler
// assuming there is exactly one such noun. The previous wording was built on
// that assumption ("this stage pairs themes"), and with a mixed set it would
// have named one of two and sent somebody looking for a rule that is not there.
func (p *Pairing) NounsFor(admitted map[string]PairTarget) string {
	nouns := make([]string, 0, len(admitted))
	for _, key := range p.TargetKeys() {
		if t, ok := admitted[key]; ok {
			nouns = append(nouns, t.Noun+"s")
		}
	}
	switch len(nouns) {
	case 0:
		return ""
	case 1:
		return nouns[0]
	default:
		return strings.Join(nouns[:len(nouns)-1], ", ") + " and " + nouns[len(nouns)-1]
	}
}

// ParentRef is CONTAINMENT, and it is deliberately not an EvidenceLink.
//
// The distinction is load-bearing. Evidence is citation: many-to-many, "this
// insight is supported by those themes", and what the traceability chain and
// the report's evidence_chain walk. A parent is structure: one-to-many, "this
// action is part of that initiative", held in a column on the child.
//
// Modelling containment as a link table would have been cheaper — the generic
// machinery already handles those — and wrong in a way that only shows up
// later: a link table cannot say "exactly one", so an action could be filed
// under two initiatives and the matrix would draw it twice, which is the bug
// a factor cited by two themes already has on the capture board.
type ParentRef struct {
	// Column on THIS kind's table.
	Column string `json:"column"`
	// Registry key of the containing kind.
	Kind string `json:"kind"`
	// The parent's table, for the belongs-to-this-workshop check.
	Table string `json:"-"`
}

// HostedRule is "a stage of this type, which declares this config key".
//
// THE CONFIG KEY IS THE POINT, not decoration. Two other methodologies have
// relate stages — Business Model Canvas and Transformation Planning — and
// neither asked for actions inside their cells. A bare "hosted by a relate
// stage" would have silently given both of them a kind they never declared,
// which is the genericity leak this engine's test suite exists to find. With
// `RequiresConfigKey`, hosting is something a methodology OPTS INTO in the
// same jsonb that drives the rest of the screen.
type HostedRule struct {
	StageType string `json:"stage_type"`
	// A key the hosting stage's config must declare. Empty means any stage of
	// that type will do.
	RequiresConfigKey string `json:"requires_config_key,omitempty"`
}

type Kind struct {
	Key   string `json:"key"`
	Table string `json:"-"`
	// Plural URL segment under /workshops/{id}/.
	Route string `json:"route"`
	Label string `json:"label"`
	// Which stage_type renders this kind. The route dispatches on stage type,
	// so this is how a stage finds its object kind without naming it.
	//
	// EMPTY IS A REAL VALUE: `initiative` is created inside another kind's
	// stage and no stage produces it. ByStageType must therefore never match
	// on "" — see the guard there.
	StageType string `json:"stage_type"`
	// HostedBy names stages where this kind may be created even though none
	// of them PRODUCES it. requireStageForKind accepts any of these in
	// addition to StageType.
	HostedBy []HostedRule `json:"hosted_by,omitempty"`
	// TypeCol scopes the kind to a methodology config row, for a kind that is
	// not a Pairing. `initiative` lives in one relationship type — one TOWS
	// quadrant — so it carries the same relationship_type_id a relationship
	// does, without the pair of endpoints.
	TypeCol string `json:"type_col,omitempty"`
	// Ordered means the kind carries `board_position`: a hand-set order a
	// facilitator drags into place. See SetObjectOrder for why that order is
	// authoritative here and is NOT on the capture board.
	Ordered bool `json:"ordered"`
	// DeliveryCol is the column holding where this kind sits on a delivery
	// board — the kanban that tracks agreed work to completion after the
	// workshop. Empty means the kind has no such state, and a stage
	// configuring a board over it is refused.
	//
	// The COLUMN is platform; the COLUMN'S VALUES are not. What states exist
	// is declared by the stage that draws the board, which is why there is no
	// CHECK on the column and no list of state keys anywhere in this package.
	//
	// It is deliberately not exposed in the catalogue JSON: the client learns
	// the kind and the states from stage config and never needs the column.
	DeliveryCol string `json:"-"`
	// Parent is the kind this one is contained by, if any.
	Parent *ParentRef `json:"parent,omitempty"`
	// TitleRequired is false for kinds whose title is optional (a relationship
	// may be identified by its endpoints alone).
	TitleRequired bool `json:"title_required"`
	// HasDescription is false for kinds with no `description` column at all.
	// factor_relationships carries `narrative` instead, so the generic SQL
	// must not select or insert a description for it.
	HasDescription bool `json:"has_description"`
	// DescriptionRequired mirrors the COLUMN's nullability, and it is NOT
	// uniform across the kinds that have one: `insights.description` and
	// `recommendations.description` are `not null`, while
	// `syntheses.description` is nullable (canonical schema). insertObject
	// used to require a description from every kind with HasDescription,
	// justified as "it is NOT NULL for every kind that has one" — which was
	// true of two kinds out of three. The cost landed on the capture board,
	// where stacking two notes asks only for a NAME and could therefore never
	// succeed: "What this theme says is required." A rule the database does
	// not have must not be invented here.
	DescriptionRequired bool   `json:"description_required"`
	DescriptionLabel    string `json:"description_label"`
	// ContributorRoles are the workshop roles that may CREATE and EDIT this
	// kind. Empty means the platform default below.
	//
	// IT IS PER KIND BECAUSE THE ANSWER IS NOT THE SAME FOR ALL OF THEM
	// (DECIDED 2026-11-14). One list governed every kind, and it was
	// facilitator+analyst on App Spec §3.17's reasoning: participants
	// contribute factors, and shaping them into themes and insights is
	// analytical work.
	//
	// The participant flow shipped on 2026-11-06 reversed half of that and the
	// server was never told. Stage 1 is Strengths and EVERYTHING done to
	// strengths happens there — capture the notes, group them into themes,
	// rate those themes — so the capture board offers a participant the
	// stacking gesture (`canStack={contributor && ...}`) while CreateObject
	// refused them. They dragged one note onto another, named the theme, and
	// got a 403. The UI promised a gesture the server would not honour, which
	// is the same shape as "disable user" disabling nothing: two places
	// answering one question separately.
	//
	// Only `synthesis` opens. An insight is a CLAIM about the evidence and a
	// recommendation commits the organisation to work, so §3.17 still holds
	// for them — and `objects.js` asserts that a participant is still refused
	// there, or this becomes "participants may do anything".
	//
	// SERVED RESOLVED, NEVER RAW. `All()` fills this from Contributors() before
	// the catalogue goes out, so a nil list reaches the client as the platform
	// default rather than as `null`. The client needs the answer, not the
	// override: re-deriving "nil means facilitator and analyst" in React would
	// be two places answering one question, which is how the capture board came
	// to offer a stacking gesture the server refused.
	ContributorRoles []string `json:"contributor_roles"`
	// ExclusivePairs name fields of which AT MOST ONE may hold a value.
	//
	// An action's owner is either somebody on the roster or a typed name, and
	// the database says so with a CHECK — but a CHECK speaks SQLSTATE, and
	// "23514" is not an answer to give somebody filling in a form. Declaring
	// the rule here lets the generic handler make the contradiction
	// unreachable (setting one clears the other) instead of merely refusing
	// it, and keeps objects.go free of any particular kind's field names.
	ExclusivePairs [][2]string    `json:"exclusive_pairs,omitempty"`
	Fields         []Field        `json:"fields"`
	Evidence       []EvidenceLink `json:"evidence"`
	Pairing        *Pairing       `json:"pairing,omitempty"`
}

// DefaultContributorRoles may create and edit an analysis object whose kind
// names no roles of its own.
var DefaultContributorRoles = []string{"facilitator", "analyst"}

// Contributors is the roles that may create and edit this kind — the kind's
// own list, or the platform default. Always call this rather than reading the
// field: a nil list means "the default", not "nobody".
func (k *Kind) Contributors() []string {
	if len(k.ContributorRoles) == 0 {
		return DefaultContributorRoles
	}
	return k.ContributorRoles
}

// registry is keyed by Kind.Key.
var registry = map[string]*Kind{
	"synthesis": {
		Key:            "synthesis",
		HasDescription: true,
		Table:          "syntheses",
		Route:          "syntheses",
		Label:          "Theme",
		StageType:      "synthesize",
		TitleRequired:  true,
		// A theme's NAME is the claim ("these notes are the same thing"); the
		// description elaborates on it. The column is nullable and so is this,
		// which is what lets a theme be made by stacking two notes on the
		// capture board with nothing but a name.
		DescriptionRequired: false,
		DescriptionLabel:    "What this theme says",
		// PARTICIPANTS SEE THEMES, AND DO NOT MAKE THEM (UAT b.v, 2026-12-03).
		//
		// This REVERSES the opening of 2026-11-14, which was itself closing the
		// gap the participant flow had left between a gesture the board offered
		// and a server that refused it. The direction changed, not the rule:
		// "Participants no longer create themes" is a decision about who does
		// the synthesis, and the user confirmed it against the 6 November
		// decision that had deliberately given them the gesture.
		//
		// So there is no ContributorRoles here at all — synthesis falls back to
		// the platform default, like every other analysis object. A list
		// spelling out the default would be a line that reads as a special case
		// while saying nothing, and the next person would wonder what it was
		// for. The capture board withholds the stacking gesture to match, which
		// is the half that has to move with it: a gesture the server refuses is
		// the defect this kind has already had once.
		Fields: []Field{},
		Evidence: []EvidenceLink{
			{CitesKind: "factor", Table: "synthesis_factors", SelfCol: "synthesis_id", OtherCol: "factor_id", OtherTable: "factors"},
		},
	},
	"factor_relationship": {
		Key:              "factor_relationship",
		Table:            "factor_relationships",
		Route:            "relationships",
		Label:            "Relationship",
		StageType:        "relate",
		TitleRequired:    false,
		DescriptionLabel: "",
		Fields: []Field{
			{Name: "narrative", Label: "Strategic narrative", Type: "textarea",
				Help: "Why pairing these two factors matters."},
			{Name: "strategic_option", Label: "Strategic option", Type: "textarea",
				Help: "The move this pairing suggests."},
		},
		// A relationship's evidence is the ordered pair in its own columns,
		// not a link table, so it declares a Pairing instead.
		Evidence: []EvidenceLink{},
		Pairing: &Pairing{
			TypeCol:       "relationship_type_id",
			DefaultTarget: "factor",
			Targets: map[string]PairTarget{
				"factor": {
					SourceCol: "source_factor_id",
					TargetCol: "target_factor_id",
					Table:     "factors",
					Noun:      "factor",
					CategoriesSQL: `select factor_category_id::text from public.factors
						where id = $1 and workshop_id = $2`,
				},
				"synthesis": {
					SourceCol: "source_synthesis_id",
					TargetCol: "target_synthesis_id",
					Table:     "syntheses",
					Noun:      "theme",
					// DERIVED, because `syntheses` has no category column. One
					// row means the theme's notes all share a category; several
					// mean it spans them, which resolvePairing reports rather
					// than resolving — see PairTarget.CategoriesSQL.
					CategoriesSQL: `select distinct f.factor_category_id::text
						from public.synthesis_factors sf
						join public.factors f on f.id = sf.factor_id
						where sf.synthesis_id = $1 and f.workshop_id = $2`,
				},
			},
		},
	},
	"insight": {
		Key:            "insight",
		HasDescription: true,
		Table:          "insights",
		Route:          "insights",
		Label:          "Insight",
		StageType:      "interpret",
		TitleRequired:  true,
		// `insights.description` is `not null`.
		DescriptionRequired: true,
		DescriptionLabel:    "What this insight says",
		Fields: []Field{
			{Name: "strategic_significance", Label: "Strategic significance", Type: "textarea",
				Help: "Why this matters to the objective."},
		},
		Evidence: []EvidenceLink{
			{CitesKind: "synthesis", Table: "insight_syntheses", SelfCol: "insight_id", OtherCol: "synthesis_id", OtherTable: "syntheses"},
			{CitesKind: "factor_relationship", Table: "insight_factor_relationships", SelfCol: "insight_id", OtherCol: "factor_relationship_id", OtherTable: "factor_relationships"},
		},
	},
	// A heading in one TOWS quadrant, under which that quadrant's actions sit
	// — "INVEST IN PARTNERS", "BUILD OUT NEW FOCUSSED SALES CAMPAIGNS".
	//
	// ONE PER QUADRANT. The same name appearing in SO and in WO is two
	// initiatives, which is what makes "which quadrant produced this
	// programme" answerable at all.
	//
	// It has no stage of its own: it is created inside the relate stage, so
	// its StageType is empty and HostedBy carries the rule instead. A second
	// kind claiming StageType "relate" would have been the obvious shortcut
	// and is a live bug — ByStageType scans a MAP, whose iteration order Go
	// randomises, so the relate stage would have resolved to a relationship
	// on some requests and to an initiative on others.
	"initiative": {
		Key:            "initiative",
		HasDescription: true,
		Table:          "initiatives",
		Route:          "initiatives",
		Label:          "Initiative",
		StageType:      "",
		HostedBy:       []HostedRule{{StageType: "relate", RequiresConfigKey: "actions"}},
		TypeCol:        "relationship_type_id",
		Ordered:        true,
		TitleRequired:  true,
		// `initiatives.description` is nullable, like `syntheses.description`.
		// The heading IS the claim; the cell collects a name in one keystroke
		// and must not be refused for want of a paragraph.
		DescriptionRequired: false,
		DescriptionLabel:    "What this initiative covers",
		Fields:              []Field{},
		Evidence:            []EvidenceLink{},
	},
	"recommendation": {
		Key:            "recommendation",
		HasDescription: true,
		Table:          "recommendations",
		Route:          "recommendations",
		Label:          "Recommendation",
		StageType:      "recommend",
		// Created from the matrix cell as well as from the Recommendations
		// stage. The relate rule requires the stage to DECLARE `actions`, so
		// Business Model Canvas and Transformation Planning — both of which
		// have relate stages and neither of which asked for this — are
		// untouched.
		HostedBy: []HostedRule{{StageType: "relate", RequiresConfigKey: "actions"}},
		Ordered:  true,
		// A recommendation is the only kind that outlives the workshop as a
		// piece of work somebody has to do, so it is the only one with a
		// delivery state. A theme or an insight is a finding; it is never
		// "in progress".
		DeliveryCol:   "delivery_state",
		Parent:        &ParentRef{Column: "initiative_id", Kind: "initiative", Table: "initiatives"},
		TitleRequired: true,
		// NULLABLE SINCE 2026-11-09, and the column was what changed.
		//
		// The TOWS matrix collects an action as one line — "Build out AI
		// messaging that differentiates us" — typed in front of the room, and
		// its quick-add offers the body as "More detail (optional)". The
		// column was NOT NULL, so Go correctly required it and the form could
		// never satisfy its own promise: adding an action failed with "What to
		// do is required." The same shape as the theme-naming prompt, which is
		// why this field exists at all — except that time Go had invented a
		// rule the schema did not have, and this time the schema was wrong
		// about the product. See 20261109120000_an_action_is_one_line.sql.
		//
		// `insights.description` stays required: an insight is a CLAIM and the
		// description is what it claims. The asymmetry is the point.
		DescriptionRequired: false,
		DescriptionLabel:    "What to do",
		// An owner is a person on the roster OR a typed name, never both.
		ExclusivePairs: [][2]string{{"owner_user_id", "owner_name"}},
		Fields: []Field{
			{Name: "priority", Label: "Priority", Type: "enum", Required: true,
				Options: []string{"critical", "high", "medium", "low"}},
			{Name: "benefits", Label: "Expected benefits", Type: "textarea"},
			{Name: "risks", Label: "Risks", Type: "textarea"},
			{Name: "impact_score", Label: "Impact (1-10)", Type: "int",
				Min: intPtr(1), Max: intPtr(10)},
			{Name: "feasibility_score", Label: "Feasibility (1-10)", Type: "int",
				Min: intPtr(1), Max: intPtr(10)},

			// ---- what it takes to deliver it (UAT 2026-11-14) ----
			//
			// EVERY ONE OPTIONAL. They are filled on the kanban, often in the
			// last ten minutes of a session; a required field here would stop
			// the action being recorded at all.
			//
			// They are GROUPED so the Recommendations stage's create form does
			// not become thirteen fields for something typed in front of a
			// room — the group is a presentation hint the server ignores.
			{Name: "owner_user_id", Label: "Owner", Type: "member", Group: DeliveryGroup,
				Help: "Somebody in this workshop."},
			{Name: "owner_name", Label: "…or a name", Type: "text", Group: DeliveryGroup,
				Help: "For an owner who was not in the room. Only one of the two."},
			{Name: "start_date", Label: "Starts", Type: "date", Group: DeliveryGroup},
			{Name: "end_date", Label: "Ends", Type: "date", Group: DeliveryGroup},
			{Name: "effort_person_days", Label: "Effort (person-days)", Type: "decimal",
				Group: DeliveryGroup, Min: intPtr(0),
				Help: "One unit for every action, so two of them can be added together."},

			// THE VALUE IS AN AMOUNT AND A UNIT. A sentence cannot be totalled,
			// sorted, or weighed against the effort beside it. The database
			// refuses one without the other; the unit list lives here and
			// nowhere else, so adding one is this line rather than a migration.
			{Name: "value_amount", Label: "Business value", Type: "decimal",
				Group: DeliveryGroup, Min: intPtr(0)},
			{Name: "value_unit", Label: "Unit", Type: "enum", Group: DeliveryGroup,
				Options: []string{
					"money_annual", "money_once", "person_days",
					"errors_avoided", "count_annual",
				},
				OptionLabels: []string{
					"Money, per year", "Money, one-off", "Person-days freed, per year",
					"Errors avoided, per year", "Other count, per year",
				}},
			{Name: "value_basis", Label: "How it was worked out", Type: "text",
				Group: DeliveryGroup,
				Help:  "One line, so the figure can be argued with later."},
		},
		Evidence: []EvidenceLink{
			{CitesKind: "insight", Table: "recommendation_insights", SelfCol: "recommendation_id", OtherCol: "insight_id", OtherTable: "insights"},
		},
	},
}

func ByKey(key string) (*Kind, error) {
	k, ok := registry[key]
	if !ok {
		return nil, fmt.Errorf("unknown object kind %q", key)
	}
	return k, nil
}

func ByRoute(route string) (*Kind, error) {
	for _, k := range registry {
		if k.Route == route {
			return k, nil
		}
	}
	return nil, fmt.Errorf("unknown object route %q", route)
}

// ByStageType finds the kind a stage of this type PRODUCES.
//
// Produces, not hosts: a relate stage produces relationships and hosts
// initiatives and actions, and the three callers (AI context, the dashboard
// and derived stage status) all want the first. HostedBy is deliberately not
// consulted here.
//
// The empty stage type matches nothing. `initiative` declares StageType "",
// and without this guard a lookup for a stage type no kind produces would
// return it — from a map, so intermittently.
func ByStageType(stageType string) (*Kind, error) {
	if stageType == "" {
		return nil, fmt.Errorf("no object kind for an empty stage type")
	}
	for _, k := range registry {
		if k.StageType == stageType {
			return k, nil
		}
	}
	return nil, fmt.Errorf("no object kind for stage type %q", stageType)
}

// StageRules lists every way this kind may reach a stage: the type that
// produces it (with no config condition), plus each hosting rule.
func (k *Kind) StageRules() []HostedRule {
	out := []HostedRule{}
	if k.StageType != "" {
		out = append(out, HostedRule{StageType: k.StageType})
	}
	return append(out, k.HostedBy...)
}

// StageTypeNames is the human list for a refusal message.
func (k *Kind) StageTypeNames() []string {
	seen := map[string]bool{}
	out := []string{}
	for _, rule := range k.StageRules() {
		if seen[rule.StageType] {
			continue
		}
		seen[rule.StageType] = true
		out = append(out, rule.StageType)
	}
	return out
}

// All returns every kind, for the /object-kinds catalogue the UI renders
// its forms from.
func All() []*Kind {
	out := make([]*Kind, 0, len(registry))
	// Stable order so the catalogue response doesn't churn between calls.
	for _, key := range []string{"synthesis", "factor_relationship", "initiative", "insight", "recommendation"} {
		k, ok := registry[key]
		if !ok {
			continue
		}
		// A COPY, with ContributorRoles RESOLVED. The registry entry keeps nil
		// meaning "the default"; the catalogue must state the answer, because a
		// client that received `null` would have to re-derive the default and
		// could then disagree with the server about who may write.
		//
		// Copied rather than filled in place: the registry is a package
		// variable read by every request, and writing to it here would be a
		// data race on the first concurrent call.
		c := *k
		c.ContributorRoles = k.Contributors()
		out = append(out, &c)
	}
	return out
}

// EvidenceFor returns the link definition by cited kind, if this kind may
// cite it at all.
func (k *Kind) EvidenceFor(citesKind string) *EvidenceLink {
	for i := range k.Evidence {
		if k.Evidence[i].CitesKind == citesKind {
			return &k.Evidence[i]
		}
	}
	return nil
}

// FieldNames lists the kind-specific column names, for SELECT and INSERT.
func (k *Kind) FieldNames() []string {
	out := make([]string, 0, len(k.Fields))
	for _, f := range k.Fields {
		out = append(out, f.Name)
	}
	return out
}

func (k *Kind) Field(name string) *Field {
	for i := range k.Fields {
		if k.Fields[i].Name == name {
			return &k.Fields[i]
		}
	}
	return nil
}
