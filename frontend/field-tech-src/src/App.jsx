import { useEffect, useState } from "react";
import LoginScreen from "./screens/LoginScreen.jsx";
import VisitFlow from "./screens/VisitFlow.jsx";
import ReportFlow from "./screens/ReportFlow.jsx";
import { getMe, getStoredMode, clearSession, sessionOver } from "./lib/api.js";

// authState: "loading" | "in" | "out"
// mode: "technician" | "management" - which screens to show, decided by the SERVER
// from the user's roles (GET /api/auth/me field_app_mode, lib/field-technician.js),
// never from which sign-in form was used: a technician who signs in with a password
// still gets the visit screens, and management never gets them. Only meaningful
// once authState === "in".
// The server's choice (field_app_mode); a stored mode only for a server that
// doesn't send one.
function modeFor(me) {
  const m = me && me.field_app_mode;
  return m === "technician" || m === "management" ? m : getStoredMode();
}

export default function App() {
  const [authState, setAuthState] = useState("loading");
  const [me, setMe] = useState(null);
  const [mode, setMode] = useState("technician");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (sessionOver()) {
        clearSession();
        setAuthState("out");
        return;
      }
      try {
        const data = await getMe();
        if (cancelled) return;
        setMe(data);
        setMode(modeFor(data));
        setAuthState("in");
      } catch {
        if (cancelled) return;
        clearSession();
        setAuthState("out");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // A page left open: clear the browser once the session is over.
  useEffect(() => {
    if (authState !== "in") return;
    const timer = setInterval(() => {
      if (sessionOver()) signOut();
    }, 60000);
    return () => clearInterval(timer);
  }, [authState]);

  function signOut() {
    clearSession();
    setMe(null);
    setAuthState("out");
  }

  if (authState === "loading") {
    return (
      <main className="screen screen--center">
        <p className="muted">Loading…</p>
      </main>
    );
  }

  if (authState === "in" && me && me.must_change_password) {
    // An admin set a temporary password: until it is changed, the server refuses
    // everything but the profile routes. The change happens in the web app.
    return (
      <main className="screen screen--center">
        <div className="card">
          <p>You need to set a new password before you can continue.</p>
          <p className="muted">
            Open <a href="/app">the BeamOS web app</a>, sign in with your email and
            password, and set a new password. Then sign in here again.
          </p>
          <button className="button" type="button" onClick={signOut}>
            Sign out
          </button>
        </div>
      </main>
    );
  }

  if (authState === "in") {
    return mode === "management" ? (
      <ReportFlow me={me} onLogout={signOut} onSessionExpired={signOut} />
    ) : (
      <VisitFlow me={me} onLogout={signOut} onSessionExpired={signOut} />
    );
  }

  return (
    <LoginScreen
      onAuthed={(user) => {
        setMe(user);
        setMode(modeFor(user));
        setAuthState("in");
      }}
    />
  );
}
