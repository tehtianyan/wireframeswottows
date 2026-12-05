import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckSquare,
  Columns3,
  Grid2x2,
  Layers,
  Loader2,
  Lock,
  Minus,
  Plus,
  Radio,
  Sparkles,
  ThumbsUp,
  Users,
  WifiOff,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { MAX_FACTOR_TITLE, MAX_OBJECT_TITLE } from "@/lib/limits";
import { useBoardDrag, type DropTarget } from "@/lib/useBoardDrag";
import { splitStages, stageGate } from "@/lib/stages";
import { StickyNote, type NoteScore, type NoteVote } from "./StickyNote";
import { CleanupPanel } from "./CleanupPanel";
import { useFactorChannel, type ChannelStatus } from "@/lib/useFactorChannel";
import { useWorkshopPresenceContext } from "@/lib/workshop-presence";
import { boardColumns } from "@/lib/grid";
import { authorColours, authorTint } from "@/lib/authors";
import { useStageAssistantAvailable } from "./StageAssistant";
import type { PresentMember } from "@/lib/useWorkshopPresence";
import {
  objectKindsApi,
  objectsApi,
  workshopsApi,
  type Factor,
  type FactorCategory,
  type Methodology,
  type MethodologyStage,
  type WeightDefinition,
  type WeightsResponse,
  type WorkObject,
  type WorkshopRole,
} from "@/lib/api";

// The capture board — every factor category on screen at once, as a wall of
// sticky notes that fills in live.
//
// THE GRID COMES FROM THE CATEGORY COUNT, NOT FROM SWOT. Four categories
// produce the familiar 2x2; PESTLE's six produce 3x2 and the Business Model
// Canvas's nine produce 3x3, from this same component. Nothing here knows what
// a strength is — exactly as `category_matrix` works in the report engine.
//
// A methodology opts in with `"layout": "board"` on its capture stages.
//
// Four things the board must keep doing, each of which UAT found missing:
//
//  - EVERY PANEL IS ON SCREEN AT ONCE. The panels scroll INTERNALLY, so a wall
//    with thirty notes in Strengths does not push Opportunities and Threats
//    below the fold. A SWOT board whose bottom half needs scrolling to reach
//    is not a SWOT board; the whole point is seeing the four together.
//  - OLDEST NOTE AT THE TOP. The wall reads in the order the room produced it.
//  - THE GROUP'S FIGURE IS ON THE NOTE, with the number of people behind it.
//  - A THEME IS MADE BY STACKING, the way it is made on a physical wall.

// `boardColumns` moved to src/lib/grid.ts on 2026-11-07: the relationship
// matrix needs the same "4 gives a 2x2" answer from its relationship-type
// count, and two copies of that rule is two chances to disagree about it.

/**
 * Display order within a category: hand-set position first, then creation
 * order, OLDEST FIRST.
 *
 * The API returns `votes desc, created_at desc`, which the prioritize stage
 * needs and a capture wall must not have — newest-first means every note the
 * room adds appears at the top and pushes the session's history down, so the
 * wall reads backwards against the conversation that produced it.
 *
 * A null position means never placed by hand, and sorts after everything
 * placed: a note added during a session lands at the bottom of its panel,
 * which is where a new sticky goes.
 */
export function compareForBoard(a: Factor, b: Factor): number {
  const pa = a.board_position ?? null;
  const pb = b.board_position ?? null;
  if (pa !== null && pb !== null && pa !== pb) return pa - pb;
  if (pa !== null && pb === null) return -1;
  if (pa === null && pb !== null) return 1;
  const byAge = a.created_at.localeCompare(b.created_at);
  // The id breaks a tie so the order cannot shuffle between renders — two
  // notes created in the same millisecond is routine when a board is seeded.
  return byAge !== 0 ? byAge : a.id.localeCompare(b.id);
}

type ViewMode = "grid" | "columns";

/**
 * One change to a theme's membership.
 *
 * A LIST OF THESE IS APPLIED AS ONE OPERATION — see `editThemes`. Regrouping
 * is always at least two changes (join the new theme, leave the old), and
 * describing them as data rather than as two calls is what lets the cache be
 * written once instead of rendering the gap between them.
 *
 * `delete` exists because emptying a theme now removes it rather than being
 * refused; see `detachPlan`.
 */
type ThemeEdit =
  | { kind: "set"; themeId: string; ids: string[] }
  | { kind: "delete"; themeId: string };
const VIEW_KEY = "swot.captureBoard.view";
const CLUSTER_KEY = "swot.captureBoard.cluster";

/**
 * Clustered order: the author's colour slot first, then the board's own order
 * inside each author's run (UAT b.iii).
 *
 * BY COLOUR SLOT, NOT BY NAME OR BY ID. The slot is what the wall shows, so
 * grouping by it makes the runs match the colours a reader is following — and
 * because the slots come from the sorted author list, the grouping is stable
 * between renders without a second sort key to keep in step.
 *
 * It does NOT write anything. `board_position` is the facilitator's decision
 * taken in front of the room; clustering is a way of looking at the wall, and
 * turning it off puts every note back exactly where they left it.
 */
export function clusteredForBoard(
  slotOf: (f: Factor) => number,
): (a: Factor, b: Factor) => number {
  return (a, b) => {
    const d = slotOf(a) - slotOf(b);
    return d !== 0 ? d : compareForBoard(a, b);
  };
}

/**
 * How wide a sticky note is, stated ONCE.
 *
 * The notes are square (`StickyNote` sets the ratio and nothing else sets a
 * width), so this track size is also their height — which makes it the single
 * number that decides whether the wall reads as a wall of post-its or as a
 * stack of panels. `auto-fill` keeps a note the same size whatever the view:
 * four or five across a grid-view panel, two or three across a narrower
 * column-view one, rather than one enormous tile per row.
 *
 * Used by the panel AND by the notes inside a theme. They were different
 * values once, and a note that changed size when it joined a group read as a
 * different kind of object.
 *
 * A FIXED TRACK, NOT `1fr`. With `minmax(7.5rem, 1fr)` the tiles stretch to
 * fill whatever container they are in, so a note inside a theme came out at
 * 179px against 123px for the note beside it — same shape, visibly different
 * size, because a theme's box is narrower than the panel and fits one fewer
 * column. A real post-it does not change size with the space around it.
 * Leftover width is left as a ragged right edge, which is what a wall looks
 * like. The `min(...)` lower bound only engages when the container is
 * narrower than one tile, so a very narrow panel shrinks the note instead of
 * overflowing sideways.
 */
const NOTE_TRACK = "repeat(auto-fill, minmax(min(7.5rem, 100%), 7.5rem))";

/** A stable empty set, so "no notes are being carried" is not a new object
 *  on every render — which would re-render every theme stack on every tick. */
const EMPTY_IDS: ReadonlySet<string> = new Set<string>();

