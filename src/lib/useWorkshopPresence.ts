import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";

// Who is in the workshop RIGHT NOW.
//
// WHY THIS EXISTS. The Participants panel showed a green dot next to a "joined"
// status, and reported every person on the roster as joined at all times. Two
// separate reasons:
//
//   * `joined_at` was written by the client and by the seed, so it was set for
//     everyone whether they had ever signed in or not. That is fixed
//     server-side (pkg/handlers/participants.go MarkJoined), so "joined" now
//     means "has opened this workshop at least once".
//   * Even correct, "joined" is not what a green dot means to a reader. A dot
//     reads as "here now". There was previously no way to know that — the
//     earlier fix deliberately relabelled the dot "joined" and said so, because
//     the product had no realtime at the time.
//
// ONE CHANNEL FOR THE WHOLE WORKSHOP, AND THAT IS THE FIX FOR 2026-11-06.
// UAT: two people were in one workshop at the same time and NEITHER appeared in
// the other's Participants panel. Two independent faults, and the API was
// correct throughout both:
//
//   1. THERE WERE TWO PRESENCE CHANNELS. The capture board announced itself on
//      `workshop:{id}` (the factors channel, via useFactorChannel) while the
//      roster listened on `workshop:{id}:presence`. Different channels, so
//      nobody doing actual work could ever appear in the roster. Presence has
//      left useFactorChannel entirely — that channel now carries change
//      notifications and nothing else, which is all its name ever claimed.
//   2. IT WAS ANNOUNCED BY THE PANEL THAT DISPLAYS IT. ParticipantsPanel calls
//      the hook, and it renders inside a Radix Sheet, which UNMOUNTS when
//      closed. So a person was present only while looking at the roster — and
//      two people could only ever see each other by having that one drawer open
//      at the same instant. You are present because you are IN the workshop,
//      not because you are reading the list of who is, so this is now mounted
//      once by the workshop's layout route and shared through context.
//      See src/lib/workshop-presence.tsx.
//
// SAME CAVEAT AS THE CAPTURE BOARD: this is a Realtime channel, authorised by
// RLS alone rather than by Go. It carries no workshop DATA — only a list of
// user ids who claim to be present — so the worst a bad actor could do is
// appear in a list of names they are already entitled to see via the roster.

export interface PresentMember {
  user_id: string;
  name: string;
  /** The announcer's own claim about their workshop role, for display only. */
  role: string;
  /** When this browser announced itself; used to show "active just now". */
  online_at: string;
  /**
   * The notes this browser currently has in hand (UAT b.vi) — dragging, or
   * open in the editor.
   *
   * PRESENCE IS THE RIGHT PLACE FOR A LOCK, and it is the only mechanism here
   * that satisfies the hardest half of the requirement: "released when the
   * holder navigates away or drops off the network". Realtime clears a
   * client's presence when its socket goes, so a closed laptop releases every
   * note it held with no server-side expiry to tune and no stranded notes. A
   * lock in a table would need a TTL, a sweeper, and a decision about what to
   * do with a row whose owner never came back.
   *
   * IT STILL CARRIES NO WORKSHOP DATA, which is what keeps the authorization
   * model intact (CLAUDE.md: the socket carries change notifications only).
   * An id is a claim about intent, not content: every client dims notes it
   * ALREADY has from Go, and a note id it has never seen matches nothing and
   * renders nothing. The worst a bad actor on this channel can do is dim a
   * note for other people, which is a nuisance and not a disclosure.
   */
  holding?: string[];
  /**
   * The countdown this person has running, if they are the facilitator who
   * started one (UAT a.iii).
   *
   * ON THE PRESENCE CHANNEL, WITH NO STORED ROW. The requirement is a timer
   * "the facilitator sets and starts, visible to every participant live", and
   * it closes nothing — so it is a fact about this minute of the session, in
   * the same category as which pairing the matrix is focused on. Presence
   * carries it for free and gives the hard case away: somebody who opens the
   * board thirty seconds in reads the end time out of the first sync and draws
   * the right remainder, which a broadcast-only timer could not do.
   *
   * It is an END TIME, not a remaining count. Counting down on each client
   * from a broadcast "5 minutes" would drift apart on slow connections and
   * disagree in the room; an absolute instant resolves to the same remainder
   * on every screen. Clock skew between browsers is the trade, and a second
   * or two of it does not matter for an exercise timer the way a mid-session
   * restart would.
   */
  timer?: { ends_at: string; started_at: string } | null;
}

