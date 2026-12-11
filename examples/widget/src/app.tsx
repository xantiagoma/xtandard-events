/**
 * The host app's page: it asks its own backend for a viewer token for the signed-in user's
 * account, then renders the read-only widget with it.
 */
import { EventsWidget } from "@xtandard/events/react/embed";
import "@xtandard/events/react/styles.css";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

function AccountAnalytics() {
  const [token, setToken] = useState<string | null>(null);
  useEffect(() => {
    // Your backend checks the session and mints a token for that user's account.
    void fetch("/api/analytics-token")
      .then((r) => r.json() as Promise<{ token: string }>)
      .then((b) => setToken(b.token));
  }, []);
  if (!token) return <p>Loading…</p>;
  return <EventsWidget apiBaseUrl={`${location.origin}/events`} token={token} theme="inherit" />;
}

createRoot(document.getElementById("root")!).render(
  <main style={{ fontFamily: "system-ui", maxWidth: 1080, margin: "2rem auto", padding: "0 1rem" }}>
    <h1>Acme · Usage</h1>
    <p>Your account's analytics, from the vendor's own event store.</p>
    <AccountAnalytics />
  </main>,
);
