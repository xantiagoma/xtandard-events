// Ingest (/events/v1/*), the API (/events/api/*) and the admin panel (/events) as one catch-all.
import { toNextHandler } from "@xtandard/events/next";
import { panel } from "../../../lib/events.ts";

export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = toNextHandler(panel);
