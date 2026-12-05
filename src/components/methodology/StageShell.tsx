import { useState, type ReactNode } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CheckCircle2, ChevronDown, LayoutPanelLeft, Lock, RotateCcw, Users } from "lucide-react";
import { cn } from "@/lib/utils";
import { splitStages, stageAsideFromFlow, stageGate } from "@/lib/stages";
import { workshopsApi } from "@/lib/api";
import { BuildBadge } from "@/components/workshop-ui";
import { DrawerLink } from "@/components/DrawerLink";
import { ParticipantsPanel } from "@/components/ParticipantsPanel";
import { SessionTimerControl, SessionTimerDisplay } from "./SessionTimer";
import type { Activity, FactorCategory, MethodologyStage, WorkshopDetail } from "@/lib/api";

// The wrapper every wireframe workspace (§1-10) repeats identically: Activity
// Header -> Guidance Panel -> primary content, with the AI assistant offered
// from the header. Driven entirely by the stage/category config passed in —
// nothing here names a methodology.
//
// THERE IS NO AI COLUMN ANY MORE (2026-11-07). It was a 340px track beside the
// content on every stage type but the capture board, which gave it up on
// 2026-11-05 — so the move was half-made, and the half that remained spent a
// quarter of a 1192px screen on a panel of one or two buttons. `assistant` is
// the same panel behind a header button; see StageAssistant for why the trigger
// has to know whether there is anything behind it.
export function StageShell({
  workshop,
  stage,
  category,
  guidance,
  assistant,
  dense = false,
  children,
}: {
  workshop: WorkshopDetail;
  stage: MethodologyStage;
  category?: FactorCategory;
  guidance?: string;
  /** The stage's AI actions, as a header control. Renders itself or nothing. */
  assistant?: ReactNode;
  /**
   * The content IS the screen — used by the capture board.
   *
   * The header is the same information, taking about a third of the height:
   * the objective moves behind a disclosure and the whole block tightens. On a
   * stage whose whole point is seeing four panels of notes at once, a header
   * that pushes the bottom two below the fold defeats the stage.
   */
  dense?: boolean;
  children: ReactNode;
}) {
  // CLOSED BY DEFAULT ON EVERY STAGE. See the Instructions block below.
  const [guidanceOpen, setGuidanceOpen] = useState(false);
  const accentStyle = category ? ({ "--stage-accent": `var(--${category.color_token})` } as React.CSSProperties) : undefined;

  // THE STRIP IS THE FLOW. The stages a facilitator can reach that the room
  // does not walk through moved to the overview's own panel on 2026-11-14, so
  // leaving them inline here would have moved the clutter rather than removed
  // it — and the Overview button beside Review mode is how they are reached.
  //
  // THE STAGE YOU ARE ON IS ALWAYS IN IT, THOUGH, even when it is one of those
  // tools. `visible_to_roles` is an affordance and a pasted URL still opens, so
  // a facilitator sent straight to Theme Analysis would otherwise be looking at
  // a strip with nothing highlighted in it and no way back into the flow.
  const { flow, tools } = splitStages(workshop.methodology.stages, workshop.my_role);

  // WHERE THE ROOM HAS GOT TO (UAT b.i / b.ix). Shared query key with the
  // overview, so opening a stage after looking at the overview costs no second
  // request and the two screens cannot disagree about which stage is open.
  const activitiesQuery = useQuery({
    queryKey: ["activities", workshop.id],
    queryFn: () => workshopsApi.activities(workshop.id),
  });
  // THE ROLE DECIDES WHETHER WORK AHEAD IS OPEN OR LOCKED (item 9). Nine of the
  // demo workshop's ten stages have content, so a participant's strip listed
  // nearly the whole methodology — every one of them a live link into a stage
  // the room had not reached.
  const gate = stageGate(flow, activitiesQuery.data, workshop.my_role);
  const here = (activitiesQuery.data ?? []).find((a) => a.stage_key === stage.key);
  const isFacilitator = workshop.my_role === "facilitator";
  const frozen = workshop.status === "archived";

  const qc = useQueryClient();
  const navigate = useNavigate();
  const setComplete = useMutation({
    mutationFn: (complete: boolean) =>
      workshopsApi.setStageComplete(workshop.id, stage.key, complete),
    onSuccess: (_d, complete) => {
      // The summary and the dashboard both read stage progress, so they go
      // stale together with the activity list.
      qc.invalidateQueries({ queryKey: ["activities", workshop.id] });
      qc.invalidateQueries({ queryKey: ["summary", workshop.id] });
      qc.invalidateQueries({ queryKey: ["dashboard"] });
      // SAY WHAT ELSE IT DID. One action closes this stage and opens the next,
      // which is the whole point — and a button labelled only "Mark complete"
      // would leave the room to discover the second half by looking.
      const nextUp = complete
        ? flow[flow.findIndex((s) => s.key === stage.key) + 1]
        : undefined;
      toast.success(
        complete
          ? nextUp
            ? `${stage.name} closed. ${nextUp.name} is now open.`
            : `${stage.name} closed. That is the last stage in the flow.`
          : `${stage.name} reopened.`,
      );
      // MARKING COMPLETE TAKES THE ROOM TO THE NEXT STAGE (UAT 2026-12-06,
      // item 7). It already opened that stage and already said so in a toast,
      // and then left everybody looking at the one just closed — so the
      // facilitator's next move was always to go and find it in the strip,
      // mid-session, with the room watching. The action's whole purpose is
      // "we have finished with strengths, on to weaknesses".
      //
      // ONLY ON CLOSING, AND ONLY WHEN THERE IS A NEXT STAGE. Reopening is a
      // correction — a facilitator reopening this stage wants to be ON it, so
      // navigating away would undo the reason they pressed it. And the last
      // stage in the flow has nowhere to go; there is no next screen to invent.
      if (complete && nextUp) {
        void navigate({
          to: "/w/$workshopId/stage/$stageKey",
          params: { workshopId: workshop.id, stageKey: nextUp.key },
        });
      }
    },
    onError: (e: Error) => toast.error(e.message),
  });

  // THE STRIP IS THE FLOW, AND NOW ONLY THE PART OF IT THE ROOM HAS REACHED.
  // The stage you are ON is always in it, whether or not the gate lists it: a
  // pasted URL still opens a stage (the gate is an affordance), and a strip
  // with nothing highlighted in it is the worst of both.
  const listedFlow = flow.filter((s) => s.key === stage.key || gate.listed(s.key));
  const navStages = tools.some((s) => s.key === stage.key)
    ? [...listedFlow, stage]
    : listedFlow;

  return (
    <div className="grid-backdrop min-h-[calc(100vh-3.5rem)]">
      <div className={cn("mx-auto max-w-[1500px] p-3 md:p-5", dense ? "space-y-3" : "space-y-4")}>
        <section
          className={cn("console-panel", dense ? "p-3 md:p-4" : "p-4 md:p-5")}
          data-build="live"
          style={accentStyle}
        >
          <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
            <div className="min-w-0 md:flex-1">
              <div className="flex items-center gap-2">
                {category && (
                  <span
                    className="inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider"
                    style={{ borderColor: "var(--stage-accent)", color: "var(--stage-accent)" }}
                  >
                    {category.name}
                  </span>
                )}
                <span className="label-caps">Stage {stage.sequence_number}</span>
                <BuildBadge state="live" />
              </div>
              {/* THE WORKSHOP'S NAME IS THE WAY BACK TO THE OVERVIEW.
                  Since `/w/{id}` redirects into stage 1, this is the only route
                  to the status, the objective, the roster, the trail, the
                  metrics and the archive control. It has to be a real link or
                  that page becomes unreachable — the same shape as a control
                  rendered and wired to nothing. */}
              {dense ? (
                // The workshop's name on the same line as the stage's, because
                // the two together are the one thing the header has to say.
                <h1 className="mt-1 text-lg font-semibold">
                  {stage.name}
                  <Link
                    to="/w/$workshopId/overview"
                    params={{ workshopId: workshop.id }}
                    title="Workshop overview"
                    className="ml-2 align-middle text-xs font-normal text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                  >
                    {workshop.name}
                  </Link>
                </h1>
              ) : (
                <>
                  <h1 className="mt-1.5 text-xl font-semibold md:text-2xl">{stage.name}</h1>
                  <Link
                    to="/w/$workshopId/overview"
                    params={{ workshopId: workshop.id }}
                    title="Workshop overview"
                    className="mt-1 inline-block text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                  >
                    {workshop.name}
                  </Link>
                </>
              )}
              {workshop.objective &&
                (dense ? (
                  <details className="mt-1">
                    <summary className="cursor-pointer list-none text-[11px] text-muted-foreground hover:text-foreground">
                      Objective
                    </summary>
                    <p className="mt-1 max-w-2xl text-xs leading-relaxed text-muted-foreground">
                      {workshop.objective}
                    </p>
                  </details>
                ) : (
                  <p className="mt-2 max-w-2xl text-sm text-muted-foreground">{workshop.objective}</p>
                ))}
            </div>

            {/* THE COUNTDOWN, IN THE MIDDLE OF THE HEADER (UAT 2026-12-06,
                item 2). "The Timer should appear in the top middle bar in big
                noticeable numbers for the Participants."

                IT RENDERS NOTHING WHEN NO COUNTDOWN IS RUNNING, so this slot
                costs the header no height the rest of the time — a reserved gap
                in the middle of every stage header would be chrome for a
                feature in use for a few minutes an exercise. The flanking
                groups are `flex-1` / `shrink-0`, so the clock sits between the
                stage's name and its controls without either having to make room
                for it in advance.

                ABOVE EVERYTHING ON A PHONE (`order-first`), where the row
                stacks: the clock is what the room is watching, and below the
                names and the control buttons it would be off the bottom of a
                tablet held in portrait. */}
            <div className="order-first flex justify-center md:order-none md:self-center">
              <SessionTimerDisplay canControl={isFacilitator} />
            </div>

            {/* The stage's own controls. Review Mode is available on every
                workspace per the wireframe spec, and the assistant is now
                offered the same way, so both belong to the shell rather than to
                any one stage. */}
            <div className="flex shrink-0 items-center gap-2 self-start md:flex-1 md:justify-end">
              {/* THE WAY OUT TO THE OVERVIEW, AS A CONTROL (UAT 2026-11-14).
                  The workshop's name above is a link and has been since the
                  redirect into stage 1 landed, but it reads as a breadcrumb —
                  it looks like where you are, not somewhere to go. UAT asked
                  for a button, and it is now load-bearing rather than a
                  convenience: the facilitator tools left this strip for that
                  page, so this is the route to them.

                  NOT FACILITATOR-ONLY. The overview is also the only route to
                  the roster, the objective and the archived-workshop notice,
                  which a participant needs too — gating the button would make
                  that page reachable for them only through a link that does
                  not look like one. */}
              <Link
                to="/w/$workshopId/overview"
                params={{ workshopId: workshop.id }}
                title="Workshop overview — stages, participants, metrics and the facilitator tools"
                className="inline-flex shrink-0 items-center gap-1.5 rounded border border-border px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
              >
                <LayoutPanelLeft className="size-3.5" />
                Overview
              </Link>

              {/* THE ROSTER IS ONE CLICK FROM THE STAGE (UAT 2026-12-02).
                  It lived only on the overview, so a facilitator running a
                  session had to leave the board, open Overview and then open
                  the drawer to answer "who is actually in the room?" — three
                  steps, mid-exercise, on the screen the room is watching.

                  It is the SAME `ParticipantsPanel` in the SAME `DrawerLink`
                  the overview uses, not a second roster: the presence dot, the
                  role controls and the invite form are all one implementation,
                  and a copy here would be a second place for them to drift.
                  Nothing load-bearing moves inside the drawer — presence is
                  announced from the workshop layout route, which is why that
                  is safe. */}
              <DrawerLink
                icon={<Users className="size-3.5" />}
                label="Participants"
                count={undefined}
                title="Participants"
                description="Who is in this workshop, and what they may do in it. Roles are enforced by the server, not by this screen."
              >
                <ParticipantsPanel
                  workshopId={workshop.id}
                  canManage={workshop.my_role === "facilitator"}
                  readOnly={workshop.status === "archived"}
                />
              </DrawerLink>

              {/* THE COUNTDOWN'S CONTROL (UAT a.iii, item 2). On the stage
                  header, because the stage is what is being timed and the
                  header is the one strip that is on screen whatever the room is
                  doing. The facilitator gets the setter HERE, beside the other
                  controls; the clock itself is centred above, because it is for
                  everybody and has to be legible across a room. It renders
                  nothing for anybody else. */}
              <SessionTimerControl canControl={isFacilitator} />
              {assistant}

              {/* MARK COMPLETE — the one control behind stage gating.
                  FACILITATOR ONLY, AND THAT ONE IS A BOUNDARY, unlike the
                  greying it causes. Closing a stage is a statement about the
                  whole room's work: it feeds the health score, the executive
                  dashboard and §8.30's gate on completing the workshop. The
                  server enforces it too — this is the affordance matching the
                  rule, not the rule itself.

                  WITHHELD WHILE THE ANSWER IS IN FLIGHT rather than guessed.
                  Without the `isSuccess` test the button would render as
                  "Mark complete" on a stage already closed and flip a beat
                  later, which is the shape of a tile saying "Not started"
                  about a stage with five notes in it. Absent is honest.

                  It is NOT offered on a tool stage: those are screens a
                  facilitator reaches for between steps, not steps the room
                  walks, so "the room has finished with this" has no meaning
                  for one — the same reason `stage_flow.go` leaves them out of
                  the health score's denominator. */}
              {isFacilitator && !frozen && activitiesQuery.isSuccess
                && !stageAsideFromFlow(stage) && (
                <button
                  type="button"
                  onClick={() => setComplete.mutate(!here?.marked_complete)}
                  disabled={setComplete.isPending}
                  title={
                    here?.marked_complete
                      ? "Reopen this stage so the room can come back to it"
                      : "Close this stage and open the next one for the room"
                  }
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1.5 rounded border px-2.5 py-1.5 text-xs transition-colors",
                    here?.marked_complete
                      ? "border-success/40 text-success hover:border-success"
                      : "border-border text-muted-foreground hover:text-foreground",
                  )}
                >
                  {here?.marked_complete
                    ? <><RotateCcw className="size-3.5" /> Reopen stage</>
                    : <><CheckCircle2 className="size-3.5" /> Mark complete</>}
                </button>
              )}

              {/* The "Review mode" toggle stood here. It went with approval
                  (UAT a.iv, 2026-12-03) along with the Review Board it opened
                  and the `?mode=review` param behind it. Nothing replaces it:
                  there is no decision left to take on a note's wording, and
                  publishing a report is the one gate that remains. */}
            </div>
          </div>

          {/* Stage navigation, built from methodology config — the order and
              the names are whatever the methodology declares, filtered to the
              stages this role sees (src/lib/stages.ts owns that rule).

              THE FLOW, IN THE METHODOLOGY'S REAL SEQUENCE. The numbers on
              screen are the numbers the room says out loud, which is why
              20261106100000 renumbered the stages rather than computing an
              index: a facilitator reading "stage 7" while the room reads
              "stage 5" off the same screen is worse than either. */}
          <nav
            className={cn("flex flex-wrap gap-1.5", dense ? "mt-2.5" : "mt-4")}
            aria-label="Methodology stages"
          >
            {navStages.map((s) => {
              const aside = stageAsideFromFlow(s);
              const done = Boolean(
                (activitiesQuery.data ?? []).find((a) => a.stage_key === s.key)?.marked_complete,
              );
              // A STAGE THE ROOM HAS NOT REACHED IS SHUT, NOT DIM (UAT
              // 2026-12-06, item 9). The stage you are ON is never locked — a
              // facilitator can send somebody to one with a URL, and a strip
              // with nothing highlighted and no way back is the worst of both
              // (the same exemption `navStages` already makes).
              const shut = gate.locked(s.key) && s.key !== stage.key;
              if (shut) {
                return (
                  // A SPAN, NOT A DISABLED LINK. There is no `disabled` on an
                  // anchor, and the `pointer-events-none` trick leaves it in
                  // the tab order announcing itself as a link to a page it
                  // will not open — which is the invisible-live-target bug
                  // from the other direction.
                  <span
                    key={s.key}
                    data-stage-locked="true"
                    title={`${s.name} — locked until the facilitator closes the stage before it`}
                    aria-disabled="true"
                    className="inline-flex cursor-not-allowed items-center gap-1 rounded border border-dashed border-border/60 px-2 py-1 font-mono text-[10px] uppercase tracking-wider text-muted-foreground/70"
                  >
                    <Lock className="size-3 shrink-0" aria-hidden="true" />
                    {s.sequence_number}. Locked
                    {/* The NAME is withheld from the tile and kept in the
                        tooltip. "Locked" is what the requirement asked to
                        read, and the number keeps the room's map intact —
                        a participant can see there are five stages and which
                        one they are on without being shown what is in the
                        ones ahead. */}
                    <span className="sr-only">{s.name}, locked</span>
                  </span>
                );
              }
              return (
                <Link
                  key={s.key}
                  to="/w/$workshopId/stage/$stageKey"
                  params={{ workshopId: workshop.id, stageKey: s.key }}
                  search={{}}
                  title={
                    aside
                      ? `${s.name} — not part of the participant flow`
                      : done
                        ? `${s.name} — the room has finished with this, and it is still open to read`
                        : s.name
                  }
                  className={cn(
                    "inline-flex items-center gap-1 rounded border px-2 py-1 font-mono text-[10px] uppercase tracking-wider transition-colors",
                    s.key === stage.key
                      ? "border-foreground/30 bg-foreground/10 text-foreground"
                      : "border-border text-muted-foreground hover:text-foreground",
                    // Dashed, because the stage is reachable but off the path.
                    aside && s.key !== stage.key && "border-dashed",
                  )}
                >
                  {aside && <span aria-hidden="true">· </span>}
                  {/* A CLOSED STAGE IS STILL A LINK. The tick says the room has
                      moved on, not that the screen is sealed — a facilitator
                      who closed Strengths early has to be able to go back, and
                      everybody else has to be able to read what was captured. */}
                  {done && <CheckCircle2 className="size-3 shrink-0 text-success" aria-hidden="true" />}
                  {s.sequence_number}. {s.name}
                  {done && <span className="sr-only"> (complete)</span>}
                </Link>
              );
            })}
          </nav>

          {/* INSTRUCTIONS, NOT "METHODOLOGY GUIDANCE" (UAT 2026-12-02).
              Two things changed and only one is the wording. A participant
              asked what to do on this stage; "Methodology guidance" names the
              SOURCE of the text rather than what it is for, and the panel was
              open by default, so on every stage but the dense board it spent a
              block of the screen restating something read once.

              It is now closed by default EVERYWHERE and labelled Instructions.
              `dense` therefore no longer decides whether it opens — it only
              decides the spacing — which is the half of the old rule that was
              really about the capture board having no room, not about the text
              being less useful there. */}
          {guidance && (
            <div className={cn("rounded-md border border-border bg-elevated", dense ? "mt-2.5" : "mt-4")}>
              <button
                type="button"
                onClick={() => setGuidanceOpen((o) => !o)}
                aria-expanded={guidanceOpen}
                className="flex w-full items-center justify-between px-3.5 py-2.5 text-left"
              >
                <span className="label-caps">Instructions</span>
                <ChevronDown className={cn("size-4 text-muted-foreground transition-transform", guidanceOpen && "rotate-180")} />
              </button>
              {guidanceOpen && (
                <p className="px-3.5 pb-3.5 text-xs leading-relaxed text-muted-foreground">{guidance}</p>
              )}
            </div>
          )}
        </section>

        {/* `min-w-0` IS LOAD-BEARING, and it was being supplied by accident.
            A grid item's default `min-width` is `auto`, so this column refuses
            to shrink below the min-content width of whatever is in it. The
            capture board's column view is a strip of panels with a minimum
            width each, whose min-content is their total — so the column grew to
            ~1252px inside a 1192px track and pushed the whole document
            sideways, which is the one layout failure that makes the board
            unusable rather than merely ugly.
            It never showed before because `aiPanel` was always passed on this
            stage, and the two-column class brought a `minmax(0,1fr)` track
            whose 0 minimum did this job. Taking the panel out of the board
            stage took the 0 with it. Stated here instead, so it holds at every
            width and for every stage type rather than only where that class
            happens to apply — including now that the AI column is gone from all
            of them and no `minmax(0,1fr)` is left anywhere to supply it.
            Found by visual-board.js measuring the real document; no source-level
            check would have seen it, and neither did tsc or the build. */}
        <div className="grid gap-4">
          <div className="min-w-0 space-y-4">{children}</div>
        </div>
      </div>
    </div>
  );
}

// Small shared progress readout used in the header of most stages.
export function StageProgress({ activities, currentStageKey }: { activities: Activity[]; currentStageKey: string }) {
  const completed = activities.filter((a) => a.status === "completed").length;
  return (
    <p className="font-mono text-xs text-muted-foreground">
      {completed} of {activities.length} stages complete
      {activities.find((a) => a.stage_key === currentStageKey) &&
        ` · this stage: ${activities.find((a) => a.stage_key === currentStageKey)!.status.replace("_", " ")}`}
    </p>
  );
}
