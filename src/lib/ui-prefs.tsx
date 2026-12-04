import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { DEFAULT_SKIN, isSkinKey, type SkinKey } from "./skins";

export type ThemeMode = "dark" | "light";

type UiPrefs = {
  theme: ThemeMode;
  toggleTheme: () => void;
  /**
   * The active skin. INDEPENDENT of `theme`: each skin defines both a night and
   * a day palette in styles.css, so changing one never disturbs the other.
   */
  skin: SkinKey;
  setSkin: (skin: SkinKey) => void;
  showBuildStatus: boolean;
  toggleBuildStatus: () => void;
};

const UiPrefsContext = createContext<UiPrefs | null>(null);

/**
 * A CHOICE IS STORED; A DEFAULT IS NOT (DECIDED 2026-12-04).
 *
 * The key is new, and the old one is deliberately not read. Until today the
 * stamping effect below wrote the ACTIVE theme to `swot-console-theme` on
 * every mount — so the default was persisted as though somebody had picked
 * it, on the first page view, before anybody had touched the toggle.
 *
 * That made the 2026-11-14 change to day mode unreachable. Every browser that
 * had ever loaded this product carried "dark", written by the old default and
 * byte-identical to a real preference, so the new default could only apply to
 * a browser that had never seen the app at all. UAT reported it as "new users
 * still get dark mode", which is the symptom a shared or previously-used
 * machine produces.
 *
 * The two values cannot be told apart after the fact — there is no timestamp,
 * and "dark" means both "I chose this" and "this is what the old build wrote
 * for me". So the retired key is ABANDONED rather than migrated: guessing
 * which it was would be wrong for one group or the other, silently. Anybody
 * who genuinely wants dark presses the button once, and that press is now
 * recorded as the choice it actually is.
 */
const THEME_CHOICE_KEY = "swot-console-theme-choice";
/** Written by builds before 2026-12-04. Read by nothing; cleared on sight. */
const RETIRED_THEME_KEY = "swot-console-theme";
const SKIN_KEY = "swot-console-skin";
const BUILD_KEY = "swot-console-build-status";

export function UiPrefsProvider({ children }: { children: ReactNode }) {
  /**
   * DAY MODE IS THE DEFAULT (DECIDED 2026-11-14).
   *
   * It was dark, which suits a console and does not suit this product: a
   * strategy workshop runs in a lit room, usually on a projector or a shared
   * screen, and the output is printed. A dark ground is the wrong default for
   * all three.
   *
   * This is the DEFAULT, not a removal — the toggle is unchanged, and a stored
   * preference still wins below. It must stay in step with `__root.tsx`, which
   * stamps the same mode on `<html>` for the server render; if the two
   * disagree the first paint is one palette and the second is the other.
   *
   * The CSS is untouched: `:root` is still the night palette and `.light` the
   * day one, and every skin still declares both. Inverting the cascade would
   * have meant rewriting five skins' worth of blocks that `skins.js` compares
   * token-for-token, to change which one is reached by default.
   */
  const [theme, setTheme] = useState<ThemeMode>("light");
  const [skin, setSkin] = useState<SkinKey>(DEFAULT_SKIN);
  const [showBuildStatus, setShowBuildStatus] = useState(true);

  // Read persisted prefs after hydration to avoid SSR mismatches.
  useEffect(() => {
    const storedTheme = localStorage.getItem(THEME_CHOICE_KEY);
    if (storedTheme === "light" || storedTheme === "dark") setTheme(storedTheme);
    // Not read, so not left behind: a key nothing consults is litter, and the
    // next person to grep `swot-console-theme` would take it for live state.
    localStorage.removeItem(RETIRED_THEME_KEY);
    // Validated rather than cast: a skin that no longer exists would leave the
    // document carrying a data-skin with no CSS behind it, which renders as
    // the default anyway but makes the picker show a selection that is not
    // really applied.
    const storedSkin = localStorage.getItem(SKIN_KEY);
    if (isSkinKey(storedSkin)) setSkin(storedSkin);
    const storedBuild = localStorage.getItem(BUILD_KEY);
    if (storedBuild === "off") setShowBuildStatus(false);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("light", theme === "light");
    root.classList.toggle("dark", theme === "dark");
    root.style.colorScheme = theme;
    // NOTHING IS PERSISTED HERE. This effect stamps the document, and it runs
    // on the first mount with whatever the default happens to be — so a write
    // on this line records a preference nobody expressed. That is the whole of
    // the bug described at THEME_CHOICE_KEY. The choice is written where the
    // choice is made, in toggleTheme.
  }, [theme]);

  // Separate effect from the theme on purpose. The two axes are written to
  // different attributes and must not be able to clobber one another.
  useEffect(() => {
    document.documentElement.dataset["skin"] = skin;
    localStorage.setItem(SKIN_KEY, skin);
  }, [skin]);

  useEffect(() => {
    document.documentElement.dataset["buildStatus"] = showBuildStatus ? "on" : "off";
    localStorage.setItem(BUILD_KEY, showBuildStatus ? "on" : "off");
  }, [showBuildStatus]);

  return (
    <UiPrefsContext.Provider
      value={{
        theme,
        // The press IS the preference, so this is the one place that records
        // one. The stored value and the applied value are the same `next`, so
        // the two cannot drift. Not written inside the state updater: React
        // may invoke an updater twice, and an updater that touches storage is
        // a side effect in a function required to be pure.
        toggleTheme: () => {
          const next: ThemeMode = theme === "dark" ? "light" : "dark";
          localStorage.setItem(THEME_CHOICE_KEY, next);
          setTheme(next);
        },
        skin,
        setSkin,
        showBuildStatus,
        toggleBuildStatus: () => setShowBuildStatus((v) => !v),
      }}
    >
      {children}
    </UiPrefsContext.Provider>
  );
}

export function useUiPrefs() {
  const ctx = useContext(UiPrefsContext);
  if (!ctx) throw new Error("useUiPrefs must be used inside UiPrefsProvider");
  return ctx;
}
