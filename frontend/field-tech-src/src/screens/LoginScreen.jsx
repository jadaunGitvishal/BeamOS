import { useEffect, useRef, useState } from "react";
import { postJson, getMe, setSession, NetworkError, ApiError } from "../lib/api.js";
import { normalizePhone } from "../lib/phone.js";

// Two ways in, both ending in an ordinary BeamOS session:
//
// 1. Phone -> code (field technicians). The backend (server/routes/field-auth.js) is
//    a documented PLACEHOLDER: it never sends an SMS and accepts one hard-coded code.
//    That code is deliberately NOT shown anywhere in this UI. Unchanged here.
//
// 2. Email or mobile number + password, against the SAME POST /api/auth/login the
//    web app uses (routes/auth.js). For everyone: technicians and management alike.
//
// Which screens follow is decided by the server from the user's roles
// (GET /api/auth/me field_app_mode), not by the form used - see App.jsx.
//
// When the code sign-in is unavailable (GET /api/auth/config field_otp_enabled is
// false: FIELD_OTP_ENABLED off, or production), the password form is shown directly.

const PHONE_UNAVAILABLE = "Sign-in with a code is currently unavailable. Please use your password.";

async function loadAuthConfig() {
  try {
    const res = await fetch("/api/auth/config");
    return res.ok ? await res.json() : {};
  } catch {
    return {};
  }
}

export default function LoginScreen({ onAuthed }) {
  // "loading" | "phone" | "otp" | "password". "phone" and "otp" are the code flow.
  const [step, setStep] = useState("loading");
  const [otpAvailable, setOtpAvailable] = useState(false);
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const sentToRef = useRef("");

  useEffect(() => {
    let cancelled = false;
    loadAuthConfig().then((cfg) => {
      if (cancelled) return;
      const available = cfg.field_otp_enabled === true;
      setOtpAvailable(available);
      setStep(available ? "phone" : "password");
    });
    return () => {
      cancelled = true;
    };
  }, []);

  function messageFor(err, fallback) {
    if (err instanceof NetworkError) {
      return "Network error — check your connection and try again.";
    }
    if (err instanceof ApiError) return err.message;
    return fallback;
  }

  // True (and the screen switched to the password form) when the code route is absent.
  function phoneLoginUnavailable(err) {
    if (!(err instanceof ApiError) || err.status !== 404) return false;
    setCode("");
    setOtpAvailable(false);
    setStep("password");
    setError(PHONE_UNAVAILABLE);
    return true;
  }

  // Signed in either way: store the session, read the full profile (it carries
  // field_app_mode, which picks the screens), hand it to App.
  async function finish(res) {
    setSession(res.token, res.user);
    let me = res.user;
    try {
      me = await getMe();
    } catch {
      /* token is fresh; the compact user is enough for the home screen */
    }
    onAuthed(me);
  }

  async function submitPhone(e) {
    e.preventDefault();
    if (busy) return;
    const normalized = normalizePhone(phone);
    if (!normalized) {
      setError("Enter a valid phone number — your 10-digit number, or with country code (+91…).");
      return;
    }
    setError("");
    setBusy(true);
    try {
      await postJson("/api/field-auth/send-otp", { phone: normalized });
      sentToRef.current = normalized;
      setPhone(normalized);
      setCode("");
      setStep("otp");
    } catch (err) {
      if (phoneLoginUnavailable(err)) return;
      setError(messageFor(err, "Could not send the code. Try again."));
    } finally {
      setBusy(false);
    }
  }

  async function submitCode(e) {
    e.preventDefault();
    if (busy) return;
    const trimmed = code.trim();
    if (!/^\d{4,8}$/.test(trimmed)) {
      setError("Enter the numeric code you were given.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const res = await postJson("/api/field-auth/verify-otp", {
        phone: sentToRef.current,
        code: trimmed,
      });
      await finish(res);
    } catch (err) {
      if (phoneLoginUnavailable(err)) return;
      setError(messageFor(err, "That code didn’t work. Try again."));
    } finally {
      setBusy(false);
    }
  }

  // Email or mobile number + password: the same POST /api/auth/login as the web app.
  // The server tells email and mobile apart ("@" = email) and applies the same checks
  // to both. TOTP-enabled accounts get a clear message rather than a half-built MFA
  // flow here.
  async function submitPassword(e) {
    e.preventDefault();
    if (busy) return;
    if (!identifier.trim() || !password) {
      setError("Enter your email or mobile number and your password.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const res = await postJson("/api/auth/login", { identifier: identifier.trim(), password });
      if (res.mfa_required) {
        setError("Two-factor accounts aren't supported here yet — sign in on the desktop dashboard instead.");
        return;
      }
      await finish(res);
    } catch (err) {
      setError(messageFor(err, "Could not sign in. Check your details and password."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="screen screen--brand">
      <div className="brandmark">
        <span className="brandmark__name">CXO1<span>.ai</span></span>
        <span className="brandmark__tag">Field Operations</span>
      </div>

      <div className="card">
        {step === "loading" && <p className="muted">Loading…</p>}

        {step === "phone" && (
          <form onSubmit={submitPhone} noValidate>
            <label className="field-label" htmlFor="phone">
              Phone number
            </label>
            <input
              id="phone"
              className="input"
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              autoFocus
              placeholder="+91 98765 43210"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
            />
            {error && <p className="error" role="alert">{error}</p>}
            <button className="button" type="submit" disabled={busy}>
              {busy ? "Sending…" : "Send code"}
            </button>
            <button
              className="button button--link"
              type="button"
              disabled={busy}
              onClick={() => {
                setStep("password");
                setError("");
              }}
            >
              Sign in with a password
            </button>
          </form>
        )}

        {step === "password" && (
          <form onSubmit={submitPassword} noValidate>
            <label className="field-label" htmlFor="identifier">
              Email or mobile number
            </label>
            <input
              id="identifier"
              className="input"
              type="text"
              inputMode="email"
              autoComplete="username"
              autoCapitalize="off"
              spellCheck={false}
              autoFocus
              placeholder="you@company.com or 98765 43210"
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
            />
            <label className="field-label" htmlFor="password">
              Password
            </label>
            <input
              id="password"
              className="input"
              type="password"
              autoComplete="current-password"
              placeholder="••••••••"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            {error && <p className="error" role="alert">{error}</p>}
            <button className="button" type="submit" disabled={busy}>
              {busy ? "Signing in…" : "Sign in"}
            </button>
            {otpAvailable && (
              <button
                className="button button--link"
                type="button"
                disabled={busy}
                onClick={() => {
                  setStep("phone");
                  setError("");
                  setPassword("");
                }}
              >
                Sign in with a code instead
              </button>
            )}
          </form>
        )}

        {step === "otp" && (
          <form onSubmit={submitCode} noValidate>
            <p className="muted">
              Enter the 6-digit code for <strong>{sentToRef.current}</strong>.
            </p>
            <label className="field-label" htmlFor="code">
              Verification code
            </label>
            <input
              id="code"
              className="input input--code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              maxLength={8}
              placeholder="——————"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/[^\d]/g, ""))}
            />
            {error && <p className="error" role="alert">{error}</p>}
            <button className="button" type="submit" disabled={busy}>
              {busy ? "Verifying…" : "Verify"}
            </button>
            <button
              className="button button--link"
              type="button"
              disabled={busy}
              onClick={() => {
                setStep("phone");
                setError("");
                setCode("");
              }}
            >
              Change number
            </button>
          </form>
        )}
      </div>
    </main>
  );
}
