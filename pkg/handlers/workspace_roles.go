// Workspace access: the grant that nothing in the product could make.
//
// FOUND 2026-12-01, from a UAT report that read as a bug and was a missing
// feature: a real facilitator was added to a workshop as `facilitator`, and
// `/w/new` still told them "you are not a facilitator in any workspace, so you
// cannot create a workshop". Both statements were true. Creating a workshop
// turns on the WORKSPACE role (App Spec §3.16) and they are two different
// columns — and `workspace_members.role` was written in exactly ONE line of Go,
// hardcoded to 'member' in InviteParticipant, with no grant path anywhere.
//
// So on production: 18 member, 2 analyst, 2 viewer, 1 owner, and ZERO
// facilitators. Exactly one account could create a workshop, and only because
// it was seeded straight into the database rather than invited through the
// product. Every person who ever arrived the supported way was permanently
// unable to start a workshop, with no screen anywhere that could say why or
// change it.
//
// The roster has been REPORTING this for months — AdminRoster prints
// "NO WORKSPACE ACCESS" beside anybody missing the membership — which is the
// shape worth noticing: the product could see the problem and not fix it.
//
// Platform-admin only, and gated on profiles.global_role like the rest of
// /admin, for the reason ListAdminWorkshops gives: a workspace whose owner has
// left needs servicing by somebody who is not in it, and "add yourself first"
// is the problem rather than the fix.
package handlers

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"

	"swot-tows/pkg/audit"
	"swot-tows/pkg/authz"
	"swot-tows/pkg/response"
)

type AdminWorkspaceMember struct {
	UserID string `json:"user_id"`
	Email  string `json:"email"`
	Name   string `json:"name"`
	Role   string `json:"role"`
	// CanCreate comes from authz.WorkspaceRoleMayCreateWorkshops, NOT from a
	// list repeated here. It is the whole point of the screen: an administrator
	// has to see which roles carry the authority before granting one, and a
	// panel computing its own answer would be confidently wrong in the way the
	// branding preview was.
	CanCreate bool `json:"can_create_workshops"`
	// Status so a grant to a disabled account reads as what it is. The grant is
	// ALLOWED — authz refuses a disabled profile at every gate, so it hands back
	// nothing — but a row showing `facilitator` with no hint that the account is
	// switched off is the kind of screen somebody acts on wrongly.
	Status    string `json:"status"`
	Workshops int    `json:"workshop_count"`
}

type AdminWorkspace struct {
	ID        string                 `json:"id"`
	Name      string                 `json:"name"`
	OrgName   string                 `json:"organization_name"`
	Workshops int                    `json:"workshop_count"`
	Members   []AdminWorkspaceMember `json:"members"`
}

// ListAdminWorkspaces — GET /admin/workspaces
//
// Every workspace on the platform with its members and their workspace roles.
// Deliberately NOT scoped to the caller's own memberships, for the same reason
// ListAdminWorkshops is not.
func ListAdminWorkspaces(w http.ResponseWriter, r *http.Request) {
	pool, _, ok := requirePlatformAdmin(w, r)
	if !ok {
		return
	}
	ctx := r.Context()

	rows, err := pool.Query(ctx, `
		select ws.id::text, ws.name, o.name,
		       (select count(*)::int from public.workshops wk where wk.workspace_id = ws.id)
		from public.workspaces ws
		join public.organizations o on o.id = ws.organization_id
		order by o.name, ws.name`)
	if err != nil {
		failDB(w, err)
		return
	}
	spaces := []AdminWorkspace{}
	index := map[string]int{}
	for rows.Next() {
		var s AdminWorkspace
		if err := rows.Scan(&s.ID, &s.Name, &s.OrgName, &s.Workshops); err != nil {
			rows.Close()
			failDB(w, err)
			return
		}
		s.Members = []AdminWorkspaceMember{}
		index[s.ID] = len(spaces)
		spaces = append(spaces, s)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		failDB(w, err)
		return
	}

	// ONE query for every workspace's members, grouped in Go. A per-workspace
	// query would be the N+1 that loadStepCounts was written to avoid on the
	// dashboard; there is one workspace today and that is not a reason to write
	// the shape that breaks at ten.
	mrows, err := pool.Query(ctx, `
		select m.workspace_id::text, m.user_id::text, p.email,
		       coalesce(nullif(btrim(p.display_name), ''), p.email),
		       m.role, coalesce(p.status, 'active'),
		       (select count(*)::int from public.workshop_members wm where wm.user_id = m.user_id)
		from public.workspace_members m
		join public.profiles p on p.id = m.user_id
		order by m.role = 'owner' desc, p.email`)
	if err != nil {
		failDB(w, err)
		return
	}
	defer mrows.Close()
	for mrows.Next() {
		var wsID string
		var mem AdminWorkspaceMember
		if err := mrows.Scan(&wsID, &mem.UserID, &mem.Email, &mem.Name,
			&mem.Role, &mem.Status, &mem.Workshops); err != nil {
			failDB(w, err)
			return
		}
		mem.CanCreate = authz.WorkspaceRoleMayCreateWorkshops(mem.Role)
		if i, found := index[wsID]; found {
			spaces[i].Members = append(spaces[i].Members, mem)
		}
	}
	if err := mrows.Err(); err != nil {
		failDB(w, err)
		return
	}

	response.OK(w, map[string]interface{}{
		"workspaces": spaces,
		// The vocabulary and the rule, from authz, so the panel's dropdown and
		// its "can create workshops" marks are the server's answer rather than
		// a second copy in TypeScript. A client-side list would be a fourth
		// statement of a rule this change exists to reduce to one.
		"roles": roleVocabulary(),
	})
}

