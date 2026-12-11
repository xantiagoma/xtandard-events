/**
 * Express × @xtandard/events.
 *
 *   bun run start        # honors PORT; defaults to 3000
 */
import { createApp } from "./app.ts";

const { app } = createApp();
const port = Number(process.env.PORT) || 3000;
app.listen(port, () =>
  console.log(`Express listening on http://localhost:${port} (panel at /events)`),
);
