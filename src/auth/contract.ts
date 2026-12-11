/**
 * Authentication contract of the panel. Answers: "Who is this request from?"
 *
 * The kit's `AuthProvider`: `none` / `basic` / `delegated` ship here. Viewer tokens (`evt_…`,
 * ADR 0008) are verified by the panel itself, before the provider runs.
 *
 * @module
 */

export type { AuthProvider, Principal } from "@xtandard/kit/auth";
