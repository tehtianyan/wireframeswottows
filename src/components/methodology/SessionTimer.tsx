import { useEffect, useRef, useState } from "react";
import { Timer as TimerIcon, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { useWorkshopPresenceContext } from "@/lib/workshop-presence";

/**
 * THE SESSION TIMER — A COUNTDOWN THE WHOLE ROOM SEES (UAT a.iii).
 *
 * "A countdown the facilitator sets and starts, visible to every participant
 * live."
 *
 * IT IS VISUAL ONLY, and that is a decision rather than a shortcut. At zero it
 * turns red and stops; it closes no stage, submits nothing and refuses nothing.
 * An exercise cut off mid-sentence loses whatever somebody was typing, and a
 * facilitator deciding "that's time" is a judgement a clock should not make for
 * them. The timer tells the room how long is left; the facilitator decides what
 * that means.
 *
 * NOTHING IS STORED. It rides the presence channel the roster already uses, as
 * an END TIME — see `PresentMember.timer` for why an absolute instant and not a
 * remaining count, and why presence rather than a broadcast or a table. The
 * consequence worth stating: the timer belongs to the facilitator's session, so
 * if they close the tab it stops. For a clock that decides nothing and is reset
 * every exercise, that is the right lifetime — and it is the same property that
 * makes a note's lock release itself.
 *
 * ---------------------------------------------------------------------------
 * IT IS TWO COMPONENTS, AND THAT SPLIT *IS* THE FIX (UAT 2026-12-06, item 2).
 *
 * "The Timer should appear in the top middle bar in big noticeable numbers for
 * the Participants. For the Facilitators, the Timer should be easily set to a
 * custom time in minutes and seconds instead of the limited choices."
 *
 * The clock and the control were one element in the header's right-hand group,
 * at `text-[11px]`, between the Participants drawer and Mark complete — which
 * is the right place for a BUTTON and the wrong place for the one number a room
 * reads off a projector from the back wall. They are different things with
 * different audiences, so:
 *
 *  - `SessionTimerDisplay` is the countdown everybody sees, centred in the
 *    stage header at a size that survives a projector.
 *  - `SessionTimerControl` is the facilitator's setter, which stays in the
 *    control group with the other controls.
 *
 * ONE SOURCE, TWO SURFACES: both read the same presence value, so they cannot
 * disagree about whether a countdown is running — the failure that would follow
 * from giving each its own copy of the state.
 */

/** The presets a facilitator reaches for, in minutes. */
const PRESETS = [3, 5, 10, 15];

/** Sane bounds for a typed time. A workshop exercise is not three hours. */
const MAX_MINUTES = 180;

function remaining(endsAt: string): number {
  return Math.max(0, Math.round((new Date(endsAt).getTime() - Date.now()) / 1000));
}

function mmss(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/**
 * The live remainder, recomputed every second and stopping at zero.
 *
 * ONE INTERVAL, AND IT STOPS AT ZERO. A tick that goes on firing after the
 * countdown ends is a wasted render a second for the rest of the session, and
 * on this screen that competes with a drag.
 */
function useRemaining(endsAt: string | null): number | null {
  const [left, setLeft] = useState<number | null>(null);
  const interval = useRef<number | null>(null);
  useEffect(() => {
    if (interval.current !== null) {
      window.clearInterval(interval.current);
      interval.current = null;
    }
    if (!endsAt) {
      setLeft(null);
      return;
    }
    const tick = () => {
      const r = remaining(endsAt);
      setLeft(r);
      if (r === 0 && interval.current !== null) {
        window.clearInterval(interval.current);
        interval.current = null;
      }
    };
    tick();
    interval.current = window.setInterval(tick, 1000);
    return () => {
      if (interval.current !== null) window.clearInterval(interval.current);
      interval.current = null;
    };
  }, [endsAt]);
  return left;
}

/**
 * THE COUNTDOWN, FOR THE ROOM. Absent when nothing is running — for everybody,
 * including the facilitator: an idle clock reading 0:00 in the middle of the
 * header would be a permanent fixture saying nothing, and the facilitator's
 * control already says a timer can be started.
 */
export function SessionTimerDisplay({ canControl }: { canControl: boolean }) {
  const { timer, setTimer } = useWorkshopPresenceContext();
  const left = useRemaining(timer?.endsAt ?? null);
  if (!timer) return null;
  const done = left === 0;

  return (
    <span
      data-session-timer
      data-expired={done ? "true" : undefined}
      className={cn(
        "inline-flex items-center gap-2 rounded-lg border px-3 py-1.5",
        done ? "border-destructive text-destructive" : "border-border text-foreground",
      )}
      // AT ZERO IT SAYS SO IN WORDS AS WELL AS IN RED. Colour alone carries
      // the one state in this product where somebody is expected to act
      // immediately, and a red "0:00" on a projector at the back of a room is
      // not a lot to go on.
      title={
        done
          ? `Time is up — started by ${timer.by}. It stops here; nothing is closed automatically.`
          : `Countdown started by ${timer.by}`
      }
      role={done ? "status" : undefined}
      aria-live={done ? "polite" : undefined}
    >
      <TimerIcon className={cn("shrink-0", done ? "size-5" : "size-5")} />
      {/* BIG, AND TABULAR, so the digits do not shuffle sideways every second
          — which at this size is the difference between a clock and a
          distraction. `text-4xl` on a projector at the back of a room is about
          the smallest that reads; it steps down on a phone, where nobody is
          more than a foot away. */}
      <span className="font-mono text-3xl font-semibold leading-none tabular-nums md:text-4xl">
        {done ? "0:00" : mmss(left ?? remaining(timer.endsAt))}
      </span>
      {done && (
        <span className="font-mono text-[10px] uppercase tracking-wider">time up</span>
      )}
      {canControl && (
        <button
          type="button"
          onClick={() => setTimer(null)}
          aria-label="Clear the countdown"
          title="Clear the countdown"
          className="shrink-0 text-muted-foreground hover:text-foreground"
        >
          <X className="size-4" />
        </button>
      )}
    </span>
  );
}

/**
 * THE FACILITATOR'S SETTER. Presets for the common case and a typed
 * minutes-and-seconds field for everything else, which is what item 2 asked
 * for: "easily set to a custom time in minutes and seconds instead of the
 * limited choices". Both, not one or the other — four presets covered most of
 * what a room needs and could not express 90 seconds at all.
 */
export function SessionTimerControl({ canControl }: { canControl: boolean }) {
  const { timer, setTimer, status } = useWorkshopPresenceContext();
  const [picking, setPicking] = useState(false);
  const [mins, setMins] = useState("5");
  const [secs, setSecs] = useState("00");

  if (!canControl) return null;

  // NO SOCKET MEANS NO TIMER CONTROL, and it says so rather than offering a
  // button that would announce into nothing.
  if (status !== "live" && !timer) {
    return (
      <span
        className="inline-flex shrink-0 items-center gap-1 rounded border border-dashed border-border px-2 py-1 font-mono text-[10px] text-muted-foreground"
        title="The live connection is down, so a countdown would not reach the room"
      >
        <TimerIcon className="size-3" />
        timer offline
      </span>
    );
  }

  const typedSeconds =
    Math.min(MAX_MINUTES, Math.max(0, Number.parseInt(mins, 10) || 0)) * 60 +
    Math.min(59, Math.max(0, Number.parseInt(secs, 10) || 0));

  function start(seconds: number) {
    if (seconds <= 0) return;
    setTimer(new Date(Date.now() + seconds * 1000).toISOString());
    setPicking(false);
  }

  return (
    <span className="relative inline-flex shrink-0">
      <button
        type="button"
        onClick={() => setPicking((v) => !v)}
        aria-expanded={picking}
        title={timer
          ? "Replace the running countdown with a new one"
          : "Start a countdown everybody in the workshop can see"}
        className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 font-mono text-[10px] uppercase tracking-wider text-muted-foreground hover:text-foreground"
      >
        <TimerIcon className="size-3" />
        {timer ? "Reset" : "Timer"}
      </button>
      {picking && (
        <span className="absolute right-0 top-full z-20 mt-1 flex w-max flex-col gap-2 rounded border border-border bg-card p-2 shadow-md">
          <span className="flex gap-1">
            {PRESETS.map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => start(m * 60)}
                className="rounded border border-border px-2 py-1 font-mono text-[10px] text-muted-foreground hover:bg-elevated hover:text-foreground"
              >
                {m}m
              </button>
            ))}
          </span>
          {/* A FORM, so Enter starts it. Typing "1" "30" and reaching for the
              keyboard is the gesture a facilitator makes mid-sentence; making
              them find a button with the mouse afterwards is the "limited
              choices" complaint one step along. */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              start(typedSeconds);
            }}
            className="flex items-center gap-1"
          >
            <label className="sr-only" htmlFor="timer-mins">Minutes</label>
            <input
              id="timer-mins"
              type="number"
              min={0}
              max={MAX_MINUTES}
              value={mins}
              onChange={(e) => setMins(e.target.value)}
              className="w-12 rounded border border-border bg-transparent px-1 py-0.5 text-right font-mono text-[11px] tabular-nums outline-none focus:border-border-strong"
            />
            <span className="font-mono text-[11px] text-muted-foreground">:</span>
            <label className="sr-only" htmlFor="timer-secs">Seconds</label>
            <input
              id="timer-secs"
              type="number"
              min={0}
              max={59}
              value={secs}
              onChange={(e) => setSecs(e.target.value)}
              className="w-12 rounded border border-border bg-transparent px-1 py-0.5 text-right font-mono text-[11px] tabular-nums outline-none focus:border-border-strong"
            />
            <button
              type="submit"
              disabled={typedSeconds <= 0}
              // The real figure, not the typed text: "90" in the seconds box
              // is clamped to 59, and a button promising 1:30 that starts 1:59
              // would be the screen disagreeing with itself.
              title={`Start a ${mmss(typedSeconds)} countdown`}
              className="rounded border border-border px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-muted-foreground hover:text-foreground disabled:opacity-40"
            >
              Start
            </button>
          </form>
        </span>
      )}
    </span>
  );
}