type workspaceRoleOption struct {
	Role      string `json:"role"`
	CanCreate bool   `json:"can_create_workshops"`
}

func roleVocabulary() []workspaceRoleOption {
	out := make([]workspaceRoleOption, 0, len(authz.WorkspaceRoles))
	for _, r := range authz.WorkspaceRoles {
		out = append(out, workspaceRoleOption{
			Role: r, CanCreate: authz.WorkspaceRoleMayCreateWorkshops(r),
		})
	}
	return out
}

type setWorkspaceRoleBody struct {
	Role string `json:"role"`
}

// SetWorkspaceRole — PUT /admin/workspaces/{workspaceId}/members/{userId}/role
//
// An UPSERT, so one endpoint covers both cases that exist: changing the role of
// somebody already in the workspace, and adding somebody who is in no workspace
// at all. The second is real — CreateAdminUser writes `profiles` only, so an
// account created from this page has no workspace membership until somebody
// invites it to a workshop, and until then authz refuses it everywhere.
//
// There is deliberately NO removal here. Deleting a workspace membership
// revokes every workshop inside that workspace at once — that is level 1 of App
// Spec §11.5 and precisely what tests/suites/scoping.js proves — so it is a far
// larger action than it looks on a roster, and per-workshop revocation already
// exists in participants.go. `viewer` is the way to withdraw authority without
// withdrawing access.
func SetWorkspaceRole(w http.ResponseWriter, r *http.Request) {
	pool, actor, ok := requirePlatformAdmin(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	workspaceID := chi.URLParam(r, "workspaceId")
	userID := chi.URLParam(r, "userId")

	var body setWorkspaceRoleBody
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		response.Fail(w, response.CodeValidationError, "invalid request body")
		return
	}
	role := strings.TrimSpace(body.Role)
	if !authz.IsWorkspaceRole(role) {
		response.Fail(w, response.CodeValidationError,
			"role must be one of: "+strings.Join(authz.WorkspaceRoles, ", "))
		return
	}

	// Resolve both sides first, so a wrong id is a sentence rather than a
	// foreign-key violation.
	var wsName string
	if err := pool.QueryRow(ctx,
		`select name from public.workspaces where id = $1`, workspaceID).Scan(&wsName); err != nil {
		response.Fail(w, response.CodeNotFound, "workspace not found")
		return
	}
	var email string
	if err := pool.QueryRow(ctx,
		`select email from public.profiles where id = $1`, userID).Scan(&email); err != nil {
		response.Fail(w, response.CodeNotFound, "user not found")
		return
	}

	previous := ""
	err := pool.QueryRow(ctx,
		`select role from public.workspace_members where workspace_id = $1 and user_id = $2`,
		workspaceID, userID).Scan(&previous)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		failDB(w, err)
		return
	}
	if previous == role {
		response.OK(w, map[string]interface{}{
			"workspace_id": workspaceID, "user_id": userID, "role": role,
			"can_create_workshops": authz.WorkspaceRoleMayCreateWorkshops(role),
			"unchanged":            true,
		})
		return
	}

	// THE LAST OWNER CANNOT BE DEMOTED. Same shape as the last-facilitator
	// guard in participants.go: a workspace with no owner has nobody whose
	// authority comes from the workspace itself, and the only route back in is
	// this page.
	//
	// Unlike that guard this one is NOT paired with a self-demotion refusal,
	// and the asymmetry is the point rather than an omission. A facilitator
	// cannot drop their own facilitator role because the facilitator role is
	// what gates the undo — they would lock themselves out. Here the gate is
	// profiles.global_role, which this action does not touch, so a platform
	// administrator who demotes their own workspace role can re-grant it on the
	// next click. A guard there would protect nothing, and a guard that cannot
	// fire reads as protection that was never tested — see the note on
	// SetUserStatus.
	if previous == "owner" && role != "owner" {
		var otherOwners int
		if err := pool.QueryRow(ctx, `
			select count(*)::int from public.workspace_members
			where workspace_id = $1 and role = 'owner' and user_id <> $2`,
			workspaceID, userID).Scan(&otherOwners); err != nil {
			failDB(w, err)
			return
		}
		if otherOwners == 0 {
			response.Fail(w, response.CodeValidationError,
				email+" is the only owner of "+wsName+
					". Make someone else an owner before changing this one.")
			return
		}
	}

	if _, err := pool.Exec(ctx, `
		insert into public.workspace_members (workspace_id, user_id, role)
		values ($1, $2, $3)
		on conflict (workspace_id, user_id) do update set role = excluded.role`,
		workspaceID, userID, role); err != nil {
		failDB(w, err)
		return
	}

	action := "workspace.role_changed"
	if previous == "" {
		action = "workspace.member_added"
	}
	audit.Record(ctx, pool, actor, action, "workspace", workspaceID, previous, role,
		map[string]interface{}{"user_id": userID, "email": email, "workspace": wsName})

	response.OK(w, map[string]interface{}{
		"workspace_id": workspaceID, "user_id": userID, "role": role,
		"previous_role":        previous,
		"can_create_workshops": authz.WorkspaceRoleMayCreateWorkshops(role),
	})
}
