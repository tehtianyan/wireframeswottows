/**
 * TELLING SOMEBODY THEIR SESSION EXPIRED (UAT c.iii).
 *
 * "Telling somebody their session expired, and returning them to the screen
 * they were on, instead of presenting a bare sign-in form."
 *
 * THE UNDERLYING TIMEOUT IS NOT A CODE DEFECT, and it is worth being clear
 * about that before adding anything: `persistSession` and `autoRefreshToken`
 * are both on, so a session that ends did so because the project's own JWT and
 * refresh settings said it should, or because a refresh failed while the laptop
 * was asleep. Neither is reachable from this codebase — the first is a
 * dashboard setting, the second is a network. What IS ours is that the app said
 * nothing about it: the person was shown a sign-in form identical to a first
 * visit, which reads as "you were never signed in" rather than "you were, and
 * now you are not".
 *
 * TWO THINGS ARE REMEMBERED, AND NOTHING ELSE. That an expiry happened, and
 * which screen they were on. Both in `sessionStorage`, because they must
 * survive the re-render that swaps the app for the sign-in form and must NOT
 * survive the browser being closed — a "your session expired" notice on a
 * fresh visit next week would be a lie about this visit.
 *
 * DELIBERATE SIGN-OUT IS NOT AN EXPIRY, which is the distinction the whole
 * thing turns on. Supabase emits the same `SIGNED_OUT` event for both, so the
 * log-out control announces itself first (`signingOutDeliberately`) and the
 * listener reads that flag. Without it, pressing Log out would produce "your
 * session expired", which is a confidently wrong message about something the
 * person just did on purpose.
 *
 * Every access is wrapped: `sessionStorage` throws in a private window and in
 * the artifact-style sandboxes, and a session notice is not worth taking the
 * sign-in page down for.
 */

const EXPIRED_KEY = "swot.session.expired";
const WHERE_KEY = "swot.session.returnTo";

/** Set while a deliberate sign-out is in flight, so it is not read as expiry. */
let deliberate = false;

/** Call immediately before `supabase.auth.signOut()`. */
export function signingOutDeliberately(): void {
  deliberate = true;
  // Cleared either way: a deliberate sign-out also means any stale notice from
  // an earlier expiry is no longer the thing to show.
  forgetSessionEnd();
}

/**
 * Records that a session ended unexpectedly, with the screen it ended on.
 *
 * Returns true when it treated this as an expiry, so the caller can tell the
 * two apart without duplicating the rule.
 */
export function noteSessionEnded(path: string): boolean {
  if (deliberate) {
    deliberate = false;
    return false;
  }
  try {
    window.sessionStorage.setItem(EXPIRED_KEY, "1");
    // A LINK LANDING IS NOT A SCREEN TO RETURN TO. `/welcome` and
    // `/forgot-password` exist to get somebody INTO the app; sending them back
    // there after they sign in would be a loop through the door they just came
    // through.
    if (!/^\/(welcome|forgot-password)/.test(path)) {
      window.sessionStorage.setItem(WHERE_KEY, path);
    }
  } catch {
    /* private mode, blocked storage: the message is lost, the form still works */
  }
  return true;
}

/** Did the last session end on its own? */
export function sessionExpired(): boolean {
  try {
    return window.sessionStorage.getItem(EXPIRED_KEY) === "1";
  } catch {
    return false;
  }
}

/** The screen to go back to after signing in, if there is one worth going to. */
export function returnTo(): string | null {
  try {
    return window.sessionStorage.getItem(WHERE_KEY);
  } catch {
    return null;
  }
}

export function forgetSessionEnd(): void {
  try {
    window.sessionStorage.removeItem(EXPIRED_KEY);
    window.sessionStorage.removeItem(WHERE_KEY);
  } catch {
    /* ignore */
  }
}
