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
 */

/** The presets a facilitator reaches for, in minutes. */
const PRESETS = [3, 5, 10, 15];

function remaining(endsAt: string): number {
  return Math.max(0, Math.round((new Date(endsAt).getTime() - Date.now()) / 1000));
}

function mmss(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function SessionTimer({ canControl }: { canControl: boolean }) {
  const { timer, setTimer, status } = useWorkshopPresenceContext();
  const [left, setLeft] = useState<number | null>(null);
  const [picking, setPicking] = useState(false);

  // ONE INTERVAL, AND IT STOPS AT ZERO. A tick that goes on firing after the
  // countdown ends is a wasted render a second for the rest of the session,
  // and on this screen that competes with a drag.
  const endsAt = timer?.endsAt ?? null;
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

  // NO SOCKET MEANS NO TIMER CONTROL, and it says so rather than offering a
  // button that would announce into nothing. A participant with no socket sees
  // nothing at all, which is correct: there is no countdown they are missing
  // that this screen could draw.
  if (!canControl && !timer) return null;
  if (canControl && status !== "live" && !timer) {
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

  const done = left === 0;

  if (!timer) {
    return (
      <span className="relative inline-flex shrink-0">
        <button
          type="button"
          onClick={() => setPicking((v) => !v)}
          aria-expanded={picking}
          title="Start a countdown everybody in the workshop can see"
          className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 font-mono text-[10px] uppercase tracking-wider text-muted-foreground hover:text-foreground"
        >
          <TimerIcon className="size-3" />
          Timer
        </button>
        {picking && (
          <span className="absolute right-0 top-full z-20 mt-1 flex gap-1 rounded border border-border bg-card p-1 shadow-md">
            {PRESETS.map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => {
                  setTimer(new Date(Date.now() + m * 60_000).toISOString());
                  setPicking(false);
                }}
                className="rounded px-1.5 py-1 font-mono text-[10px] text-muted-foreground hover:bg-elevated hover:text-foreground"
              >
                {m}m
              </button>
            ))}
          </span>
        )}
      </span>
    );
  }

  return (
    <span
      data-session-timer
      data-expired={done ? "true" : undefined}
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded border px-2 py-1 font-mono text-[11px] tabular-nums",
        done
          ? "border-destructive text-destructive"
          : "border-border text-foreground",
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
      <TimerIcon className="size-3" />
      {done ? "time up" : mmss(left ?? remaining(timer.endsAt))}
      {canControl && (
        <button
          type="button"
          onClick={() => setTimer(null)}
          aria-label="Clear the countdown"
          title="Clear the countdown"
          className="text-muted-foreground hover:text-foreground"
        >
          <X className="size-3" />
        </button>
      )}
    </span>
  );
}
