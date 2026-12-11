/**
 * Theme preference: `system` (follows the OS), `light`, or `dark`, persisted in localStorage. The
 * standalone SPA writes the resolved theme to `<html data-theme>`; the React embed puts it on its
 * own wrapper.
 */

import { createThemeStore } from "@xtandard/kit/ui";

export { detectHostTheme, type ResolvedTheme, type ThemePref } from "@xtandard/kit/ui";

/** The events theme store (one per page, shared by the SPA and the embed). */
export const themeStore = createThemeStore("xtandard-events:theme");

/** Read and write the persisted preference. */
export const { getThemePref, setThemePref } = themeStore;
