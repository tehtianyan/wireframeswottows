import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, ShieldCheck, UserPlus } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { PanelHeading } from "@/components/workshop-ui";
import { cn } from "@/lib/utils";
import {
  adminApi,
  type AdminUser,
  type AdminWorkspace,
  type AdminWorkspaceMember,
  type WorkspaceRoleOption,
} from "@/lib/api";

// Workspace access — who may CREATE a workshop.
//
// THIS SCREEN EXISTS BECAUSE THERE WAS NO WAY TO GRANT THE ROLE AT ALL.
// `workspace_members.role` was written in exactly one line of Go, hardcoded to
// 'member' by InviteParticipant, so everybody who arrived through the product
// was a member and could never start a workshop. A real facilitator reported it
// as a bug in their account; their WORKSHOP role was correct, and this is a
// different column.
//
// The roster in AdminWorkshops has been printing "NO WORKSPACE ACCESS" beside
// the same problem for months without being able to fix it. That is the
// distinction to hold on to: a workspace role is authority over the workspace,
// a workshop role is authority inside one room.

export function AdminWorkspaces() {
  const queryClient = useQueryClient();
  const [addingTo, setAddingTo] = useState<string | null>(null);

  const query = useQuery({
    queryKey: ["admin-workspaces"],
    queryFn: () => adminApi.workspaces(),
    retry: false,
  });
  // Reused from the Users panel's own query key, so opening this panel costs no
  // extra request. Needed for "add somebody who is in no workspace yet".
  const usersQuery = useQuery({
    queryKey: ["admin-users"],
    queryFn: () => adminApi.users(),
    retry: false,
  });

  const setRole = useMutation({
    mutationFn: (v: { workspaceId: string; userId: string; role: string }) =>
      adminApi.setWorkspaceRole(v.workspaceId, v.userId, v.role),
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: ["admin-workspaces"] });
      // The creation wizard reads `can_create_workshops` off /workspaces, so
      // that cache has to go too or the person whose role just changed still
      // sees the refusal. Same lesson as invalidating BOTH admin-organizations
      // and branding on a logo save.
      queryClient.invalidateQueries({ queryKey: ["workspaces"] });
      setAddingTo(null);
      if (r.unchanged) {
        toast.info("That was already their role.");
        return;
      }
      toast.success(
        r.can_create_workshops
          ? `Now ${r.role} — they can create workshops in this workspace.`
          : `Now ${r.role} — they cannot create workshops.`,
      );
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const data = query.data;
  const spaces = data?.workspaces ?? [];
  const roles = data?.roles ?? [];
  const allUsers = usersQuery.data ?? [];

  // How many people on the whole platform can start a workshop. This was ONE,
  // and that single account was seeded straight into the database rather than
  // invited — so the number is worth printing where an administrator sees it.
  const creators = useMemo(
    () => spaces.reduce((n, s) => n + s.members.filter((m) => m.can_create_workshops).length, 0),
    [spaces],
  );

  return (
    <section className="console-panel" data-build="live">
      <PanelHeading
        build="live"
        title="Workspace access"
        // WITHHELD until the query lands, not computed from an empty list.
        // "0 can create workshops" over an unanswered request is the same
        // defect as the stage tile that said "Not started" about a stage with
        // five notes in it: absent is honest, a guess is not. And here the
        // guess would read as the exact finding this panel was built to fix.
        {...(query.isSuccess
          ? {
              hint: `${spaces.length} ${spaces.length === 1 ? "workspace" : "workspaces"} · ${creators} can create workshops`,
            }
          : {})}
      />

      <p className="border-b border-border bg-elevated/40 px-4 py-2.5 text-[11px] leading-snug text-muted-foreground">
        A <span className="text-foreground">workspace</span> role is separate from the role somebody
        holds inside a workshop. Creating a workshop needs{" "}
        {roles.length > 0 ? (
          <span className="text-foreground">
            {roles
              .filter((r) => r.can_create_workshops)
              .map((r) => r.role)
              .join(", ")}
          </span>
        ) : (
          <span className="text-foreground">owner, admin or facilitator</span>
        )}{" "}
        here. Everybody invited to a workshop becomes a <span className="font-mono">member</span>,
        which carries no authority over the workspace itself.
      </p>

      {query.isLoading && (
        <div className="flex items-center gap-2 p-4 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" /> Loading workspaces…
        </div>
      )}
      {query.isError && (
        <p className="p-4 text-xs text-destructive">
          {query.error instanceof Error ? query.error.message : "Could not load workspaces."}
        </p>
      )}

      <div className="divide-y divide-border">
        {spaces.map((ws) => {
          const outside = allUsers.filter(
            (u) => !ws.members.some((m) => m.user_id === u.id),
          );
          return (
            <div key={ws.id}>
              <div className="flex flex-wrap items-start justify-between gap-2 px-4 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium">{ws.name}</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {ws.organization_name} · {ws.workshop_count}{" "}
                    {ws.workshop_count === 1 ? "workshop" : "workshops"} · {ws.members.length}{" "}
                    {ws.members.length === 1 ? "member" : "members"}
                  </p>
                </div>
                {outside.length > 0 && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 shrink-0 text-[11px] text-muted-foreground"
                    onClick={() => setAddingTo(addingTo === ws.id ? null : ws.id)}
                  >
                    <UserPlus className="size-3" />
                    Add someone
                  </Button>
                )}
              </div>

              {addingTo === ws.id && (
                <AddMember
                  workspace={ws}
                  candidates={outside}
                  roles={roles}
                  busy={setRole.isPending}
                  onAdd={(userId, role) => setRole.mutate({ workspaceId: ws.id, userId, role })}
                  onCancel={() => setAddingTo(null)}
                />
              )}

              <div className="overflow-x-auto border-t border-border bg-elevated/20">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-border text-left">
                      <th className="px-4 py-2 font-medium">Account</th>
                      <th className="px-4 py-2 font-medium">Workspace role</th>
                      <th className="px-4 py-2 font-medium">Can create workshops</th>
                      <th className="px-4 py-2 font-medium">Workshops</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ws.members.map((m) => (
                      <MemberRow
                        key={m.user_id}
                        member={m}
                        roles={roles}
                        busy={setRole.isPending}
                        onRole={(role) =>
                          setRole.mutate({ workspaceId: ws.id, userId: m.user_id, role })
                        }
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function MemberRow({
  member,
  roles,
  busy,
  onRole,
}: {
  member: AdminWorkspaceMember;
  roles: WorkspaceRoleOption[];
  busy: boolean;
  onRole: (role: string) => void;
}) {
  const disabled = member.status === "disabled";
  return (
    <tr className="border-b border-border/60">
      <td className="px-4 py-2">
        <span className="block font-medium">{member.name}</span>
        <span className="block font-mono text-[10px] text-muted-foreground">
          {member.email}
          {/* A role on a switched-off account grants nothing — authz refuses a
              disabled profile at every gate — but a row that showed
              "facilitator" and nothing else is a screen somebody acts on
              wrongly. */}
          {disabled && <span className="ml-1 text-destructive">· disabled</span>}
        </span>
      </td>
      <td className="px-4 py-2">
        <select
          value={member.role}
          onChange={(e) => onRole(e.target.value)}
          disabled={busy}
          aria-label={`Workspace role for ${member.email}`}
          className="rounded-md border border-border bg-background px-2 py-1 font-mono text-[10px]"
        >
          {roles.map((r) => (
            <option key={r.role} value={r.role}>
              {r.role}
            </option>
          ))}
        </select>
      </td>
      <td className="px-4 py-2">
        {member.can_create_workshops ? (
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider",
              disabled
                ? "border-border text-muted-foreground"
                : "border-emerald-500/40 text-emerald-600 dark:text-emerald-400",
            )}
          >
            <ShieldCheck className="size-3" />
            {disabled ? "role only" : "yes"}
          </span>
        ) : (
          <span className="font-mono text-[10px] text-muted-foreground">no</span>
        )}
      </td>
      <td className="px-4 py-2 font-mono text-muted-foreground">{member.workshop_count}</td>
    </tr>
  );
}

/** Somebody with no membership in this workspace — the state an account created
 *  from the Users panel above starts in, since that writes `profiles` only. */
function AddMember({
  workspace,
  candidates,
  roles,
  busy,
  onAdd,
  onCancel,
}: {
  workspace: AdminWorkspace;
  candidates: AdminUser[];
  roles: WorkspaceRoleOption[];
  busy: boolean;
  onAdd: (userId: string, role: string) => void;
  onCancel: () => void;
}) {
  const [userId, setUserId] = useState("");
  const [role, setRole] = useState("member");

  return (
    <div className="space-y-2 border-t border-border bg-elevated/40 p-4">
      <p className="label-caps">Add to {workspace.name}</p>
      <div className="flex flex-wrap gap-2">
        <select
          value={userId}
          onChange={(e) => setUserId(e.target.value)}
          aria-label="Account to add"
          className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-xs"
        >
          <option value="">Choose an account…</option>
          {candidates.map((u) => (
            <option key={u.id} value={u.id}>
              {u.display_name ? `${u.display_name} — ${u.email}` : u.email}
            </option>
          ))}
        </select>
        <select
          value={role}
          onChange={(e) => setRole(e.target.value)}
          aria-label="Workspace role"
          className="rounded-md border border-border bg-background px-2 py-1.5 font-mono text-xs"
        >
          {roles.map((r) => (
            <option key={r.role} value={r.role}>
              {r.role}
              {r.can_create_workshops ? " (can create)" : ""}
            </option>
          ))}
        </select>
      </div>
      <p className="text-[11px] leading-snug text-muted-foreground">
        Workspace membership is level 1 of the access check — without it, a workshop role grants
        nothing. Adding somebody here does not put them in any workshop.
      </p>
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" disabled={!userId || busy} onClick={() => onAdd(userId, role)}>
          {busy ? <Loader2 className="size-3.5 animate-spin" /> : null}
          Add
        </Button>
      </div>
    </div>
  );
}