export function CaptureBoard({
  workshopId,
  methodology,
  stage,
  myRole,
  me,
  aiSlot,
}: {
  workshopId: string;
  methodology: Methodology;
  stage: MethodologyStage;
  myRole: WorkshopRole;
  me: { user_id: string; name: string } | null;
  /**
   * The assistant for THIS stage, rendered inside the focused panel's
   * composer instead of in a column of its own.
   *
   * Passed in as a node, so the board goes on knowing nothing about AI — the
   * route is still the only place that decides which actions a stage offers,
   * exactly as when this was StageShell's `aiPanel`. It goes on the FOCUSED
   * panel only: the functions are stage-scoped, and a capture stage is one
   * category, so an assistant offered on all four would be answering about the
   * wrong one on three of them.
   */
  aiSlot?: ReactNode;
}) {
  const queryClient = useQueryClient();
  const [view, setView] = useState<ViewMode>("grid");
  const [pendingTheme, setPendingTheme] = useState<{
    ids: string[];
    categoryKey: string;
    /**
     * The themes the notes are LEAVING to form this one, when the drag started
     * inside one or more stacks. Carried through the naming prompt because the
     * detach must not happen until the new theme really exists — cancelling
     * the prompt has to leave the wall exactly as it was. A LIST, since a
     * selection can be drawn from several themes at once.
     */
    detach?: ThemeEdit[];
  } | null>(null);

  /**
   * The notes picked out for a bulk action.
   *
   * IT SURVIVES A VIEW CHANGE AND A REFETCH but not a category change: a
   * selection is about what is in front of you, and ids are filtered against
   * the live factor list wherever it is read, so a note somebody else deleted
   * cannot linger in it as a ghost that a later drag would try to move.
   */
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /**
   * Selection mode, for touch. A modifier-click is the mouse gesture and a
   * tablet has no modifier key — and a tablet passed round a table is the
   * device this board was rewritten for. In this mode a tap selects instead
   * of opening the editor.
   */
  const [selecting, setSelecting] = useState(false);

  // Remembered per browser only — a layout preference is one viewer's reading
  // comfort, not shared workshop state, and must survive a storage failure
  // rather than take the board down with it.
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(VIEW_KEY);
      if (saved === "grid" || saved === "columns") setView(saved);
    } catch {
      /* private mode, blocked storage: the default is fine */
    }
  }, []);
  const chooseView = (v: ViewMode) => {
    setView(v);
    try {
      window.localStorage.setItem(VIEW_KEY, v);
    } catch {
      /* ignore */
    }
  };

  /**
   * CLUSTERING BY CONTRIBUTOR IS A VIEW TOGGLE, OFF BY DEFAULT (UAT b.iii).
   *
   * The facilitator's hand-set arrangement is theirs — `board_position` is a
   * decision taken in front of the room — so a grouping rule must not
   * overwrite it or become the resting state. Grouping ON is for the one
   * question clustering answers ("who has contributed, and how much?"), and
   * leaving it on would quietly undo the tidying somebody did by hand.
   *
   * Remembered per browser like the layout, and for the same reason: it is one
   * viewer's reading comfort, not shared workshop state.
   */
  const [clustered, setClustered] = useState(false);
  useEffect(() => {
    try {
      if (window.localStorage.getItem(CLUSTER_KEY) === "1") setClustered(true);
    } catch {
      /* private mode, blocked storage: off is the default anyway */
    }
  }, []);
  const chooseClustered = (on: boolean) => {
    setClustered(on);
    try {
      window.localStorage.setItem(CLUSTER_KEY, on ? "1" : "0");
    } catch {
      /* ignore */
    }
  };

  const focusedKey = (stage.config["factor_category_key"] as string | undefined) ?? "";

  // Does the assistant have anything to offer on THIS stage? The same question
  // `StageAssistant` asks, through the same query key, so it costs no extra
  // request and the two surfaces cannot disagree about whether to show a
  // trigger. See where `assist` is passed for why the element's existence is
  // not the answer.
  const assistantAvailable = useStageAssistantAvailable(workshopId, stage.key);

  // A facilitator works across the whole wall; everyone else adds to the stage
  // they are on. NOTE this is an AFFORDANCE, not a boundary: the create
  // endpoint has never been scoped to a stage, so a participant posting to
  // another category through the API is allowed today and stays allowed.
  const facilitator = myRole === "facilitator";
  const contributor = facilitator || myRole === "participant" || myRole === "analyst";

  /**
   * Did the signed-in person write this note?
   *
   * MIRRORS `isAuthor` in `loadFactorForWrite`. Absent evidence is NOT a
   * match: until `me` resolves, or for a note with no recorded author, this
   * answers false, so the board withholds an affordance rather than offering
   * one the server will refuse. Same rule as the presence dot — an absent
   * affordance is honest, a guessed one is not.
   */
  const isMine = (f: Factor) => Boolean(me?.user_id && f.created_by === me.user_id);
  // WHO MAY TOUCH A NOTE SOMEBODY ELSE WROTE — App Spec §3.17, "Edit
  // Others": a facilitator or an analyst may, a participant may not. The same
  // two roles `loadFactorForWrite` checks, named here once so the board does
  // not offer a drag the server will refuse. That mismatch is UAT c.ii: Go
  // returned 403, the optimistic move rolled back, and the note snapped home
  // in silence.
  const reviewer = facilitator || myRole === "analyst";

  /**
   * ONE GRID AT A TIME (UAT b.i / b.ix, 2026-12-03).
   *
   * UAT asked for the grids to open as the session reaches them rather than
   * all four at once. `src/lib/stages.ts` owns the rule — the open stage is
   * the first in the flow nobody has marked complete — and this maps it onto
   * the panels, because a capture stage IS a category: the stage declares
   * which one it collects in `config.factor_category_key`.
   *
   * NOTHING HERE NAMES A CATEGORY OR A METHODOLOGY. A category with no capture
   * stage of its own, and any methodology whose capture stages are not gated
   * this way, come back `true` and the board behaves exactly as before — which
   * is what keeps PESTLE and the other six unchanged.
   *
   * GREYED FOR A FACILITATOR, LOCKED FOR EVERYBODY ELSE (UAT 2026-12-06,
   * item 9). The grey was right for the person who sets up ahead of the room
   * and decides when a grid opens, and wrong for a participant, who could read
   * three grids they cannot act on while the stage is about the fourth. A
   * padlock says the same "not yet" without the contents. Neither is HIDDEN —
   * the heading stays, because seeing the shape of the board is most of the
   * point of a SWOT board. The rule is `seesUnreachedWork` in src/lib/stages.ts.
   */
  const activitiesQuery = useQuery({
    queryKey: ["activities", workshopId],
    queryFn: () => workshopsApi.activities(workshopId),
  });
  const { flow } = splitStages(methodology.stages, myRole);
  const gate = stageGate(flow, activitiesQuery.data, myRole);
  const stageForCategory = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of methodology.stages) {
      if (s.stage_type !== "capture") continue;
      const key = s.config["factor_category_key"];
      if (typeof key === "string" && key) m.set(key, s.key);
    }
    return m;
  }, [methodology.stages]);
  const categoryOpen = (key: string) => {
    const stageKey = stageForCategory.get(key);
    if (!stageKey) return true;
    return gate.reached(stageKey);
  };
  /**
   * Is this grid LOCKED for this person, rather than merely not open?
   *
   * Asked of the gate, not re-derived from `categoryOpen` and the role: the
   * strip in StageShell asks the same gate the same question, and the one thing
   * these two surfaces must not do is disagree about which stages a participant
   * can see.
   */
  const categoryLocked = (key: string) => {
    const stageKey = stageForCategory.get(key);
    if (!stageKey) return false;
    return gate.locked(stageKey);
  };

  const canAddTo = (key: string) =>
    contributor && (facilitator || key === focusedKey) && categoryOpen(key);

  // The factors channel keeps the board live; presence comes from the workshop
  // layout route, which is the one place anybody is announced. The board used
  // to read presence off the factors channel — a second channel the roster
  // never listened to, so the two surfaces disagreed by construction.
  const { status } = useFactorChannel(workshopId);
  const { present, heldByOthers, setHolding } = useWorkshopPresenceContext();

  const factorsQuery = useQuery({
    queryKey: ["factors", workshopId, "all"],
    queryFn: () => workshopsApi.factors(workshopId),
    // A safety net only: the channel is what makes this live. If the socket
    // drops, the board keeps catching up rather than silently going stale.
    refetchInterval: status === "live" ? false : 8000,
  });

  // The group's figures. Read through the generic weights endpoint rather than
  // a `votes` field, so the pill on a note shows whatever weight the
  // methodology attaches to a factor — votes here, likelihood on a risk board.
  const weightsQuery = useQuery({
    queryKey: ["weights", workshopId],
    queryFn: () => workshopsApi.weights(workshopId),
  });

  // The object kind a synthesize stage produces, from the registry. This is
  // what makes stacking into themes configuration rather than SWOT knowledge:
  // a methodology with no synthesize stage simply has no theme route, and the
  // board offers no stacking.
  const kindsQuery = useQuery({
    queryKey: ["object-kinds"],
    queryFn: () => objectKindsApi.list(),
    staleTime: Infinity,
  });
  const themeKind = useMemo(
    () => kindsQuery.data?.find((k) => k.stage_type === "synthesize"),
    [kindsQuery.data],
  );
  const methodologySynthesizes = useMemo(
    () => methodology.stages.some((s) => s.stage_type === "synthesize"),
    [methodology.stages],
  );
  const themeRoute = methodologySynthesizes ? themeKind?.route : undefined;

  /**
   * MAY THIS PERSON MAKE A THEME? (UAT b.v, 2026-12-03.)
   *
   * Asked of the CATALOGUE, never re-derived here. Participants stopped being
   * theme contributors in this release, and the last time these two statements
   * were made separately the board offered the stacking gesture for a month
   * while Go answered 403 — the note sprang back with no explanation, which is
   * indistinguishable from a broken feature.
   *
   * `undefined` while the catalogue is in flight, so the gesture is WITHHELD
   * rather than offered and then refused. Absent is honest, a guess is not.
   */
  const canMakeThemes = Boolean(themeKind?.contributor_roles?.includes(myRole));

  const themesQuery = useQuery({
    queryKey: ["objects", workshopId, themeRoute],
    queryFn: () => objectsApi.list(workshopId, themeRoute!),
    enabled: Boolean(themeRoute),
  });

  // ---- A theme's priority is its notes' votes ----
  //
  // THE 1-5 THEME RATING IS GONE (UAT 2026-12-06, item 8). "The Theme Priority
  // of 1-5 range should be removed altogether (not just from the Facilitator's
  // view). Instead, the platform prioritizes based on the total votes of the
  // post-it notes within the Theme."
  //
  // THERE WERE TWO PRIORITY SIGNALS OVER ONE DECISION, which is the shape this
  // codebase keeps removing. The room allocated votes to notes AND rated the
  // themes those notes sit in, on the same screen, and nothing said which won
  // when they disagreed — so a theme of three heavily-voted notes could rank
  // below a theme nobody had voted on but somebody had rated 5. The TOWS axes
  // had already resolved it in favour of the votes (a theme's score is the sum
  // of its notes'), so this makes the board agree with the screen the room
  // takes its pairings to, rather than inventing a reconciliation rule.
  //
  // FOUND BY SHAPE, NEVER BY THE KEY "vote" — the bug `pkg/weights` forbids.
  // It is also deliberately NOT filtered by `allowed_roles`: this is the
  // figure a theme DISPLAYS, and an observer who may not vote must still be
  // able to read what the room decided.
  const summableFactorWeight: WeightDefinition | null = useMemo(() => {
    const defs = weightsQuery.data?.definitions ?? [];
    return defs.find((d) => d.applies_to === "factor" && d.constraint_type === "budget") ?? null;
  }, [weightsQuery.data]);

  /** Every note's group total for that weight, for summing over a theme. */
  const factorVoteTotals = useMemo(() => {
    const m = new Map<string, number>();
    const key = summableFactorWeight?.key;
    if (!key) return m;
    for (const t of weightsQuery.data?.totals ?? []) {
      if (t.weight_key === key) m.set(t.object_id, t.value);
    }
    return m;
  }, [weightsQuery.data, summableFactorWeight]);

  /**
   * A THEME'S NUMBER: the sum of its notes' votes, with the note count beside
   * it (UAT 2026-12-06, item 5). The header used to show the note count alone,
   * so a theme of five notes nobody had voted on outranked a theme of two the
   * room had put eight votes on — the opposite of a priority order.
   *
   * TWO NUMBERS, AND THEY DIFFER BY KIND, exactly as the TOWS axes do: a note
   * reports how many PEOPLE are behind its total, and a theme reports how many
   * NOTES its total is made of, because per-object voter counts cannot be
   * summed without counting one person several times.
   *
   * ONLY FOR A SUMMABLE WEIGHT. Null for a methodology whose factor weight is a
   * `single` rating — adding up five 1-to-5 maturity scores produces 19, which
   * is not a maturity score and not anything else either. Those boards keep the
   * note count, which is at least true.
   */
  // THE WEIGHT'S OWN NAME TRAVELS WITH THE FIGURE. The tooltip first said "8
  // votes across 3 notes" in plain English, and `board-ui.js` went red on the
  // literal — correctly: "votes" is SWOT-TOWS's word for this weight, and on a
  // Capability or Risk board the same control would be naming another
  // methodology's vocabulary. The name is config, so it comes from config.
  const themeVoteTotal = useCallback(
    (members: Factor[]): { value: number; name: string } | null => {
      if (!summableFactorWeight) return null;
      return {
        value: members.reduce((n, f) => n + (factorVoteTotals.get(f.id) ?? 0), 0),
        name: summableFactorWeight.name,
      };
    },
    [summableFactorWeight, factorVoteTotals],
  );

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["factors", workshopId] });
  const invalidateThemes = () =>
    queryClient.invalidateQueries({ queryKey: ["objects", workshopId] });

  const createFactor = useMutation({
    mutationFn: (v: { categoryKey: string; title: string }) =>
      workshopsApi.createFactor(workshopId, { category_key: v.categoryKey, title: v.title }),
    onSuccess: () => invalidate(),
    onError: (e: Error) => toast.error(e.message),
  });

  // MOVING IS OPTIMISTIC, and that is the other half of the reported lag.
  // The note used to stay where it was until a PATCH round-tripped and a
  // refetch came back — on a live board that is a visible beat between letting
  // go and the note arriving, which reads as the drag being slow when it is
  // the network being honest. The cache is written first and rolled back if
  // the server refuses.
  //
  // This is NOT the thing the authorization model forbids. That rule is about
  // the Realtime socket: a row arriving over the socket must never be rendered
  // without passing back through Go. This is the client's own mutation, whose
  // response it is entitled to trust, and a refetch follows regardless.
  const updateFactor = useMutation({
    mutationFn: (v: { id: string; title?: string; description?: string; category_key?: string }) => {
      const { id, ...input } = v;
      return workshopsApi.updateFactor(workshopId, id, input);
    },
    onMutate: async (v) => {
      if (!v.category_key) return;
      const key = ["factors", workshopId, "all"];
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<Factor[]>(key);
      queryClient.setQueryData<Factor[]>(key, (old) =>
        (old ?? []).map((f) =>
          // The position is cleared with the move: a note arriving in a new
          // panel has not been placed by hand there, so it goes to the end
          // rather than keeping a slot number that means nothing.
          f.id === v.id ? { ...f, category_key: v.category_key!, board_position: null } : f,
        ),
      );
      return { previous };
    },
    onError: (e: Error, _v, ctx) => {
      if (ctx?.previous) queryClient.setQueryData(["factors", workshopId, "all"], ctx.previous);
      toast.error(e.message);
    },
    onSettled: () => invalidate(),
  });

  const deleteFactor = useMutation({
    mutationFn: (id: string) => workshopsApi.deleteFactor(workshopId, id),
    onSuccess: () => invalidate(),
    onError: (e: Error) => toast.error(e.message),
  });

  const setOrder = useMutation({
    mutationFn: (v: { categoryKey: string; ids: string[] }) =>
      workshopsApi.setFactorOrder(workshopId, v.categoryKey, v.ids),
    onMutate: async (v) => {
      const key = ["factors", workshopId, "all"];
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<Factor[]>(key);
      const at = new Map(v.ids.map((id, i) => [id, i]));
      queryClient.setQueryData<Factor[]>(key, (old) =>
        (old ?? []).map((f) => (at.has(f.id) ? { ...f, board_position: at.get(f.id)! } : f)),
      );
      return { previous };
    },
    onError: (e: Error, _v, ctx) => {
      if (ctx?.previous) queryClient.setQueryData(["factors", workshopId, "all"], ctx.previous);
      toast.error(e.message);
    },
    onSettled: () => invalidate(),
  });

  const createTheme = useMutation({
    mutationFn: (v: { title: string; ids: string[] }) =>
      objectsApi.create(workshopId, themeRoute!, {
        title: v.title,
        evidence: { factor: v.ids },
      }),
    onSuccess: () => {
      invalidateThemes();
      queryClient.invalidateQueries({ queryKey: ["citable", workshopId] });
      toast.success("Theme created — it is on the Synthesis stage too, awaiting review");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  /**
   * THEME MEMBERSHIP CHANGES AS ONE OPERATION, APPLIED TO THE CACHE FIRST.
   *
   * Two UAT reports met here and have one cause between them.
   *
   * "The latency should be instantaneous": moving a note between panels and
   * reordering within one were already optimistic, and dropping a note onto a
   * THEME was not — it waited for a PATCH and then for a refetch before the
   * note appeared in the stack. On a live board that is a visible beat
   * between letting go and anything happening, which reads as the drag being
   * slow when it is the network being honest.
   *
   * "Sometimes the theme shows only the new note, with the existing ones
   * outside it, then organizes itself back": regrouping is TWO server calls —
   * add to the new theme, remove from the old — each of which invalidated and
   * refetched. The board therefore rendered whatever the server happened to
   * know between them. Making each call optimistic SEPARATELY would not fix
   * it; it would just move the intermediate frame earlier. So the edits are
   * applied to the cache in ONE write, and there is no frame between them to
   * render.
   *
   * The ids are computed in `onMutate` FROM THE CACHE, never from a value the
   * caller closed over, so a second drag that starts before the first has
   * settled builds on what is actually there.
   *
   * This is not what the authorization model forbids. That rule is about the
   * Realtime socket: a row arriving over it must never be rendered without
   * passing back through Go. This is the client's own mutation, and the
   * refetch in `onSettled` is still the arbiter.
   */
  /**
   * RENAMING A THEME FROM THE BOARD (UAT a.vii).
   *
   * Its own mutation rather than a third `ThemeEdit` kind: `editThemes` is
   * about MEMBERSHIP and is optimistic because a note visibly moving is the
   * gesture. A rename is a word changing in place, so there is no intermediate
   * frame to hide and nothing to roll back — the refetch confirms it, and an
   * optimistic title would only add a way for the screen to disagree with the
   * server about what the theme is called.
   */
  const renameTheme = useMutation({
    mutationFn: (v: { themeId: string; title: string }) =>
      objectsApi.update(workshopId, themeRoute!, v.themeId, { title: v.title }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["objects", workshopId, themeRoute] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const editThemes = useMutation({
    mutationFn: async (edits: ThemeEdit[]) => {
      // IN ORDER, AND THE ORDER IS THE RULE: a note joins its new theme
      // BEFORE it leaves the old one. Reversed, a failed second call would
      // leave it in no theme at all, which reads as the drag having destroyed
      // the grouping. Callers build the list in that order; this just honours
      // it rather than firing them off together.
      for (const e of edits) {
        if (e.kind === "delete") {
          await objectsApi.remove(workshopId, themeRoute!, e.themeId);
        } else {
          await objectsApi.update(workshopId, themeRoute!, e.themeId, {
            evidence: { factor: e.ids },
          });
        }
      }
    },
    onMutate: async (edits) => {
      const key = ["objects", workshopId, themeRoute];
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<WorkObject[]>(key);
      const removed = new Set(
        edits.filter((e) => e.kind === "delete").map((e) => e.themeId),
      );
      const set = new Map(
        edits.filter((e): e is Extract<ThemeEdit, { kind: "set" }> => e.kind === "set")
          .map((e) => [e.themeId, e.ids]),
      );
      queryClient.setQueryData<WorkObject[]>(key, (old) =>
        (old ?? [])
          .filter((t) => !removed.has(t.id))
          .map((t) =>
            set.has(t.id)
              ? { ...t, evidence: { ...(t.evidence ?? {}), factor: set.get(t.id)! } }
              : t,
          ),
      );
      return { previous };
    },
    onError: (e: Error, _v, ctx) => {
      if (ctx?.previous) {
        queryClient.setQueryData(["objects", workshopId, themeRoute], ctx.previous);
      }
      toast.error(e.message);
    },
    onSettled: () => {
      invalidateThemes();
      queryClient.invalidateQueries({ queryKey: ["citable", workshopId] });
    },
  });

  const factors = factorsQuery.data ?? [];

  // Which weight to show on a note: the methodology's first factor weight, the
  // same choice the leaderboard makes. Null for a methodology with none, and
  // the pill then simply does not appear.
  const scoreDefinition: WeightDefinition | null = useMemo(() => {
    const forFactors = (weightsQuery.data?.definitions ?? []).filter(
      (d) => d.applies_to === "factor",
    );
    return forFactors[0] ?? null;
  }, [weightsQuery.data]);

  const scores = useMemo(() => {
    const m = new Map<string, NoteScore>();
    if (!scoreDefinition) return m;
    const participation = weightsQuery.data?.participation?.[scoreDefinition.key];
    for (const t of weightsQuery.data?.totals ?? []) {
      if (t.weight_key !== scoreDefinition.key) continue;
      // Nothing allocated is not a figure worth putting on a wall; a zero pill
      // on every note during capture is noise that hides the real ones.
      if (t.value === 0 && t.voters === 0) continue;
      m.set(t.object_id, {
        name: scoreDefinition.name,
        value: t.value,
        voters: t.voters,
        contributors: participation?.contributors ?? 0,
        perParticipant: scoreDefinition.per_participant,
        ...(t.label ? { label: t.label } : {}),
      });
    }
    return m;
  }, [weightsQuery.data, scoreDefinition]);

  /**
   * VOTING ON THE WALL (UAT b.vii).
   *
   * THE BUDGETED WEIGHT, FOUND BY ITS CONSTRAINT rather than by its key. A
   * literal "vote" here would be the same bug the weights package forbids:
   * `scoreDefinition` above takes the first factor weight, which for Risk or
   * Capability is a `single` rating with no pool at all, and offering thumbs
   * on one of those would be offering a control with nothing behind it.
   */
  const voteDefinition: WeightDefinition | null = useMemo(() => {
    const defs = weightsQuery.data?.definitions ?? [];
    return defs.find(
      (d) => d.applies_to === "factor" && d.constraint_type === "budget"
        && d.allowed_roles.includes(myRole),
    ) ?? null;
  }, [weightsQuery.data, myRole]);

  /** What this person has put on each note, for the budgeted weight. */
  const myVotes = useMemo(() => {
    const m = new Map<string, number>();
    if (!voteDefinition) return m;
    for (const v of weightsQuery.data?.mine ?? []) {
      if (v.weight_key === voteDefinition.key) m.set(v.object_id, v.value);
    }
    return m;
  }, [weightsQuery.data, voteDefinition]);

  /**
   * What is left in a panel's pool — the "3 of 5 left" figure.
   *
   * BOTH SCOPES, because the scope is config. A category-scoped budget asks
   * `spent_by_category`; a workshop-scoped one asks `spent`, and then every
   * panel reports the same remainder, which is correct: PESTLE's six are one
   * pool however many panels they are spread over.
   */
  const remainingIn = (categoryKey: string): number => {
    if (!voteDefinition?.constraint_total) return 0;
    const total = voteDefinition.constraint_total;
    const spent = voteDefinition.constraint_scope === "category"
      ? (weightsQuery.data?.spent_by_category?.[voteDefinition.key]?.[categoryKey] ?? 0)
      : (weightsQuery.data?.spent?.[voteDefinition.key] ?? 0);
    return Math.max(0, total - spent);
  };

  /**
   * A VOTE LANDS ON THE SCREEN AT ONCE (UAT 2026-12-06, item 3).
   *
   * It used to wait for the PUT and then for the refetch that followed it, so
   * a thumb took the best part of a second to register — and the control
   * DISABLED itself for the duration, which is the half that made it feel
   * broken rather than slow: a second press inside that window was swallowed,
   * so somebody voting three times on one note got one vote and no
   * explanation. **The same two causes, in the same order, as the drag that
   * waited for a PATCH** (2026-11-03), and the same answer.
   *
   * THERE IS NO `busy` FLAG ANY MORE. With the cache patched in `onMutate`
   * the number on the note is already right, so a flag whose only job was to
   * gate the next press is a signal that can no longer vary usefully — and
   * this codebase removes those rather than leaving them reading a constant.
   * The PUT is idempotent and ABSOLUTE (it sends the value, never a delta),
   * so a double-tapped thumb on a tablet cannot spend twice however the
   * requests interleave.
   *
   * FIVE FIGURES MOVE TOGETHER AND THEY ARE PATCHED IN ONE WRITE: my own
   * value, the note's total, the note's voter count, the pool I spent from,
   * and the group's participation. Patching some and refetching the rest
   * would show a total that disagrees with the votes-left line directly
   * under it, which on a wall the whole room is looking at is worse than
   * being slow. Everything is computed FROM THE CACHE inside `onMutate`,
   * never from a value closed over at render, so a second press that starts
   * before the first settles builds on what is actually there.
   */
  const setVote = useMutation({
    // NOT `["vote", …]`. The key is only a namespace for `isMutating` below,
    // but "vote" is a WEIGHT KEY in this methodology and nothing in the board
    // may name one — `board-ui.js` asserts that, and it caught this line.
    mutationKey: ["factor-weight", workshopId],
    mutationFn: (v: { factorId: string; categoryKey: string; value: number }) =>
      // "factors" is the route segment, and factors have a weights route
      // of their own in Go: chi resolves the static segment first and
      // never falls back to the {kind} wildcard.
      workshopsApi.setWeight(workshopId, "factors", v.factorId, voteDefinition!.key,
        v.value > 0 ? v.value : null),
    onMutate: async (v) => {
      const key = ["weights", workshopId];
      // Or an in-flight GET started before this press lands afterwards and
      // overwrites the patch with the figures from before it.
      await queryClient.cancelQueries({ queryKey: key });
      const before = queryClient.getQueryData<WeightsResponse>(key);
      const def = voteDefinition;
      if (!before || !def) return { before };

      const mineNow = before.mine.find(
        (w) => w.weight_key === def.key && w.object_id === v.factorId,
      )?.value ?? 0;
      const delta = v.value - mineNow;
      if (delta === 0) return { before };
      // Did I hold this note at all, and do I now? That is what the note's
      // voter count counts — people, not points.
      const joined = mineNow === 0 && v.value > 0;
      const left = mineNow > 0 && v.value === 0;
      // The same question across the whole workshop, for the participation
      // denominator: my last vote anywhere leaving means one fewer
      // contributor, and my first means one more.
      const myTotalBefore = before.mine
        .filter((w) => w.weight_key === def.key)
        .reduce((n, w) => n + w.value, 0);
      const myTotalAfter = myTotalBefore + delta;

      queryClient.setQueryData<WeightsResponse>(key, (old) => {
        if (!old) return old;
        const mine = old.mine.filter(
          (w) => !(w.weight_key === def.key && w.object_id === v.factorId),
        );
        if (v.value > 0) {
          mine.push({
            weight_key: def.key, object_kind: "factor",
            object_id: v.factorId, value: v.value,
          });
        }

        let found = false;
        const totals = old.totals.map((t) => {
          if (t.weight_key !== def.key || t.object_id !== v.factorId) return t;
          found = true;
          return {
            ...t,
            value: t.value + delta,
            voters: Math.max(0, t.voters + (joined ? 1 : left ? -1 : 0)),
          };
        });
        // The first vote on a note has no row to patch: the endpoint returns
        // totals for notes somebody has voted on, and `scores` skips a row
        // reading 0 from 0. So one is added rather than waiting for the
        // refetch — which is the whole of the latency being removed.
        if (!found && v.value > 0) {
          totals.push({
            weight_key: def.key, object_id: v.factorId,
            object_kind: "factor", value: v.value, voters: 1,
          });
        }

        const spent = { ...old.spent, [def.key]: Math.max(0, (old.spent[def.key] ?? 0) + delta) };
        // BOTH SCOPES PATCHED, because the scope is config and the pool the
        // "3 of 5 left" line reads depends on it. Writing only the one this
        // methodology happens to use would leave the other stale for the
        // next methodology that reads it.
        const perKey = { ...(old.spent_by_category[def.key] ?? {}) };
        perKey[v.categoryKey] = Math.max(0, (perKey[v.categoryKey] ?? 0) + delta);
        const spentByCategory = { ...old.spent_by_category, [def.key]: perKey };

        const part = old.participation?.[def.key];
        const participation = part
          ? {
              ...old.participation,
              [def.key]: {
                contributors: Math.max(0, part.contributors
                  + (myTotalBefore === 0 && myTotalAfter > 0 ? 1
                    : myTotalBefore > 0 && myTotalAfter === 0 ? -1 : 0)),
                allocated: Math.max(0, part.allocated + delta),
              },
            }
          : old.participation;

        return {
          ...old, mine, totals, spent,
          spent_by_category: spentByCategory,
          ...(participation ? { participation } : {}),
        };
      });
      return { before };
    },
    // THE SERVER'S SENTENCE, NOT ONE COMPOSED HERE. It names which pool is
    // full and how much of it is used, and a client-side "no votes left"
    // would be wrong the moment a facilitator changes the allowance
    // mid-session — which is exactly what b.vii asks them to be able to do.
    onError: (e: Error, _v, ctx) => {
      // ROLLED BACK TO WHAT WAS THERE, so a refused vote does not leave the
      // note claiming one. Restoring the whole response rather than undoing
      // the delta keeps the five figures consistent with each other.
      if (ctx?.before) queryClient.setQueryData(["weights", workshopId], ctx.before);
      toast.error(e.message);
    },
    onSettled: () => {
      // ONLY THE LAST ONE RECONCILES. Mid-flight invalidation during a run of
      // quick presses refetches figures the other presses have not reached
      // yet, so the number would settle backwards in front of the room.
      if (queryClient.isMutating({ mutationKey: ["factor-weight", workshopId] }) > 1) return;
      queryClient.invalidateQueries({ queryKey: ["weights", workshopId] });
    },
  });

  /**
   * THE ALLOWANCE, CHANGED MID-SESSION (UAT b.vii).
   *
   * Facilitator only, and the server enforces it too. `null` puts the
   * methodology's own number back rather than removing the budget — a
   * distinction the endpoint keeps, because "no override" and "no allowance"
   * are different states and conflating them would let a reset become
   * unlimited voting.
   */
  const setBudget = useMutation({
    mutationFn: (total: number | null) =>
      workshopsApi.setWeightBudget(workshopId, voteDefinition!.key, total),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ["weights", workshopId] });
      // NOBODY'S VOTES ARE TAKEN BACK by lowering it; they are simply unable
      // to spend more. Saying so is the point — the facilitator finds out
      // from the product that somebody is already over, rather than from a
      // participant whose screen now reads oddly.
      const over = res?.already_over ?? 0;
      toast.success(
        res?.overridden === false
          ? "Allowance back to the methodology's default."
          : over > 0
            ? `Allowance set. ${over} ${over === 1 ? "person has" : "people have"} already spent more — nothing was taken back.`
            : "Allowance set.",
      );
    },
    onError: (e: Error) => toast.error(e.message),
  });

  /** The vote control for one note, or null when voting does not apply. */
  const voteFor = (f: Factor): NoteVote | null => {
    if (!voteDefinition) return null;
    if (!categoryOpen(f.category_key)) return null;
    return {
      mine: myVotes.get(f.id) ?? 0,
      remaining: remainingIn(f.category_key),
      onChange: (next: number) =>
        setVote.mutate({
          factorId: f.id,
          // The pool the vote comes out of. Passed rather than looked up in
          // the mutation, because by the time it runs the note may have been
          // dragged to another panel — the vote belongs to the pool it was
          // cast from.
          categoryKey: f.category_key,
          value: Math.max(0, next),
        }),
    };
  };

  // Which theme each note belongs to, and each theme's own note list.
  const themes = useMemo(() => {
    const byFactor = new Map<string, WorkObject>();
    const members = new Map<string, string[]>();
    for (const t of themesQuery.data ?? []) {
      if (t.state === "archived") continue;
      const ids = t.evidence?.factor ?? [];
      if (ids.length === 0) continue;
      members.set(t.id, ids);
      for (const id of ids) byFactor.set(id, t);
    }
    return { byFactor, members };
  }, [themesQuery.data]);

  /**
   * WHO IS WHICH COLOUR (UAT b.iii). Computed from the authors of this
   * WORKSHOP's notes, not of one panel's, which is what makes a person the
   * same colour on all four grids. See src/lib/authors.ts.
   */
  const authorColour = useMemo(
    () => authorColours(factors.map((f) => f.created_by ?? "")),
    [factors],
  );
  const tintFor = useCallback(
    (f: Factor) => authorTint(authorColour, f.created_by),
    [authorColour],
  );
  /**
   * THE KEY TO THE COLOURS, because a colour nobody can decode is decoration.
   *
   * Built from the notes themselves rather than from the roster, so it lists
   * exactly the people whose colours are on this wall — and in the palette's
   * own order, which is the order the swatches are assigned in, so reading the
   * legend and reading the wall are the same exercise.
   */
  const authorLegend = useMemo(() => {
    const names = new Map<string, string>();
    for (const f of factors) {
      if (f.created_by && !names.has(f.created_by)) {
        names.set(f.created_by, f.created_by_name ?? "Unknown");
      }
    }
    return [...authorColour.entries()]
      .filter(([id]) => names.has(id))
      .map(([id, token]) => ({ id, token, name: names.get(id)! }))
      .sort((a, b) => a.token.localeCompare(b.token, undefined, { numeric: true }));
  }, [factors, authorColour]);
  // The palette slot, for clustering. An unknown author sorts LAST rather than
  // into slot 0, where it would join whoever holds the first colour.
  const slotOf = useCallback(
    (f: Factor) => {
      const token = f.created_by ? authorColour.get(f.created_by) : undefined;
      if (!token) return Number.MAX_SAFE_INTEGER;
      return Number(token.slice("--author-".length));
    },
    [authorColour],
  );

  const byCategory = useMemo(() => {
    const m = new Map<string, Factor[]>();
    for (const c of methodology.factor_categories) m.set(c.key, []);
    for (const f of factors) {
      // `archived` is a note "Deduplicate and Fix" folded into a near-duplicate. It
      // is kept so the merge can be undone, but it is off the wall — leaving
      // it visible would make a merge look like it had done nothing.
      if (f.state === "archived") continue;
      m.get(f.category_key)?.push(f);
    }
    const order = clustered ? clusteredForBoard(slotOf) : compareForBoard;
    for (const list of m.values()) list.sort(order);
    return m;
  }, [factors, methodology.factor_categories, clustered, slotOf]);

  /**
   * One category's wall as a sequence of BLOCKS: a loose note, or a whole
   * theme group. A theme appears at the position of its earliest member, so
   * grouping notes does not jump the group to the top of the panel.
   */
  const blocksFor = useCallback(
    (categoryKey: string): Block[] => {
      const list = byCategory.get(categoryKey) ?? [];
      const emitted = new Set<string>();
      const out: Block[] = [];
      for (const f of list) {
        const theme = themes.byFactor.get(f.id);
        if (!theme) {
          out.push({ kind: "note", factor: f });
          continue;
        }
        if (emitted.has(theme.id)) continue;
        emitted.add(theme.id);
        const ids = new Set(themes.members.get(theme.id) ?? []);
        out.push({
          kind: "theme",
          theme,
          factors: list.filter((x) => ids.has(x.id)),
        });
      }
      return out;
    },
    [byCategory, themes],
  );

  // The three-step readout, counted on the FOCUSED category only — this stage
  // is one category, and a count spanning the whole wall would report that the
  // room had themed strengths when it had themed opportunities.
  //
  // COUNTED FROM THE BLOCKS THE PANEL RENDERS, not from a parallel walk of the
  // theme list. The first version intersected every theme's members with the
  // category's live factors, and reported "THEME 3" above a panel drawing two:
  // a factor belongs to exactly one stack on screen, so a theme whose members
  // have all been regrouped elsewhere is still a theme citing this category
  // but is not drawn. Two rules for "what is on this panel" is how a readout
  // starts disagreeing with the thing it is describing — found by LOOKING at a
  // screenshot, with every assertion green.
  //
  // Absent unless the methodology can actually do all three here, so a board
  // with no synthesize stage or no theme weight shows no step it cannot offer
  // rather than one permanently stuck at zero.
  //
  // THE THIRD STEP COUNTS VOTES NOW, NOT THEME RATINGS (item 8). The gate moved
  // with it: it was "the methodology declares a theme weight", which after item
  // 8 is nothing, so leaving it would have deleted the readout silently rather
  // than adapting it. A board with no budgeted factor weight still shows no
  // Prioritise step, which is the same rule stated against the signal that
  // survived.
  const flowSteps = useMemo((): FlowStep[] | undefined => {
    if (!themeRoute || !summableFactorWeight) return undefined;
    const blocks = blocksFor(focusedKey);
    // DISTINCT notes OF THIS CATEGORY, which is not the same as the number the
    // panel draws, for two reasons that both inflate a naive count:
    //
    //  - `synthesis_factors` is many-to-many and nothing forbids two themes
    //    citing one factor, so a stack can draw a note another stack has
    //    already drawn. Measured on the demo board: six notes rendered for
    //    five strengths, because one was in two themes.
    //  - a theme may span categories, deliberately — whether it may is a
    //    methodology question the engine does not answer — so a stack renders
    //    members belonging to other panels too.
    //
    // "How many strengths have we captured" is a question about factors, not
    // about tiles, so it is counted over a set of ids filtered to the focused
    // category. That also makes it agree with the panel's own header, which
    // counts the same thing.
    const seen = new Set<string>();
    for (const b of blocks) {
      for (const f of b.kind === "note" ? [b.factor] : b.factors) {
        if (f.category_key === focusedKey) seen.add(f.id);
      }
    }
    const notes = seen.size;
    const stacks = blocks.filter((b) => b.kind === "theme");
    // HOW MANY OF THIS CATEGORY'S NOTES THE ROOM HAS VOTED ON. Counted over
    // the same id set as the Capture step above, so the two cannot disagree
    // about what is on this panel, and over the notes rather than the themes:
    // votes are cast on notes, and a theme's figure is derived from them.
    let voted = 0;
    for (const id of seen) if ((factorVoteTotals.get(id) ?? 0) > 0) voted += 1;
    return [
      { label: "Capture", detail: String(notes), reached: notes > 0 },
      { label: "Theme", detail: String(stacks.length), reached: stacks.length > 0 },
      {
        label: "Prioritise",
        detail: notes ? `${voted}/${notes}` : "0",
        reached: voted > 0,
      },
    ];
  }, [themeRoute, summableFactorWeight, blocksFor, focusedKey, factorVoteTotals]);

  /** The flat id order a reorder sends: every note in the category, in view order. */
  const flatOrder = useCallback(
    (categoryKey: string): string[] =>
      blocksFor(categoryKey).flatMap((b) =>
        b.kind === "note" ? [b.factor.id] : b.factors.map((f) => f.id),
      ),
    [blocksFor],
  );

  /**
   * Moves notes into a category.
   *
   * A REVIEWED NOTE IS SKIPPED, NOT REFUSED FOR THE WHOLE GROUP. One frozen
   * note in a selection of eight must not cancel the other seven — the same
   * choice planCleanup makes, and for the same reason: one bad item binning
   * nine good ones is the worse failure. It says how many it left behind, so
   * nothing is silently not done.
   */
  function moveTo(factorIds: string[], categoryKey: string) {
    let frozen = 0;
    let notMine = 0;
    let moved = 0;
    for (const id of factorIds) {
      const f = factors.find((x) => x.id === id);
      if (!f || f.category_key === categoryKey) continue;
      if (f.state === "archived") {
        frozen++;
        continue;
      }
      // SOMEBODY ELSE'S NOTE (UAT 2026-12-02: "moving a note from Weakness to
      // Threat did not work").
      //
      // It never worked and it never said so. `loadFactorForWrite` refuses a
      // non-reviewer who is not the author — App Spec §3.17, Edit Others:
      // Participant = No — so Go returned 403, the optimistic move rolled
      // back, and the note silently snapped home. Indistinguishable, from the
      // participant's seat, from a broken drag.
      //
      // Skipped rather than refusing the whole drop, the same choice `frozen`
      // makes and for the same reason: one note nobody may move must not
      // strand the handful that were theirs. The count is reported, so
      // nothing is silently not done.
      if (!reviewer && !isMine(f)) {
        notMine++;
        continue;
      }
      updateFactor.mutate({ id, category_key: categoryKey });
      moved++;
    }
    if (frozen > 0) {
      toast.error(
        moved > 0
          ? `${frozen} reviewed ${frozen === 1 ? "note was" : "notes were"} left where they are. Reject a note instead, so the decision stays on the record.`
          : "A reviewed note cannot be moved. Reject it instead, so the decision stays on the record.",
      );
    }
    if (notMine > 0) {
      toast.error(
        notMine === 1
          ? "That note was written by somebody else, so only a facilitator can move it to another panel."
          : `${notMine} notes written by other people were left where they are — only a facilitator can move those.`,
      );
    }
  }

  /** Inserts notes, in board order, before or after another note. */
  function reorder(categoryKey: string, factorIds: string[], relativeTo: string, after: boolean) {
    const moving = new Set(factorIds);
    const ids = flatOrder(categoryKey).filter((id) => !moving.has(id));
    const at = ids.indexOf(relativeTo);
    if (at === -1) return;
    // The selection keeps its own relative order rather than the order the
    // notes happened to be clicked in: the wall is what the room is reading.
    const ordered = flatOrder(categoryKey).filter((id) => moving.has(id));
    ids.splice(after ? at + 1 : at, 0, ...ordered);
    setOrder.mutate({ categoryKey, ids });
  }

  function sendToEnd(categoryKey: string, factorIds: string[]) {
    const moving = new Set(factorIds);
    const ids = flatOrder(categoryKey).filter((id) => !moving.has(id));
    ids.push(...flatOrder(categoryKey).filter((id) => moving.has(id)));
    setOrder.mutate({ categoryKey, ids });
  }

  /**
   * May these notes leave this theme?
   *
   * EMPTYING A THEME NOW DELETES IT, AND IT USED TO BE REFUSED. The old rule
   * said a theme must keep at least one note, because an empty theme is a
   * titled claim citing nothing — true, and the conclusion was wrong. It sent
   * the facilitator to the Synthesis stage to delete a theme they had just
   * emptied on this one, which is a different screen, a different mental
   * model, and a step nobody wants mid-workshop. UAT reported it. The honest
   * answer to "this group now has nothing in it" is to remove the group, here,
   * and say so.
   *
   * A REVIEWED THEME IS STILL REFUSED, and that is a different rule rather
   * than a remnant of the old one: approving a theme is a decision about a
   * named set of notes, so dissolving it as a side effect of dragging one
   * note would retract somebody's approval without telling them. The message
   * names that reason instead of the one above.
   */
  function detachPlan(themeId: string, factorIds: string[]): ThemeEdit | null {
    const leaving = new Set(factorIds);
    const rest = (themes.members.get(themeId) ?? []).filter((x) => !leaving.has(x));
    if (rest.length > 0) return { kind: "set", themeId, ids: rest };

    // A WITHDRAWN theme is not dissolved as a side effect of a drag.
    //
    // This refusal used to be about approval: emptying an approved theme
    // would have retracted somebody's decision about a named set of notes.
    // That decision no longer exists, so what remains is the undo rule —
    // archiving is reversible and deleting is not, and turning a withdrawn
    // theme into a deleted one while somebody drags one note out of it is not
    // a thing to do quietly.
    const theme = themesQuery.data?.find((t) => t.id === themeId);
    if (theme && theme.state === "archived") {
      toast.error(
        `"${theme.title ?? "That theme"}" has been withdrawn, so it cannot be emptied. ` +
          "Restore it on the Synthesis stage first.",
      );
      return null;
    }
    return { kind: "delete", themeId };
  }

  /** Says what happened when a plan dissolves the theme, which is not obvious. */
  function announceDetach(plan: ThemeEdit) {
    if (plan.kind !== "delete") return;
    const theme = themesQuery.data?.find((t) => t.id === plan.themeId);
    toast.success(
      `"${theme?.title ?? "The theme"}" had no notes left, so it was removed. ` +
        "The notes are back on the wall.",
    );
  }

  /**
   * The selection in BOARD order, and only notes that still exist.
   *
   * Read through this everywhere rather than iterating the Set: a Set has
   * insertion order, which is the order things were clicked, and the wall's
   * order is what the room is looking at. Filtering against the live factors
   * is what stops a note deleted by somebody else from lingering in the
   * selection as an id that a later drag would try to move.
   */
  const orderedSelection = useMemo(
    () => factors.filter((f) => selected.has(f.id)).sort(compareForBoard).map((f) => f.id),
    [factors, selected],
  );

  /** The categories the selection is drawn from — one is the common case. */
  const selectionCategories = useMemo(() => {
    const keys = new Set<string>();
    for (const f of factors) if (selected.has(f.id)) keys.add(f.category_key);
    return keys;
  }, [factors, selected]);

  const toggleSelected = useCallback((factorId: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(factorId)) next.add(factorId);
      return next;
    });
  }, []);

  const clearSelection = useCallback(() => {
    setSelected(new Set());
    setSelecting(false);
  }, []);

  /**
   * The notes a drag is carrying.
   *
   * ONE GESTURE MOVES THE WHOLE SELECTION, which is UAT's "drag and drop
   * multiple notes in bulk". Picking up a note that is NOT in the selection
   * carries only that note and leaves the selection alone — the alternative,
   * clearing it, loses work on a mis-click, and acting on it would move notes
   * the person did not touch.
   */
  const carried = useCallback(
    (factorId: string): string[] => {
      const ids =
        selected.has(factorId) && selected.size > 1
          ? orderedSelection.filter((id) => selected.has(id))
          : [factorId];
      // A NOTE SOMEBODY ELSE HAS IN HAND IS SKIPPED, not a refusal for the
      // whole drag (UAT b.vi) — the same choice `planCleanup` and `moveTo`
      // make for a frozen note, and for the same reason: one busy note in a
      // selection of eight must not strand the other seven. The note itself
      // is not draggable, so this only arises through a selection.
      const free = ids.filter((id) => !heldByOthers.has(id));
      return free.length > 0 ? free : ids;
    },
    [selected, orderedSelection, heldByOthers],
  );

  /**
   * THE NOTES THIS BROWSER HAS IN HAND, ANNOUNCED TO THE ROOM (UAT b.vi).
   *
   * Driven off `dragging.drag`, which is React state set at LIFT rather than on
   * every pointer move — so this announces once when a note is picked up and
   * once when it is put down, and never from inside the drag's rAF loop. The
   * other half is `editingHeld`, which the notes themselves report as their
   * editors open and close.
   *
   * There is nothing to release on unmount: leaving the board unmounts the
   * presence provider's consumer and, if the page is left entirely, the socket
   * closes and Realtime drops the whole claim. That is the property this
   * mechanism was chosen for.
   */
  const [editingHeld, setEditingHeld] = useState<ReadonlySet<string>>(EMPTY_IDS);
  const onHoldChange = useCallback((factorId: string, held: boolean) => {
    setEditingHeld((prev) => {
      if (held === prev.has(factorId)) return prev;
      const next = new Set(prev);
      if (held) next.add(factorId);
      else next.delete(factorId);
      return next;
    });
  }, []);
  /** Who else has this note, if anybody. Undefined is "nobody known to". */
  const heldBy = useCallback(
    (factorId: string) => heldByOthers.get(factorId),
    [heldByOthers],
  );

  /** The theme each carried note is leaving, as one edit per theme. */
  const detachPlans = useCallback(
    (ids: string[], except?: string): ThemeEdit[] | null => {
      const byTheme = new Map<string, string[]>();
      for (const id of ids) {
        const t = themes.byFactor.get(id);
        if (!t || t.id === except) continue;
        byTheme.set(t.id, [...(byTheme.get(t.id) ?? []), id]);
      }
      const plans: ThemeEdit[] = [];
      for (const [themeId, leaving] of byTheme) {
        const plan = detachPlan(themeId, leaving);
        // REFUSED MEANS REFUSED FOR THE WHOLE DROP, unlike a frozen note in a
        // category move. A selection half out of its themes is a state the
        // person cannot see or reason about, and the refusal has already
        // named which theme and why.
        if (!plan) return null;
        plans.push(plan);
      }
      return plans;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [themes, themesQuery.data],
  );

  const handleDrop = useCallback(
    (source: { factorId: string; categoryKey: string; themeId?: string }, target: DropTarget | null) => {
      if (!target) return;
      const ids = carried(source.factorId);
      switch (target.kind) {
        case "panel": {
          if (target.categoryKey === source.categoryKey) {
            if (facilitator) sendToEnd(source.categoryKey, ids);
            return;
          }
          // Notes dragged out of a theme into another category LEAVE the
          // theme. The alternative is a theme whose notes sit in two
          // different panels, which renders as the same theme drawn twice,
          // and which nobody asked for by dropping on a panel.
          const plans = detachPlans(ids);
          if (!plans) return;
          if (plans.length === 0) {
            moveTo(ids, target.categoryKey);
            return;
          }
          plans.forEach(announceDetach);
          void editThemes
            .mutateAsync(plans)
            .then(() => moveTo(ids, target.categoryKey))
            .catch(() => {});
          return;
        }
        case "before":
        case "after":
          reorder(target.categoryKey, ids, target.factorId, target.kind === "after");
          return;
        case "stack": {
          // Regrouping: the notes are coming out of their themes into a new
          // one. Checked BEFORE the prompt opens, so an impossible move is
          // refused while the gesture is still in mind rather than after
          // somebody has typed a name.
          const plans = detachPlans(ids);
          if (!plans) return;
          // The prompt is the point: a theme with no name is a pile, and the
          // naming is where the analytical work happens. App Spec treats a
          // theme as a reviewable object, so it has to arrive with a title.
          setPendingTheme({
            ids: [target.factorId, ...ids.filter((id) => id !== target.factorId)],
            categoryKey: target.categoryKey,
            ...(plans.length > 0 ? { detach: plans } : {}),
          });
          return;
        }
        case "theme": {
          const existing = themes.members.get(target.themeId) ?? [];
          const joining = ids.filter((id) => !existing.includes(id));
          if (joining.length === 0) return;
          const plans = detachPlans(ids, target.themeId);
          if (!plans) return;
          plans.forEach(announceDetach);
          // ADD FIRST, THEN REMOVE, in ONE optimistic write. The order of the
          // SERVER calls still matters — if a removal ran first and the add
          // then failed, a note would belong to no theme at all, which reads
          // as the drag having destroyed the grouping. What is new is that
          // the SCREEN no longer shows the half-done state between them: that
          // intermediate frame is exactly the "theme briefly shows only the
          // new note" UAT reported.
          void editThemes.mutateAsync([
            { kind: "set", themeId: target.themeId, ids: [...existing, ...joining] },
            ...plans,
          ]);
          return;
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [facilitator, factors, themes, flatOrder, carried, detachPlans],
  );

  const dragging = useBoardDrag({
    onDrop: handleDrop,
    allow: {
      move: contributor,
      // Rearranging the shared wall is the facilitator's job — see the
      // handler's note on why this one is a boundary, not an affordance.
      reorder: facilitator,
      stack: canMakeThemes && Boolean(themeRoute),
    },
  });

  // Declared here rather than beside `carried` because it reads `dragging`,
  // which is a `const` below that point — a dependency array referencing it
  // earlier is a temporal-dead-zone throw at render, not a lint warning.
  useEffect(() => {
    const dragged = dragging.drag ? carried(dragging.drag.factorId) : [];
    setHolding([...dragged, ...editingHeld]);
    // `carried` changes with the selection, which is exactly when the set of
    // notes a drag would carry changes, so it belongs in the dependencies.
  }, [dragging.drag, editingHeld, carried, setHolding]);

  const draggedFactor = dragging.drag
    ? factors.find((f) => f.id === dragging.drag!.factorId)
    : null;
  const draggedCategory = draggedFactor
    ? methodology.factor_categories.find((c) => c.key === draggedFactor.category_key)
    : undefined;

  if (factorsQuery.isLoading) {
    return (
      <section className="console-panel p-4">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" /> Loading the board…
        </div>
      </section>
    );
  }

  const columns =
    view === "columns"
      ? methodology.factor_categories.length
      : boardColumns(methodology.factor_categories.length);

  return (
    <div className="space-y-3">
      {/* ONE ROW, NOT TWO PANELS. The live indicator, who is in the room and
          the layout toggle were a panel of their own above a panel of their
          own, which is two panels of chrome between the header and the wall.
          They are the same information on one line. */}
      <BoardToolbar
        view={view}
        onView={chooseView}
        categoryCount={methodology.factor_categories.length}
        canReorder={facilitator}
        canStack={canMakeThemes && Boolean(themeRoute)}
        themeLabel={themeKind?.label ?? "Theme"}
        authors={authorLegend}
        {...(authorColour.size > 1
          ? { clustered, onClustered: chooseClustered }
          : {})}
        status={status}
        present={present}
        facilitator={facilitator}
        {...(facilitator && voteDefinition?.constraint_total
          ? {
              budget: {
                name: voteDefinition.name,
                total: voteDefinition.constraint_total,
                perCategory: voteDefinition.constraint_scope === "category",
                overridden: voteDefinition.budget_is_overridden,
                busy: setBudget.isPending,
                onSet: (total: number | null) => setBudget.mutate(total),
              },
            }
          : {})}
        {...(contributor
          ? {
              selecting,
              onSelecting: (on: boolean) => {
                setSelecting(on);
                if (!on) setSelected(new Set());
              },
            }
          : {})}
        {...(flowSteps ? { steps: flowSteps } : {})}
      />

      {/* THE SELECTION BAR, which is also the answer to "let me make a theme
          of ONE note". Grouping used to be reachable only by dropping one
          note onto another, so a theme of a single note — a point that
          stands on its own and should still carry a name, a rating and a
          place in the report — could not be made at all without inventing a
          second note to stack it on. Here the same control makes a theme of
          one or of twenty, so there is nothing extra to learn. */}
      {selected.size > 0 && (
        <SelectionBar
          count={orderedSelection.length}
          themeLabel={themeKind?.label ?? "Theme"}
          canGroup={
            // SAME CATEGORY ONLY, the client affordance the drop already
            // follows. Whether a theme may span categories is a methodology
            // question the engine deliberately does not answer, so the board
            // declines to decide it here either — and says why, rather than
            // offering a disabled button with no explanation.
            //
            // AND ONLY FOR SOMEBODY WHO MAY MAKE ONE (b.v): the same catalogue
            // answer the drag gesture reads, so the two routes to a theme
            // cannot disagree about who has it.
            canMakeThemes && Boolean(themeRoute) && selectionCategories.size === 1
          }
          spansCategories={selectionCategories.size > 1}
          onGroup={() => {
            const first = factors.find((f) => f.id === orderedSelection[0]);
            if (!first) return;
            const plans = detachPlans(orderedSelection);
            if (!plans) return;
            setPendingTheme({
              ids: orderedSelection,
              categoryKey: first.category_key,
              ...(plans.length > 0 ? { detach: plans } : {}),
            });
          }}
          onClear={clearSelection}
        />
      )}

      {/* Tidying the whole wall is the facilitator's job, and the panel hides
          itself entirely when the methodology has no cleanup prompt. */}
      <CleanupPanel
        workshopId={workshopId}
        stage={stage}
        isFacilitator={facilitator}
        blurb={
          <>
            {/* IT SAYS WHAT IT ACTS ON, FIRST (UAT 2026-12-02).
                The reported doubt was "which grid does this apply to?", and
                the answer was buried mid-sentence as "across every panel at
                once". It leads now, in bold, because a facilitator about to
                let an assistant edit the room's notes needs the scope before
                the feature list.

                AND THE SCOPE IS THE WHOLE BOARD ON PURPOSE. UAT asked for it
                to be limited to the current stage's grid AND to move notes
                that belong in another grid — which cannot both hold: deciding
                a strength is really a threat means reading both panels.
                `cleanupCandidates` has always selected on `workshop_id` with
                no category filter, so the behaviour is unchanged; what was
                missing was saying so. */}
            <strong className="font-medium text-foreground">
              Works across all the panels on this board, not just the one you are on.
            </strong>{" "}
            It fixes typos, clarifies vague notes, folds near-duplicates away, and{" "}
            <strong className="font-medium text-foreground">
              moves a note sitting in the wrong panel into the one it belongs in
            </strong>{" "}
            — which is why it has to read every panel rather than only this stage's. Changes are
            applied straight away, listed below, and any of them can be undone. Nothing is
            deleted.{" "}
            <strong className="font-medium text-foreground">
              This is not the same as grouping notes into a theme:
            </strong>{" "}
            a duplicate is archived, and a note that a theme already cites is never folded away at
            all.
          </>
        }
      />

      <div
        className={cn(
          "gap-3",
          // Column view scrolls sideways only when the categories genuinely
          // cannot fit; at four they do, which is the case this was asked for.
          view === "columns" ? "flex overflow-x-auto pb-1" : "grid",
        )}
        {...(view === "grid"
          ? { style: { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` } }
          : {})}
      >
        {methodology.factor_categories.map((category) => (
          <Quadrant
            key={category.key}
            category={category}
            view={view}
            focused={category.key === focusedKey}
            blocks={blocksFor(category.key)}
            count={(byCategory.get(category.key) ?? []).length}
            selected={selected}
            selecting={selecting}
            onToggleSelect={toggleSelected}
            scores={scores}
            canAdd={canAddTo(category.key)}
            canMove={contributor}
            canRestructure={canMakeThemes}
            tintFor={tintFor}
            heldBy={heldBy}
            onHoldChange={onHoldChange}
            open={categoryOpen(category.key)}
            locked={categoryLocked(category.key)}
            voteFor={voteFor}
            {...(voteDefinition
              ? { voteState: { name: voteDefinition.name, remaining: remainingIn(category.key),
                               total: voteDefinition.constraint_total ?? 0 } }
              : {})}
            {...(/* THE GATE IS AVAILABILITY, NOT THE ELEMENT (UAT b.ii
                     fallout). `aiSlot` is a React element, so it is truthy
                     even when `AiActionPanel` renders null — which is exactly
                     what happened the moment b.ii removed the only capture
                     function: the sparkle went on being drawn beside the
                     composer and opened an empty popover. Returning null is
                     enough for a COLUMN, which simply does not appear, and
                     has never been enough for a TRIGGER. Same shape as
                     `scope='object'` with an empty `applies_to`. Found by
                     photographing the board for the release walkthrough,
                     with every check green. */
              category.key === focusedKey && aiSlot && assistantAvailable
                ? { assist: aiSlot }
                : {})}
            themeVoteTotal={themeVoteTotal}
            drag={dragging.drag}
            target={dragging.target}
            onDragHandle={(f, e, el) =>
              dragging.beginDrag(
                e,
                {
                  factorId: f.id,
                  categoryKey: f.category_key,
                  // Undefined for a loose note. Supplied for one inside a
                  // stack, which is what tells the hit-testing that this drag
                  // is a regrouping rather than a reorder.
                  ...(themes.byFactor.get(f.id)
                    ? { themeId: themes.byFactor.get(f.id)!.id }
                    : {}),
                },
                el,
              )
            }
            onAdd={(title) => createFactor.mutate({ categoryKey: category.key, title })}
            onSave={(id, input) => updateFactor.mutate({ id, ...input })}
            onDelete={(id) => deleteFactor.mutate(id)}
            onRemoveFromTheme={(themeId, factorId) => {
              // THE × TAKES THE LAST NOTE OUT TOO, and the theme goes with it.
              // It used to refuse and point at the Synthesis stage, which is
              // a different screen for a decision already made here.
              const plan = detachPlan(themeId, [factorId]);
              if (!plan) return;
              announceDetach(plan);
              editThemes.mutate([plan]);
            }}
            onRenameTheme={(themeId, title) => renameTheme.mutate({ themeId, title })}
            savingId={updateFactor.isPending ? updateFactor.variables?.id ?? null : null}
            deletingId={deleteFactor.isPending ? deleteFactor.variables ?? null : null}
          />
        ))}
      </div>

      {/* The note in hand. Rendered to the body so no panel's overflow can
          clip it halfway across the board, which is what happens if it lives
          inside the column it came from. */}
      {dragging.drag &&
        draggedFactor &&
        createPortal(
          <div
            ref={dragging.ghostRef}
            aria-hidden
            // A stable hook for a browser check. The ghost is portalled to
            // the body and styled by class, so there is nothing else to find
            // it by — and a probe that cannot find it reports a drag that
            // showed nothing, which is indistinguishable from a broken drag.
            data-drag-ghost
            className="pointer-events-none fixed left-0 top-0 z-[60] will-change-transform"
            style={{ width: dragging.drag.width, height: dragging.drag.height }}
          >
            <GhostNote
              factor={draggedFactor}
              category={draggedCategory}
              target={dragging.target}
              themeLabel={themeKind?.label ?? "Theme"}
              fromTheme={Boolean(dragging.drag.themeId)}
              carrying={carried(dragging.drag.factorId).length}
            />
          </div>,
          document.body,
        )}

      {pendingTheme && (
        <ThemeTitlePrompt
          label={themeKind?.label ?? "Theme"}
          notes={pendingTheme.ids
            .map((id) => factors.find((f) => f.id === id)?.title ?? "")
            .filter(Boolean)}
          busy={createTheme.isPending}
          onCancel={() => setPendingTheme(null)}
          onCreate={(title) => {
            const leaving = pendingTheme.detach;
            createTheme.mutate(
              { title, ids: pendingTheme.ids },
              {
                onSuccess: () => {
                  setPendingTheme(null);
                  clearSelection();
                  // Only now that the new theme exists do the notes leave
                  // their old ones. If the create had failed, nothing moved.
                  if (leaving && leaving.length > 0) {
                    leaving.forEach(announceDetach);
                    editThemes.mutate(leaving);
                  }
                },
              },
            );
          }}
        />
      )}
    </div>
  );
}

type Block =
  | { kind: "note"; factor: Factor }
  | { kind: "theme"; theme: WorkObject; factors: Factor[] };

/**
 * What is picked out, and what can be done with it.
 *
 * IT APPEARS ONLY WHEN SOMETHING IS SELECTED, and it says the count in words
 * rather than showing a permanent empty tray. A bar that is always there is a
 * row of chrome between the header and the wall, which is the thing the
 * board's composition was reorganised to remove.
 */
function SelectionBar({
  count,
  themeLabel,
  canGroup,
  spansCategories,
  onGroup,
  onClear,
}: {
  count: number;
  themeLabel: string;
  canGroup: boolean;
  spansCategories: boolean;
  onGroup: () => void;
  onClear: () => void;
}) {
  return (
    <section
      className="console-panel flex flex-wrap items-center justify-between gap-2 px-3.5 py-2"
      data-selection-bar
      aria-live="polite"
    >
      <span className="text-xs">
        <strong className="font-medium">
          {count} {count === 1 ? "note" : "notes"} selected
        </strong>
        <span className="text-muted-foreground">
          {" "}
          — drag any one of them to move them all
          {spansCategories ? ", or clear and pick from one panel to group them" : ""}
        </span>
      </span>
      <div className="flex items-center gap-1.5">
        {canGroup && (
          <Button size="sm" onClick={onGroup}>
            <Layers className="size-3.5" />
            Group into a {themeLabel.toLowerCase()}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onClear}>
          Clear
        </Button>
      </div>
    </section>
  );
}

/**
 * The allowance, settable from the board while the session runs (UAT b.vii).
 *
 * A STEPPER, NOT A TEXT FIELD. The number is small and the change is made in
 * front of a room: two taps beats selecting the contents of a box and typing
 * over them, and there is no half-typed state that could be saved by accident.
 *
 * IT SAYS WHOSE NUMBER IT IS. A facilitator who sets 3, sees 3, and is not
 * told whether that is theirs or the methodology's cannot tell a successful
 * save from a silent failure — the same reason the API returns `overridden`.
 * "Default" beside the figure is the methodology's; "Reset" appears only when
 * there is something of their own to clear.
 */
function BudgetControl({
  budget,
}: {
  budget: {
    name: string;
    total: number;
    perCategory: boolean;
    overridden: boolean;
    onSet: (total: number | null) => void;
    busy: boolean;
  };
}) {
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      <span className="label-caps" title={
        budget.perCategory
          ? `Each person's ${budget.name.toLowerCase()} allowance in EACH panel`
          : `Each person's ${budget.name.toLowerCase()} allowance across the whole workshop`
      }>
        {budget.perCategory ? "per panel" : "allowance"}
      </span>
      <div className="inline-flex items-center rounded border border-border">
        <button
          type="button"
          disabled={budget.busy || budget.total <= 1}
          onClick={() => budget.onSet(budget.total - 1)}
          aria-label={`Reduce the ${budget.name.toLowerCase()} allowance`}
          className="px-1.5 py-0.5 text-muted-foreground transition-colors hover:text-foreground disabled:opacity-30"
        >
          <Minus className="size-3" />
        </button>
        <span className="min-w-[1.5rem] text-center font-mono text-[11px] font-semibold tabular-nums">
          {budget.total}
        </span>
        <button
          type="button"
          disabled={budget.busy}
          onClick={() => budget.onSet(budget.total + 1)}
          aria-label={`Raise the ${budget.name.toLowerCase()} allowance`}
          className="px-1.5 py-0.5 text-muted-foreground transition-colors hover:text-foreground disabled:opacity-30"
        >
          <Plus className="size-3" />
        </button>
      </div>
      {budget.overridden ? (
        <button
          type="button"
          disabled={budget.busy}
          onClick={() => budget.onSet(null)}
          title="Put the methodology's own allowance back"
          className="font-mono text-[10px] text-muted-foreground underline-offset-2 hover:underline"
        >
          reset
        </button>
      ) : (
        <span className="font-mono text-[10px] text-muted-foreground" title="This is the methodology's own figure, not one set for this workshop">
          default
        </span>
      )}
    </div>
  );
}

function BoardToolbar({
  view,
  onView,
  categoryCount,
  canReorder,
  canStack,
  themeLabel,
  status,
  present,
  facilitator,
  selecting,
  onSelecting,
  authors,
  clustered,
  onClustered,
  steps,
  budget,
}: {
  view: ViewMode;
  onView: (v: ViewMode) => void;
  categoryCount: number;
  canReorder: boolean;
  canStack: boolean;
  themeLabel: string;
  status: ChannelStatus;
  present: PresentMember[];
  facilitator: boolean;
  /**
   * Selection mode, when the caller may move notes at all. Absent for an
   * observer: a control that selects notes nothing can then be done with is
   * the same silent no-op as a disabled button with no reason beside it.
   */
  selecting?: boolean;
  onSelecting?: (on: boolean) => void;
  /**
   * Clustering by contributor (UAT b.iii). Absent when there is nobody to
   * cluster BY — a wall whose notes are all one person's would offer a toggle
   * that reorders nothing, which is a control that looks broken rather than
   * one that is not needed.
   */
  clustered?: boolean;
  onClustered?: (on: boolean) => void;
  /** Who is which colour (UAT b.iii) — the key to the wall. */
  authors: { id: string; token: string; name: string }[];
  /** The three-step readout, or undefined when this board has no theming. */
  steps?: FlowStep[];
  /**
   * The allowance a facilitator can change mid-session (UAT b.vii), or
   * undefined when there is no budgeted weight to change — in which case no
   * control appears, rather than one that saves nothing.
   */
  budget?: {
    name: string;
    total: number;
    perCategory: boolean;
    overridden: boolean;
    onSet: (total: number | null) => void;
    busy: boolean;
  };
}) {
  return (
    <section
      className="console-panel flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3.5 py-2"
      data-build="live"
    >
      {/* A FLOOR UNDER THE GUIDANCE, OR THE CONTROLS SQUEEZE IT TO A SLIVER.
          `flex-1` on a wrapping row means "take what is left", and this round
          added two more controls to the right-hand side — the colour key and
          the clustering toggle — so what was left was about a quarter of the
          width and three sentences wrapped to five lines. The floor makes the
          row WRAP instead, which is what the wrapping was for: the controls
          drop to their own line and the sentence stays a sentence. Measured
          against the rendered toolbar, not guessed — and kept below the
          content column's width so it can never be the thing that overflows,
          which is the mistake the panel strip's own floor made once. */}
      <p className="order-2 w-full text-[11px] leading-relaxed text-muted-foreground lg:order-none lg:w-auto lg:min-w-[24rem] lg:flex-1">
        {canStack && (
          <>
            Drop a note <strong className="font-medium text-foreground">onto another</strong> to
            group them into a {themeLabel.toLowerCase()}, or{" "}
            <strong className="font-medium text-foreground">drag one out of a group</strong> to
            regroup it
            {canReorder ? ", " : "."}
          </>
        )}
        {canReorder && (
          <>
            {/* LEFT OR RIGHT, matching the axis the drag reads now that the
                notes are tiles in rows. The words and the gesture have to
                agree: instructions that describe the previous layout are
                worse than none, because they are followed. */}
            {canStack ? "or " : "Drop "}on the{" "}
            <strong className="font-medium text-foreground">left or right edge</strong> to reorder.
          </>
        )}
        {!canStack && !canReorder && "Drag a note to another panel to recategorise it."}
        {/* The affordance, not a boundary — the create endpoint has never been
            stage-scoped. It was a line of its own in the status panel. */}
        {facilitator && " You can add to any panel."}
      </p>

      {steps && <FlowSteps steps={steps} />}

      <div className="flex shrink-0 items-center gap-2.5">
        <LiveState status={status} />
        <Presence present={present} />
        <AuthorKey authors={authors} />
      </div>

      {budget && <BudgetControl budget={budget} />}

      {/* SELECT MODE IS THE TOUCH PATH. On a mouse, Ctrl/Cmd-click a note and
          the checkboxes appear by themselves, so this is the way in for a
          tablet — the device a board passed round a table is most likely to
          be on, and the reason the drag was rewritten for pointer events. */}
      {onSelecting && (
        <button
          type="button"
          onClick={() => onSelecting(!selecting)}
          aria-pressed={Boolean(selecting)}
          title={
            selecting
              ? "Stop selecting — tapping a note edits it again"
              : "Select several notes to move or group them together"
          }
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded-sm border border-border px-2 py-1 font-mono text-[10px] uppercase tracking-wider",
            selecting
              ? "bg-elevated text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <CheckSquare className="size-3" />
          Select
        </button>
      )}

      {/* CLUSTER BY CONTRIBUTOR — OFF BY DEFAULT (UAT b.iii).
          A toggle rather than the resting state, because the order it imposes
          would otherwise sit on top of the arrangement a facilitator set by
          hand in front of the room. It writes nothing: turning it off puts
          every note back exactly where they left it. */}
      {onClustered && (
        <button
          type="button"
          onClick={() => onClustered(!clustered)}
          aria-pressed={Boolean(clustered)}
          title={
            clustered
              ? "Back to the wall's own order — the arrangement you set by hand"
              : "Group each person's notes together. Changes only what you see, not the board"
          }
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded-sm border border-border px-2 py-1 font-mono text-[10px] uppercase tracking-wider",
            clustered
              ? "bg-elevated text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <Users className="size-3" />
          By person
        </button>
      )}

      {/* A toggle, not a breakpoint: which reads better depends on how much is
          on the wall, and that changes during a session. */}
      <div
        className="inline-flex shrink-0 overflow-hidden rounded-sm border border-border"
        role="group"
        aria-label="Board layout"
      >
        <button
          type="button"
          onClick={() => onView("grid")}
          aria-pressed={view === "grid"}
          title={`Grid — all ${categoryCount} panels together`}
          className={cn(
            "flex items-center gap-1 px-2 py-1 font-mono text-[10px] uppercase tracking-wider",
            view === "grid"
              ? "bg-elevated text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <Grid2x2 className="size-3" />
          Grid
        </button>
        <button
          type="button"
          onClick={() => onView("columns")}
          aria-pressed={view === "columns"}
          title={`Columns — one column per category`}
          className={cn(
            "flex items-center gap-1 border-l border-border px-2 py-1 font-mono text-[10px] uppercase tracking-wider",
            view === "columns"
              ? "bg-elevated text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <Columns3 className="size-3" />
          Columns
        </button>
      </div>
    </section>
  );
}

/**
 * The stage's assistant, on a ✨ beside the box you type notes into.
 *
 * The panel passed in is the SAME `AiActionPanel` that used to occupy a column
 * of the board, unchanged: the renderer choice by declared `output_kind`, the
 * per-suggestion review, the rate limit and the "only a facilitator or analyst
 * can add these" refusal all keep working, and a methodology that configures a
 * new stage function gets it here without this file knowing. Reusing it rather
 * than writing a composer-sized version is deliberate — a second
 * implementation of the governance rules is a second place for them to drift.
 */
/**
 * One step of the capture → theme → prioritise readout.
 *
 * `reached` is DERIVED FROM THE DATA, never stored. The stage does not hold a
 * phase and nothing is locked: UAT asked for the order to be signposted, and
 * a facilitator running a live room has to be able to go back to capture after
 * a theme suggests something nobody wrote down. A stored phase would also be a
 * new column, a new endpoint, a "who may advance" rule and an audit event —
 * all to enforce an order the room can already see.
 */
type FlowStep = { label: string; detail: string; reached: boolean };

function FlowSteps({ steps }: { steps: FlowStep[] }) {
  // The furthest step with anything in it is the one the room is on. Marked
  // rather than enforced, which is the whole point.
  const current = steps.reduce((acc, s, i) => (s.reached ? i : acc), 0);
  return (
    <ol className="order-3 flex shrink-0 items-center gap-1.5 lg:order-none" aria-label="Stage progress">
      {steps.map((s, i) => (
        <li key={s.label} className="flex items-center gap-1.5">
          {i > 0 && <span aria-hidden="true" className="text-border">—</span>}
          <span
            title={s.detail}
            aria-current={i === current ? "step" : undefined}
            className={cn(
              "flex items-center gap-1 rounded-sm px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider",
              i === current
                ? "bg-foreground/10 text-foreground"
                : s.reached
                  ? "text-muted-foreground"
                  : "text-muted-foreground/60",
            )}
          >
            <span aria-hidden="true">{s.reached ? "●" : "○"}</span>
            {s.label}
            <span className="tabular-nums opacity-70">{s.detail}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}

function AssistButton({
  assist,
  category,
  className,
}: {
  assist: ReactNode;
  category: FactorCategory;
  className?: string;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          title={`Ask the assistant for ${category.name.toLowerCase()} ideas`}
          className={cn(
            "shrink-0 rounded-sm p-0.5 text-muted-foreground transition-colors hover:text-foreground",
            className,
          )}
        >
          <Sparkles className="size-3.5" />
          <span className="sr-only">Ask the assistant for ideas</span>
        </button>
      </PopoverTrigger>
      {/* The panel brings its own border, radius and shadow as a console panel.
          Inside a popover that is a second frame around the first, so its
          chrome is suppressed here rather than made conditional in the panel —
          this is the only place it is embedded. */}
      <PopoverContent
        align="end"
        side="top"
        className="max-h-[70vh] w-[22rem] overflow-y-auto p-0 [&>section]:rounded-none [&>section]:border-0 [&>section]:shadow-none"
      >
        {assist}
      </PopoverContent>
    </Popover>
  );
}

/**
 * Whether the wall is live, in the smallest honest form.
 *
 * It said "Live — notes appear as people add them" in full, which is a sentence
 * about a steady state that is only interesting when it is NOT true. So the
 * healthy case is now an icon with the sentence in its tooltip, and the two
 * degraded cases keep their words: an absent explanation is what makes a board
 * that has silently stopped updating look like a board where nobody is typing.
 */
function LiveState({ status }: { status: ChannelStatus }) {
  if (status === "live") {
    return (
      <span
        className="flex items-center gap-1.5"
        title="Live — notes appear as people add them"
      >
        <Radio className="size-3.5 text-success" />
        <span className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
          Live
        </span>
      </span>
    );
  }
  if (status === "connecting") {
    return (
      <span className="flex items-center gap-1.5">
        <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
        <span className="text-[11px] text-muted-foreground">Connecting…</span>
      </span>
    );
  }
  return (
    <span className="flex items-center gap-1.5">
      <WifiOff className="size-3.5 text-warning" />
      {/* Says what is actually true rather than pretending to be live. */}
      <span className="text-[11px] text-muted-foreground">
        Not live — refreshing every few seconds
      </span>
    </span>
  );
}

/** Who is here NOW, per the presence channel. An absent dot is honest; a grey one is a guess. */
/**
 * THE KEY TO THE AUTHOR COLOURS (UAT b.iii).
 *
 * Swatches, not names: a row of twelve names would be most of the toolbar, and
 * the note itself already carries its author's initials — this answers "whose
 * colour is that?" and the note answers "whose note is this?". The full names
 * are in the tooltip, which is where the first question is actually asked.
 *
 * ABSENT FOR ONE AUTHOR, because a key with a single entry explains nothing:
 * every note on the wall is that colour. Same reasoning as withholding the
 * clustering toggle in that case.
 */
function AuthorKey({ authors }: { authors: { id: string; token: string; name: string }[] }) {
  if (authors.length < 2) return null;
  return (
    <span
      className="flex items-center gap-1"
      title={`Note colours: ${authors.map((a) => a.name).join(", ")}`}
    >
      <span className="label-caps text-[9px] text-muted-foreground">by</span>
      {authors.slice(0, 8).map((a) => (
        <span
          key={a.id}
          aria-label={a.name}
          className="size-2.5 rounded-full border border-border/60"
          style={{ background: `var(${a.token})` }}
        />
      ))}
      {authors.length > 8 && (
        <span className="font-mono text-[10px] text-muted-foreground">+{authors.length - 8}</span>
      )}
    </span>
  );
}

function Presence({ present }: { present: PresentMember[] }) {
  if (present.length === 0) return null;
  return (
    <span
      className="flex items-center gap-1"
      title={`In the room: ${present.map((p) => `${p.name} (${p.role})`).join(", ")}`}
    >
      <span className="flex -space-x-1.5">
        {present.slice(0, 5).map((p) => (
          <span
            key={p.user_id}
            className="grid size-5 place-items-center rounded-full border border-background bg-elevated font-mono text-[9px] font-semibold text-muted-foreground"
          >
            {p.name
              .split(/\s+/)
              .map((w) => w[0])
              .slice(0, 2)
              .join("")
              .toUpperCase()}
          </span>
        ))}
      </span>
      {present.length > 5 && (
        <span className="text-[10px] text-muted-foreground">+{present.length - 5}</span>
      )}
    </span>
  );
}

function Quadrant({
  category,
  view,
  focused,
  blocks,
  count,
  scores,
  canAdd,
  canMove,
  canRestructure,
  tintFor,
  heldBy,
  onHoldChange,
  open,
  locked,
  voteFor,
  voteState,
  assist,
  drag,
  target,
  selected,
  selecting,
  onToggleSelect,
  onDragHandle,
  onAdd,
  onSave,
  onDelete,
  onRemoveFromTheme,
  onRenameTheme,
  themeVoteTotal,
  savingId,
  deletingId,
}: {
  category: FactorCategory;
  view: ViewMode;
  focused: boolean;
  blocks: Block[];
  count: number;
  scores: Map<string, NoteScore>;
  canAdd: boolean;
  canMove: boolean;
  /** May the caller change what a theme is made of? See b.v on ThemeStack. */
  canRestructure: boolean;
  /** One note's colour — its AUTHOR's hue on this board (UAT b.iii). */
  tintFor: (f: Factor) => string;
  /** Who else has a note in hand, if anybody (UAT b.vi). */
  heldBy: (factorId: string) => { name: string } | undefined;
  /** A note reporting its editor opening or closing, so the room can see it. */
  onHoldChange: (factorId: string, held: boolean) => void;
  /** The caller's vote on one note, or null when voting does not apply here. */
  voteFor: (f: Factor) => NoteVote | null;
  /**
   * This panel's own pool, for the "3 of 5 left" line. Absent when the
   * methodology declares no budgeted factor weight the caller may set — in
   * which case no readout is drawn at all, rather than one reading 0 of 0.
   */
  voteState?: { name: string; remaining: number; total: number };
  /**
   * Has the session reached this grid? `src/lib/stages.ts` decides; see the
   * note on `categoryOpen` for why it is derived rather than stored.
   *
   * False greys the panel and takes it out of the drag's hit-testing. It does
   * NOT hide it, and it does not hide the notes either: a grid the room has
   * not opened is usually empty, but if a facilitator has been setting up it
   * is honest to show what is there.
   */
  open: boolean;
  /**
   * Not open AND not this person's to see ahead of the room (UAT 2026-12-06,
   * item 9). Draws a padlock and the word "Locked" in place of the guidance,
   * the notes and the composer. The heading stays.
   *
   * SEPARATE FROM `open` BECAUSE THEY ARE DIFFERENT FACTS. `open` is about the
   * SESSION — has the room got here — and is the same answer for everybody;
   * this is about the PERSON. Folding them into one boolean would have made a
   * facilitator's grey panel unreachable, and that panel is how they see what
   * is in a grid before opening it.
   */
  locked: boolean;
  /** Which notes are picked out for a bulk action. */
  selected: Set<string>;
  /** Selection mode: a tap selects rather than opening the editor. */
  selecting: boolean;
  onToggleSelect: (factorId: string) => void;
  /** The stage's assistant, offered from this panel's composer. */
  assist?: ReactNode;
  /**
   * A theme's aggregated vote, or null when the methodology's factor weight is
   * not summable. Passed down rather than computed here for the same reason
   * `assist` is: the weight definitions belong to the board, and a panel that
   * found its own would be a second place for the shape rule to drift.
   */
  themeVoteTotal: (members: Factor[]) => { value: number; name: string } | null;
  drag: { factorId: string; categoryKey: string } | null;
  target: DropTarget | null;
  onDragHandle: (f: Factor, e: React.PointerEvent, el: HTMLElement) => void;
  onAdd: (title: string) => void;
  onSave: (id: string, input: { title: string; description: string }) => void;
  onDelete: (id: string) => void;
  onRemoveFromTheme: (themeId: string, factorId: string) => void;
  /** Renames a theme from the board itself (UAT a.vii). */
  onRenameTheme: (themeId: string, title: string) => void;
  savingId: string | null;
  deletingId: string | null;
}) {
  const [draft, setDraft] = useState("");
  const tint = `var(--${category.color_token})`;

  // "Dropping anywhere in this panel" — the whole-panel highlight. Only shown
  // for a drop that would actually land here.
  const panelIsTarget =
    drag !== null && target !== null && target.categoryKey === category.key;
  const wholePanel = panelIsTarget && target.kind === "panel";

  return (
    <section
      // NOT A DROP TARGET UNTIL THE ROOM REACHES IT. The attribute is what
      // `useBoardDrag` hit-tests on, so withholding it is the whole of the
      // rule — no second condition to keep in step inside the hook, and a
      // drag over this panel falls through exactly as it does over the header.
      {...(open ? { "data-panel-category": category.key } : {})}
      data-panel-open={open ? "true" : "false"}
      data-panel-locked={locked ? "true" : undefined}
      aria-disabled={open ? undefined : true}
      className={cn(
        "console-panel flex flex-col transition-[box-shadow,border-color] duration-150",
        // GREYED, NOT HIDDEN — see the prop's note. `pointer-events-none` on
        // the CONTENT rather than the section, further down, so the panel can
        // still be read and its heading still says which category it is.
        //
        // A LOCKED PANEL IS NOT DIMMED AS WELL (item 9). Two signals for one
        // state reads as two problems, and the padlock is the clearer of them;
        // dimming a panel whose whole content is the word "Locked" only makes
        // that word harder to read.
        !open && !locked && "opacity-50",
        // SCROLLS INSIDE ITSELF, so every panel stays on screen however much
        // is on the wall. The height is capped rather than fixed: a panel with
        // three notes does not reserve space for thirty.
        //
        // THE STRIP FILLS THE WIDTH IT IS GIVEN (2026-11-07). This was a fixed
        // `w-[19rem]`, so four panels came to ~1252px and stopped there: on any
        // display wider than that the wall was visibly narrower than the header
        // panel above it, with dead space to its right. `flex-1` lets them
        // share whatever the column has.
        //
        // THE FLOOR HAD TO COME DOWN WITH IT, and keeping 19rem was the first
        // version's mistake — measured, not guessed. 4 × 19rem plus three gaps
        // is 1252px, and the content column at a 1440 viewport is 1192: a floor
        // ABOVE the available width can never be grown out of, so the panels
        // stayed 304px wide and simply overflowed into this strip's own scroll.
        // The whole change would have done nothing, while reading as done.
        // 15rem is the real floor — the width at which a panel still holds two
        // 7.5rem notes side by side once its padding is taken off — so four
        // panels fit at 1192 and grow from there, and nine PESTLE categories
        // still overflow into the sideways scroll, which is what that is for.
        //
        // This is the opposite call to a NOTE, which must not grow with its
        // container, and for the opposite reason: a post-it has a real size,
        // and a panel is the space a post-it goes on.
        view === "columns" ? "min-w-[15rem] flex-1" : "",
        wholePanel && "shadow-lg",
      )}
      style={{
        borderColor: focused || panelIsTarget ? tint : undefined,
        ...(focused ? { boxShadow: `inset 0 2px 0 0 ${tint}` } : {}),
        ...(wholePanel ? { background: `color-mix(in srgb, ${tint} 7%, var(--card))` } : {}),
      }}
      aria-label={category.name}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex items-center gap-2">
          <span
            className="inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider"
            style={{ borderColor: tint, color: tint }}
          >
            {category.name}
          </span>
          {focused && (
            <span className="font-mono text-[9px] uppercase tracking-wider text-muted-foreground">
              this stage
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {/* THE COUNT GOES WITH THE CONTENTS (item 9). "Locked · 5" would
              tell a participant how many notes are behind the padlock, which
              is the content being withheld, reported as a number instead. */}
          {/* An observer or an executive viewer gets no composer, so without
              this the assistant would have vanished for them when it moved
              into the composer — a silent loss rather than a decision. */}
          {assist && !canAdd && <AssistButton assist={assist} category={category} />}
          {/* THE PADLOCK, WITHOUT THE WORD. The body below says "Locked"; a
              header chip saying it too drew "WeaknessLockedLocked", which a
              probe caught by printing the panel's own text. The icon's job
              here is to replace the COUNT — the count is the content being
              withheld, reported as a number. */}
          {locked ? (
            <Lock className="size-3 text-muted-foreground" aria-hidden="true" />
          ) : (
            <span className="font-mono text-[10px] tabular-nums text-muted-foreground">{count}</span>
          )}
        </div>
      </div>

      {/* LOCKED: THE PADLOCK AND THE WORD, AND NOTHING ELSE (UAT 2026-12-06,
          item 9).

          ONE CONDITION WITHHOLDS THE WHOLE OF A GRID'S CONTENTS. The guidance,
          the status banner, the notes, the votes-left line and the composer are
          all below this point, and they are wrapped in a single `!locked`
          rather than each carrying its own test — so the next control added to
          this panel is withheld too, by construction. Five separate `&&
          !locked`s would be five chances to forget the fifth, which is the
          "rendered and wired to nothing" shape from the other side.

          THE HEADING ABOVE STAYS. A methodology's shape is not a secret, and
          "Weaknesses, Locked" is the same signpost the three-step readout is —
          it says what is coming without inviting work ahead of the room. */}
      {locked && (
        <div className="flex min-h-[7rem] flex-1 flex-col items-center justify-center gap-1.5 px-3 py-6 text-center">
          <Lock className="size-5 text-muted-foreground" />
          <p className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
            Locked
          </p>
          {/* WHY, NOT JUST THAT. A padlock on its own reads as "you are not
              allowed", which is not what this is: nothing is being withheld
              from them personally, the room simply has not got here. The same
              argument as saying "time up" in words beside the red clock. */}
          <p className="text-xs leading-snug text-muted-foreground">
            Opens when the facilitator closes the stage before it.
          </p>
        </div>
      )}

      {!locked && (
      <>
      {/* EVERY PANEL CARRIES ITS OWN GUIDANCE (2026-11-07).
          It was gated on `focused`, so on stage 1 only Strengths said what it
          was for and the other three were four coloured boxes — yet a
          facilitator may add to any of them, and anybody may drag a note into
          one. A panel you can write in that does not say what belongs in it is
          the thing the methodology-first principle exists to prevent, and this
          text is per-CATEGORY config, not per-stage: it is as true in the
          Threats panel on stage 1 as it is on stage 4.
          It also made the four panels different heights, which is what pushed
          the composers out of line — see `mt-auto` below for the half of that
          fix which does not depend on the text being the same length. */}
      {/* WHY IT IS GREY, SAID IN WORDS, AT THE TOP.
          A dimmed panel on its own is ambiguous — it reads as "loading", or
          "broken", or "you are not allowed" — and a participant who cannot
          tell which of those it is has nothing to do about any of them.

          IT IS A BANNER, NOT AN EMPTY STATE, and the first version had it as
          the latter: the sentence sat where "Nothing here yet" goes, so on a
          panel that already held notes it printed "the room has not reached
          Weakness yet" UNDERNEATH three visible Weakness notes. Found by
          looking at the screenshot, not by any check — the same way the
          interleaved ranking and the colliding epic names were. The status of
          the panel belongs above its contents, where the guidance already is. */}
      {!open && (
        <p className="shrink-0 border-b border-border/60 px-3 py-2 text-xs leading-snug text-muted-foreground">
          The room has not reached {category.name} yet — it opens when the
          facilitator closes the stage before it.
        </p>
      )}

      {category.guidance_text && (
        <p className="shrink-0 border-b border-border/60 px-3 py-2 text-xs leading-snug text-muted-foreground">
          {category.guidance_text}
        </p>
      )}

      <div className="flex min-h-0 flex-1 flex-col">
        {/* A WALL OF POST-ITS, NOT A LIST OF ROWS. This was `space-y-2`, one
            note per row at the full width of the panel — which is why a note
            read as a wide rectangle while the notes inside a theme (laid out
            two-up, below) read as squares. Several small squares to a row is
            both the physical thing being modelled and what keeps a note's
            size independent of how wide its panel happens to be: `auto-fill`
            puts four across a grid-view panel and two across a narrower
            column-view one, at much the same size either way. */}
        <div
          className="grid min-h-32 max-h-[26rem] flex-1 content-start gap-2 overflow-y-auto overscroll-contain p-3"
          style={{ gridTemplateColumns: NOTE_TRACK }}
        >
          {blocks.map((block) =>
            block.kind === "note" ? (
              <StickyNote
                key={block.factor.id}
                factor={block.factor}
                category={category}
                authorTint={tintFor(block.factor)}
                heldBy={heldBy(block.factor.id)}
                onHoldChange={onHoldChange}
                canEdit={canMove}
                canMove={canMove}
                score={scores.get(block.factor.id) ?? null}
                vote={voteFor(block.factor)}
                selected={selected.has(block.factor.id)}
                selectable={selecting}
                onToggleSelect={canMove ? () => onToggleSelect(block.factor.id) : undefined}
                // EVERY NOTE THE DRAG CARRIES SHOWS AS LIFTED, not just the
                // one under the pointer. Dragging eight and watching one fade
                // reads as the other seven having been left behind.
                isDragging={
                  drag?.factorId === block.factor.id ||
                  (drag !== null &&
                    selected.has(block.factor.id) &&
                    selected.has(drag.factorId) &&
                    selected.size > 1)
                }
                insertBefore={
                  target?.kind === "before" && target.factorId === block.factor.id
                }
                insertAfter={target?.kind === "after" && target.factorId === block.factor.id}
                isStackTarget={
                  target?.kind === "stack" && target.factorId === block.factor.id
                }
                onSave={(input) => onSave(block.factor.id, input)}
                onDelete={() => onDelete(block.factor.id)}
                onDragHandle={
                  canMove ? (e, el) => onDragHandle(block.factor, e, el) : undefined
                }
                isSaving={savingId === block.factor.id}
                isDeleting={deletingId === block.factor.id}
              />
            ) : (
              // A theme is a GROUP, so it takes a row of its own rather than
              // sitting in the flow as though it were one more note.
              <div key={block.theme.id} className="col-span-full">
                <ThemeStack
                  theme={block.theme}
                  factors={block.factors}
                  category={category}
                  scores={scores}
                  canEdit={canMove}
                  // TAKING A NOTE OUT OF A THEME IS EDITING THE THEME, not
                  // moving a note (UAT b.v). A participant may still edit and
                  // move notes; they may no longer change what a theme is made
                  // of, so this reads the theme rule and `canEdit` above goes
                  // on reading the note rule. Two different questions.
                  canMove={canRestructure}
                  tintFor={tintFor}
                  heldBy={heldBy}
                  onHoldChange={onHoldChange}
                  voteFor={voteFor}
                  isTarget={target?.kind === "theme" && target.themeId === block.theme.id}
                  draggingId={drag?.factorId ?? null}
                  carriedIds={
                    drag !== null && selected.has(drag.factorId) && selected.size > 1
                      ? selected
                      : EMPTY_IDS
                  }
                  selected={selected}
                  selecting={selecting}
                  onToggleSelect={onToggleSelect}
                  onDragHandle={onDragHandle}
                  onSave={onSave}
                  onRemove={(factorId) => onRemoveFromTheme(block.theme.id, factorId)}
                  onRename={onRenameTheme}
                  voteTotal={themeVoteTotal(block.factors)}
                  savingId={savingId}
                />
              </div>
            ),
          )}

          {blocks.length === 0 && !canAdd && (
            <p className="col-span-full text-xs text-muted-foreground">Nothing here yet.</p>
          )}
        </div>

        {/* THE FOOT OF THE PANEL, PINNED THERE.
            `mt-auto` takes the leftover space in this column, so "Add a note…"
            sits on the panel's bottom edge rather than wherever the content
            above happens to end. Both views lay the panels out with the default
            `stretch`, so every panel in a row is already the same height — and
            that is what makes this enough: the composers line up whatever the
            guidance text's length, however many notes are on the wall, and in
            grid view and column view alike. Measuring or clamping the guidance
            to equalise the heights would have been the same answer reached the
            fragile way.
            The keyboard move-select is INSIDE this group and above the form,
            because it renders only when there is something to move: below the
            form it would have shifted the composer by its own height in
            whichever panels had notes, which is the misalignment again from a
            second cause. */}
        <div className="mt-auto shrink-0">
          {/* WHAT YOU HAVE LEFT IN THIS PANEL — shown, never enforced.
              "Must use all their votes" was asked for and is deliberately not
              a gate: a participant who steps out must not trap the room, and
              auto-spreading what they did not spend would invent opinions
              that then feed the TOWS top three. So this is a count, and the
              room can see who has finished without anybody being held up. */}
          {open && voteState && voteState.total > 0 && (
            <p className="border-t border-border/60 px-3 py-1.5 font-mono text-[10px] text-muted-foreground">
              {voteState.remaining} of {voteState.total} {voteState.name.toLowerCase()} left
              {voteState.remaining === 0 && " — you have finished this panel"}
            </p>
          )}
          {/* THE "MOVE A NOTE TO…" SELECT IS GONE (UAT 2026-12-06, item 1).
              It was the keyboard equivalent of dragging a note between
              panels, and the user asked for it removed: the drag now does
              the job, and on a wall of a hundred notes the select listed
              every note against every other category — notes × categories
              options, which is not a control anybody reads.

              THE ACCESSIBILITY LOSS IS REAL AND IS FLAGGED, NOT HIDDEN.
              Recategorising is now pointer-only; there is no keyboard route
              into another panel. That is the user's call, taken explicitly.
              If it comes back it should come back as a per-NOTE control
              (a menu on the note being moved, listing categories only), not
              as a per-panel list of every pairing. */}
          {canAdd && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const t = draft.trim();
              if (!t) return;
              onAdd(t);
              setDraft("");
            }}
            className="border-t border-border/60 p-3"
          >
            <label className="sr-only" htmlFor={`add-${category.key}`}>
              Add a note to {category.name}
            </label>
            <div
              className="flex items-start gap-1.5 rounded-sm border border-dashed p-2"
              style={{ borderColor: `color-mix(in srgb, ${tint} 40%, transparent)` }}
            >
              <Plus className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
              <textarea
                id={`add-${category.key}`}
                value={draft}
                rows={1}
                maxLength={MAX_FACTOR_TITLE}
                placeholder="Add a note…"
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    e.currentTarget.form?.requestSubmit();
                  }
                }}
                className="max-h-24 w-full resize-none bg-transparent text-sm leading-snug outline-none placeholder:text-muted-foreground"
              />
              {/* THE ASSISTANT, WHERE THE TYPING HAPPENS.
                  It was a 340px column beside the board — permanent, and
                  nowhere near the box you are stuck in front of. Here it is
                  one button, open only while wanted. `type="button"` matters:
                  it sits inside the add-a-note form, and the default would
                  submit it. */}
              {assist && <AssistButton assist={assist} category={category} className="mt-0.5" />}
            </div>
          </form>
          )}
        </div>
      </div>
      </>
      )}
    </section>
  );
}

/**
 * A theme on the wall: a named group of notes, drawn as a stack.
 *
 * It is a REAL object — a `synthesis` row with `synthesis_factors` citations —
 * so it appears on the Synthesis stage, in the report and in the traceability
 * chain, and it carries the same governance as a theme made there. Grouping
 * notes during capture is analytical work, and work that evaporates at the
 * next stage is work the room did for nothing.
 */
function ThemeStack({
  theme,
  factors,
  category,
  scores,
  tintFor,
  heldBy,
  onHoldChange,
  voteFor,
  canEdit,
  canMove,
  isTarget,
  draggingId,
  carriedIds,
  selected,
  selecting,
  onToggleSelect,
  onDragHandle,
  onSave,
  onRemove,
  onRename,
  voteTotal,
  savingId,
}: {
  theme: WorkObject;
  factors: Factor[];
  category: FactorCategory;
  scores: Map<string, NoteScore>;
  /** One note's colour — its author's hue, the same as outside the stack. */
  tintFor: (f: Factor) => string;
  /** The same lock rules as outside the stack — see StickyNote's `heldBy`. */
  heldBy: (factorId: string) => { name: string } | undefined;
  onHoldChange: (factorId: string, held: boolean) => void;
  /** Same control as on a loose note: being in a theme does not change the vote. */
  voteFor: (f: Factor) => NoteVote | null;
  canEdit: boolean;
  /**
   * The sum of this theme's notes' votes — its priority (item 8). Null when
   * the methodology's factor weight cannot meaningfully be added up, in which
   * case the header falls back to the note count.
   */
  voteTotal: { value: number; name: string } | null;
  /** Whether a note can be lifted back OUT of this stack. */
  canMove: boolean;
  isTarget: boolean;
  draggingId: string | null;
  /** Every note the current drag is carrying, so all of them read as lifted. */
  carriedIds: ReadonlySet<string>;
  selected: Set<string>;
  selecting: boolean;
  onToggleSelect: (factorId: string) => void;
  onDragHandle: (f: Factor, e: React.PointerEvent, el: HTMLElement) => void;
  onSave: (id: string, input: { title: string; description: string }) => void;
  onRemove: (factorId: string) => void;
  /** Renames the theme itself (UAT a.vii). */
  onRename: (themeId: string, title: string) => void;
  savingId: string | null;
}) {
  const tint = `var(--${category.color_token})`;
  const withdrawn = theme.state === "archived";

  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(theme.title ?? "");
  function commitRename() {
    setRenaming(false);
    const next = draft.trim();
    // AN EMPTY NAME IS A CANCEL, not a rename to nothing. A theme's title is
    // its claim about the notes it groups and the column is NOT NULL, so the
    // server would refuse it — the board declines to send a request it knows
    // the answer to and puts the old name back.
    if (!next || next === (theme.title ?? "")) {
      setDraft(theme.title ?? "");
      return;
    }
    onRename(theme.id, next);
  }

  return (
    <div
      data-theme-id={theme.id}
      data-theme-category={category.key}
      className={cn(
        "rounded-sm border-2 border-dashed p-2 transition-[border-color,background] duration-150",
      )}
      style={{
        borderColor: isTarget ? tint : `color-mix(in srgb, ${tint} 40%, transparent)`,
        background: isTarget
          ? `color-mix(in srgb, ${tint} 10%, var(--card))`
          : "color-mix(in srgb, var(--muted) 30%, transparent)",
      }}
    >
      <div className="mb-2 flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-1.5">
          <Layers className="mt-0.5 size-3 shrink-0" style={{ color: tint }} />
          {/* RENAMING A THEME, WHERE THE THEME IS (UAT a.vii).
              It was only possible on the Synthesis stage, so a facilitator who
              named a stack badly in the middle of a session had to leave the
              board to fix a word. The name IS the theme's claim about its
              notes, so it belongs beside them.
              Click-to-edit, the same gesture a note uses, for the same reason:
              there is nothing else a title could usefully do when pressed.
              Gated on `canMove`, which ThemeStack is handed as the
              may-restructure answer — renaming a theme is changing the theme,
              which is the rule b.v moved. */}
          {renaming ? (
            <input
              autoFocus
              value={draft}
              maxLength={MAX_OBJECT_TITLE}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commitRename}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitRename();
                }
                if (e.key === "Escape") {
                  setDraft(theme.title ?? "");
                  setRenaming(false);
                }
              }}
              aria-label="Rename this theme"
              className="min-w-0 flex-1 bg-transparent text-xs font-semibold leading-snug outline-none"
            />
          ) : canMove && !withdrawn ? (
            <button
              type="button"
              onClick={() => {
                setDraft(theme.title ?? "");
                setRenaming(true);
              }}
              title="Rename this theme"
              className="min-w-0 break-words text-left text-xs font-semibold leading-snug hover:underline"
            >
              {theme.title ?? "(untitled theme)"}
            </button>
          ) : (
            <span className="min-w-0 break-words text-xs font-semibold leading-snug">
              {theme.title ?? "(untitled theme)"}
            </span>
          )}
        </div>
        {/* THE THEME'S PRIORITY IS THE SUM OF ITS NOTES' VOTES (item 5).
            It used to be the note count, so the biggest pile outranked the
            one the room had actually voted for — and on a wall where this is
            the only figure a theme carries, that is the number somebody reads
            off the screen and acts on.
            THE NOTE COUNT IS STILL THERE, as the second of the two numbers:
            "8 from 3 notes" is a different finding from "8 from 1". It cannot
            be the voter count, which is what a NOTE reports — summing per-note
            voters would count one person once per note they voted on. */}
        <span
          className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground"
          title={voteTotal === null
            ? `${factors.length} ${factors.length === 1 ? "note" : "notes"}`
            : `${voteTotal.name}: ${voteTotal.value} across ${factors.length} ${
                factors.length === 1 ? "note" : "notes"
              }`}
        >
          {voteTotal === null ? (
            factors.length
          ) : (
            <>
              <ThumbsUp className="mr-0.5 inline size-2.5 align-[-1px]" />
              <span className="font-semibold text-foreground">{voteTotal.value}</span>
              <span className="ml-1">· {factors.length}</span>
            </>
          )}
        </span>
      </div>

      {/* THE SAME TRACK SIZE AS THE WALL OUTSIDE. `grid-cols-2` made a note
          inside a theme bigger than a note beside it — the theme spans the
          full panel, so two columns of it are wider than a loose tile — and a
          note that changes size when it joins a group reads as a different
          kind of object. It is the same note. */}
      <div
        className="grid gap-2"
        style={{ gridTemplateColumns: NOTE_TRACK }}
      >
        {factors.map((f) => (
          // `group` IS LOAD-BEARING. The × below is revealed by
          // `group-hover`, and without a `group` ancestor here that variant
          // matched nothing — so the only way out of a theme appeared on
          // keyboard focus and never on hover. A note could be put into a
          // theme and, with a mouse, not taken out again.
          <div key={f.id} className="group relative">
            <StickyNote
              factor={f}
              category={category}
              authorTint={tintFor(f)}
              heldBy={heldBy(f.id)}
              onHoldChange={onHoldChange}
              canEdit={canEdit}
              // A NOTE IN A THEME CAN BE LIFTED OUT. It used to be fixed in
              // place, on the reasoning that its position belongs to its
              // theme — true of REORDERING, and wrong about regrouping: the
              // physical gesture for "this belongs with that one instead" is
              // to peel the note off the pile and put it on another, and the
              // × was the only alternative offered (see above for why even
              // that was invisible).
              canMove={canMove}
              themed
              isDragging={draggingId === f.id || carriedIds.has(f.id)}
              score={scores.get(f.id) ?? null}
              vote={voteFor(f)}
              selected={selected.has(f.id)}
              selectable={selecting}
              onToggleSelect={canMove ? () => onToggleSelect(f.id) : undefined}
              // THE REAL SAVE. This was a no-op with a comment pointing at a
              // card that does not exist here, so clicking a note inside a
              // theme opened an editor and threw away whatever was typed. A
              // note is the same note in a group; fixing a typo in one should
              // not require taking it out first.
              onSave={(input) => onSave(f.id, input)}
              // No bin inside a stack: removal here means leaving the theme,
              // which is the × below. Deleting the note outright is done on
              // the wall, where its consequences for the theme are visible.
              onDragHandle={canMove ? (e, el) => onDragHandle(f, e, el) : undefined}
              isSaving={savingId === f.id}
            />
            {canEdit && !withdrawn && (
              <button
                type="button"
                onClick={() => onRemove(f.id)}
                title={`Take "${f.title}" out of this theme`}
                aria-label={`Remove ${f.title} from the theme`}
                className="absolute -right-1 -top-1 grid size-4 place-items-center rounded-full border border-border bg-background text-muted-foreground opacity-0 transition-opacity hover:text-destructive focus-visible:opacity-100 group-hover:opacity-100"
              >
                <X className="size-2.5" />
              </button>
            )}
          </div>
        ))}
      </div>

      {isTarget && (
        <p className="mt-2 font-mono text-[10px] uppercase tracking-wider" style={{ color: tint }}>
          Add to this theme
        </p>
      )}
    </div>
  );
}

/**
 * The note while it is in hand.
 *
 * It says what the drop will DO, on the thing being dragged, where the eye
 * already is. A panel-level highlight alone leaves the person guessing between
 * "this will join that note" and "this will move category" — which are
 * different enough that guessing is not acceptable in front of a room.
 */
function GhostNote({
  factor,
  category,
  target,
  themeLabel,
  fromTheme,
  carrying,
}: {
  factor: Factor;
  category: FactorCategory | undefined;
  target: DropTarget | null;
  themeLabel: string;
  /** True when the note was lifted out of a stack: every intent changes. */
  fromTheme: boolean;
  /** How many notes this drag is carrying, including the one drawn. */
  carrying: number;
}) {
  const label = themeLabel.toLowerCase();
  const tint = category ? `var(--${category.color_token})` : "var(--border)";
  const intent =
    target === null
      ? "Release to leave it where it is"
      : target.kind === "stack"
        ? fromTheme
          ? `Out of this ${label}, into a new one with that note`
          : `New ${label} with that note`
        : target.kind === "theme"
          ? fromTheme
            ? `Move to that ${label}`
            : `Add to that ${label}`
          : target.kind === "panel"
            ? target.categoryKey === factor.category_key
              ? "Move to the end"
              : fromTheme
                ? `Out of this ${label} and over here`
                : "Move here"
            : "Reorder";

  return (
    <div className="relative size-full">
      <div
        className="size-full overflow-hidden rounded-sm border p-2.5 text-sm leading-snug shadow-2xl"
        style={{
          background: `color-mix(in srgb, ${tint} 18%, var(--card))`,
          borderColor: tint,
        }}
      >
        <span className="line-clamp-6">{factor.title}</span>
      </div>
      {/* WHAT IS IN HAND, WHEN IT IS MORE THAN ONE NOTE. The ghost is a single
          tile, so dragging eight and seeing one is the gesture failing to
          report itself — and the eight fade out behind it, which without this
          reads as seven notes having vanished. The count sits on the corner
          like the edge of a stack of paper. */}
      {carrying > 1 && (
        <span
          className="absolute -right-2 -top-2 grid min-w-5 place-items-center rounded-full px-1 py-0.5 font-mono text-[10px] font-semibold text-background shadow"
          style={{ background: tint }}
        >
          {carrying}
        </span>
      )}
      <span
        className="absolute -bottom-6 left-0 whitespace-nowrap rounded-sm px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-background"
        style={{ background: tint }}
      >
        {intent}
      </span>
    </div>
  );
}

/**
 * Naming a theme the moment it is created.
 *
 * The name is not a formality: "these two notes are the same thing" is a claim
 * and the title is the claim. An untitled pile is what a whiteboard produces;
 * a named theme is what the next stage can work with.
 */
function ThemeTitlePrompt({
  label,
  notes,
  busy,
  onCancel,
  onCreate,
}: {
  label: string;
  notes: string[];
  busy: boolean;
  onCancel: () => void;
  onCreate: (title: string) => void;
}) {
  const [title, setTitle] = useState("");
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    ref.current?.focus();
  }, []);

  return (
    <div
      className="fixed inset-0 z-[70] grid place-items-center bg-background/70 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={`Name this ${label.toLowerCase()}`}
      onKeyDown={(e) => {
        if (e.key === "Escape") onCancel();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const t = title.trim();
          if (t) onCreate(t);
        }}
        className="console-panel w-full max-w-md space-y-3 p-4"
      >
        <div>
          <h2 className="font-display text-sm font-semibold">Name this {label.toLowerCase()}</h2>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            What do these notes have in common? The name is what the Synthesis stage, the report
            and the traceability chain will carry.
          </p>
        </div>

        <ul className="space-y-1 rounded-sm border border-border bg-elevated/40 p-2">
          {notes.map((n, i) => (
            <li key={i} className="text-xs leading-snug text-muted-foreground">
              · {n}
            </li>
          ))}
        </ul>

        <input
          ref={ref}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={MAX_OBJECT_TITLE}
          placeholder={`${label} name…`}
          aria-label={`${label} name`}
          className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm outline-none focus-visible:border-primary"
        />

        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={busy || !title.trim()}>
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Layers className="size-3.5" />}
            Create {label.toLowerCase()}
          </Button>
        </div>
      </form>
    </div>
  );
}