/** The countdown the room is watching, as far as this client can see. */
export interface SessionTimer {
  endsAt: string;
  startedAt: string;
  /** Who started it, for the tooltip. */
  by: string;
}

export type PresenceStatus = "connecting" | "live" | "unavailable";

/** Who is holding one note, as far as this client can see. */
export interface NoteHolder {
  user_id: string;
  name: string;
}

export interface WorkshopPresence {
  status: PresenceStatus;
  present: PresentMember[];
  onlineIds: Set<string>;
  /**
   * Note id → the person holding it, EXCLUDING the caller's own holds.
   *
   * Excluding your own is the point: a lock exists to tell everybody ELSE that
   * a note is in use. Dimming the note you are dragging would be the feature
   * fighting the gesture.
   */
  heldByOthers: Map<string, NoteHolder>;
  /**
   * Announce, or release, the notes this client has in hand.
   *
   * Call with the complete set each time rather than add/remove: a client's
   * presence payload IS the whole claim, so sending a delta would mean keeping
   * a parallel copy of what was last sent and hoping the two agree.
   */
  setHolding: (noteIds: string[]) => void;
  /**
   * The countdown the room is watching, or null when nobody has one running.
   *
   * Null is also what a client with no socket sees, deliberately: no timer is
   * the honest answer when the answer cannot be known, and drawing a stopped
   * clock would be a guess.
   */
  timer: SessionTimer | null;
  /** Start a countdown ending at this instant, or clear it with null. */
  setTimer: (endsAt: string | null) => void;
}

/**
 * Announces the caller and reports everyone else present in the same workshop.
 *
 * Call this ONCE per workshop, from the layout route, and read it elsewhere
 * through `useWorkshopPresenceContext`. Calling it from a component that
 * unmounts is the defect described above.
 *
 * Returns `unavailable` rather than throwing when the socket cannot be
 * established, so a roster stays usable and can say that live status is not
 * available instead of showing everyone as offline — which would be a
 * different lie from the one this replaces.
 */
