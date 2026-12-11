/**
 * In-app paths of detail pages.
 *
 * @module
 */

/** The path of a person's page. */
export const personPath = (id: string): string => `/people/${encodeURIComponent(id)}`;

/** The path of an account's page. */
export const accountPath = (id: string): string => `/accounts/${encodeURIComponent(id)}`;