export function useWorkshopPresence(
  workshopId: string,
  me: { user_id: string; name: string; role: string } | null,
): WorkshopPresence {
  const [status, setStatus] = useState<PresenceStatus>("connecting");
  const [present, setPresent] = useState<PresentMember[]>([]);

  // Held in a ref so a new object identity for `me` on re-render does not tear
  // the subscription down and rebuild it — the same trap useFactorChannel hit.
  const meRef = useRef(me);
  meRef.current = me;

  // What this client claims to be holding, and the live channel to re-announce
  // it on. BOTH IN REFS, for the same reason `me` is: `setHolding` is called
  // from a pointer-move handler, and a state update there would re-render the
  // whole board mid-drag — the one performance rule `useBoardDrag` exists to
  // keep (CLAUDE.md: the ghost's transform is written to the node in a rAF
  // callback, never held in state).
  const holdingRef = useRef<string[]>([]);
  const timerRef = useRef<{ ends_at: string; started_at: string } | null>(null);
  const channelRef = useRef<ReturnType<typeof supabase.channel> | null>(null);
  // Fixed at the first announcement. Re-announcing with `now` on every change
  // would make "active just now" mean "last touched a note" here and "arrived"
  // on the roster — two surfaces reading one field differently.
  const onlineSince = useRef(new Date().toISOString());

  /**
   * ONE PLACE THAT SENDS THIS CLIENT'S PRESENCE, and every change goes through
   * it. `channel.track` REPLACES the whole payload, so a second call site that
   * forgot a field would silently withdraw it — announcing a timer would drop
   * the notes in hand, releasing somebody's lock as a side effect of starting
   * a countdown.
   */
  const announce = useCallback(() => {
    const m = meRef.current;
    const channel = channelRef.current;
    if (!m || !channel) return;
    void channel.track({
      user_id: m.user_id,
      name: m.name,
      role: m.role,
      online_at: onlineSince.current,
      holding: holdingRef.current,
      timer: timerRef.current,
    });
  }, []);

  useEffect(() => {
    if (!workshopId || !me?.user_id) return;

    let cancelled = false;
    const channel = supabase.channel(`workshop:${workshopId}:presence`, {
      config: { presence: { key: me.user_id } },
    });
    channelRef.current = channel;

    channel
      .on("presence", { event: "sync" }, () => {
        if (cancelled) return;
        const state = channel.presenceState<PresentMember>();
        // One entry per user id: a person with two tabs open is one person
        // present, not two.
        const unique = new Map<string, PresentMember>();
        for (const entries of Object.values(state)) {
          for (const entry of entries) {
            if (entry?.user_id) unique.set(entry.user_id, entry);
          }
        }
        setPresent([...unique.values()]);
      })
      .subscribe((s) => {
        if (cancelled) return;
        if (s === "SUBSCRIBED") {
          setStatus("live");
          // RE-ANNOUNCED FROM THE REFS, never from nothing. A socket that
          // drops and comes back mid-drag would otherwise announce an empty
          // hand and release a note the person is still holding, and would
          // stop a countdown the room is watching.
          announce();
        } else if (s === "CHANNEL_ERROR" || s === "TIMED_OUT" || s === "CLOSED") {
          setStatus("unavailable");
        }
      });

    return () => {
      cancelled = true;
      channelRef.current = null;
      void supabase.removeChannel(channel);
    };
    // me.user_id rather than me: the identity is what the channel keys on, and
    // the display name and role are read through the ref.
  }, [workshopId, me?.user_id]);

  const setHolding = useCallback(
    (noteIds: string[]) => {
      // IDEMPOTENT, because the drag calls this on every pick-up and drop and
      // a re-announce is a message to every other client in the room.
      const next = [...new Set(noteIds)].sort();
      const prev = holdingRef.current;
      if (next.length === prev.length && next.every((id, i) => id === prev[i])) return;
      holdingRef.current = next;
      announce();
    },
    [announce],
  );

  const setTimer = useCallback(
    (endsAt: string | null) => {
      timerRef.current = endsAt
        ? { ends_at: endsAt, started_at: new Date().toISOString() }
        : null;
      announce();
    },
    [announce],
  );

  /**
   * THE ROOM'S COUNTDOWN. Only a facilitator's claim counts, and the most
   * recently started one wins.
   *
   * The role check is the client's own reading of a self-declared field, so it
   * is an AFFORDANCE and not a boundary — exactly like `visible_to_roles`. It
   * has nothing to protect: the timer closes nothing and changes no data, so
   * the worst a participant announcing one could do is show the room a clock
   * nobody asked for. A boundary here would need an endpoint and a stored row
   * for a feature whose whole point is that it decides nothing.
   *
   * Most-recent wins because that is what a room expects when a second
   * facilitator restarts the clock: the last person to press start is the one
   * everybody is now following.
   */
  const timer = useMemo((): SessionTimer | null => {
    let best: SessionTimer | null = null;
    for (const p of present) {
      if (p.role !== "facilitator" || !p.timer?.ends_at) continue;
      const started = p.timer.started_at ?? "";
      if (!best || started > best.startedAt) {
        best = { endsAt: p.timer.ends_at, startedAt: started, by: p.name };
      }
    }
    return best;
  }, [present]);

  const heldByOthers = useMemo(() => {
    const out = new Map<string, NoteHolder>();
    for (const p of present) {
      if (!p.user_id || p.user_id === meRef.current?.user_id) continue;
      for (const id of p.holding ?? []) {
        // FIRST CLAIM WINS, deterministically. Two people cannot really hold
        // one note — the drag gesture is refused for a note somebody else has
        // — but a brief overlap is possible while two announcements cross, and
        // a name that flickers between two people is worse than one that is
        // briefly the wrong one.
        if (!out.has(id)) out.set(id, { user_id: p.user_id, name: p.name });
      }
    }
    return out;
  }, [present]);

  return {
    status,
    present,
    onlineIds: new Set(present.map((p) => p.user_id)),
    heldByOthers,
    setHolding,
    timer,
    setTimer,
  };
}
