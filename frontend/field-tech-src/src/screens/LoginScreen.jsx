import { useEffect, useRef, useState } from "react";
import { postJson, getMe, setSession, NetworkError, ApiError } from "../lib/api.js";
import { normalizePhone } from "../lib/phone.js";

// Two ways in, both ending in an ordinary BeamOS session:
//
// 1. Phone -> code, for every role: a one-time code for a number that its owner has
//    verified in Settings in the web app (server/routes/field-auth.js, lib/otp.js).
//
// 2. Email + password, against the SAME POST /api/auth/login the
//    web app uses (routes/auth.js). For everyone: technicians and management alike.
//
// Which screens follow is decided by the server from the user's roles
// (GET /api/auth/me field_app_mode), not by the form used - see App.jsx.
//
// When the code sign-in is off (GET /api/auth/config otp_enabled is false), the password
// form is shown directly.
//
// Accounts with two-factor authentication: after the password or the mobile
// code, the server returns { mfa_required, mfa_token } and this screen asks for the authenticator code (or a
// recovery code), sent to POST /api/auth/totp/verify - the same step as the web app.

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
  // "loading" | "phone" | "otp" | "password" | "mfa" | "recovery".
  // "phone" and "otp" are the phone code flow; "mfa" is the two-factor code after
  // either; "recovery" says a recovery code was used and how many are left.
  const [step, setStep] = useState("loading");
  const [mfaToken, setMfaToken] = useState("");
  const [mfaCode, setMfaCode] = useState("");
  const [recoverySession, setRecoverySession] = useState(null);
  const [otpAvailable, setOtpAvailable] = useState(false);
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const requestRef = useRef(""); // names the code request; sent back with the code

  useEffect(() => {
    let cancelled = false;
    loadAuthConfig().then((cfg) => {
      if (cancelled) return;
      const available = cfg.otp_enabled === true;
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
  // An account with two-factor authentication continues to its code step instead.
  async function signedIn(res) {
    if (res.mfa_required && res.mfa_token) {
      setMfaToken(res.mfa_token);
      setMfaCode("");
      setStep("mfa");
      return;
    }
    await finish(res);
  }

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
      const sent = await postJson("/api/field-auth/send-otp", { phone: normalized });
      requestRef.current = sent.request_id;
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
    if (!/^\d{6}$/.test(trimmed)) {
      setError("Enter the 6-digit code.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const res = await postJson("/api/field-auth/verify-otp", {
        request_id: requestRef.current,
        code: trimmed,
      });
      await signedIn(res);
    } catch (err) {
      if (phoneLoginUnavailable(err)) return;
      setError(messageFor(err, "That code didn’t work. Try again."));
    } finally {
      setBusy(false);
    }
  }

  // Email + password: the same POST /api/auth/login as the web app. A mobile number has no
  // password sign-in: it goes to the code step. A two-factor account continues to the code step.
  async function submitPassword(e) {
    e.preventDefault();
    if (busy) return;
    if (/^\+?[\d\s().-]+$/.test(identifier.trim())) {
      if (!otpAvailable) {
        setError("Sign in with your email instead.");
        return;
      }
      setPhone(identifier.trim());
      setPassword("");
      setError("");
      setStep("phone");
      return;
    }
    if (!identifier.trim() || !password) {
      setError("Enter your email and your password.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      await signedIn(await postJson("/api/auth/login", { identifier: identifier.trim(), password }));
    } catch (err) {
      setError(messageFor(err, "Could not sign in. Check your details and password."));
    } finally {
      setBusy(false);
    }
  }

  // Back to the password form (the 5-minute code step ran out, or the account can no
  // longer sign in with a password). The password is cleared; the identifier is kept.
  function backToPassword(message) {
    setMfaToken("");
    setMfaCode("");
    setPassword("");
    setStep("password");
    setError(message || "");
  }

  // The two-factor code: an authenticator code or a recovery code. POST
  // /api/auth/totp/verify re-checks deactivation and SSO-only, then the code.
  async function submitMfa(e) {
    e.preventDefault();
    if (busy) return;
    const trimmed = mfaCode.replace(/\s+/g, "");
    if (!trimmed) {
      setError("Enter the code from your authenticator app or a recovery code.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const res = await postJson("/api/auth/totp/verify", { mfa_token: mfaToken, code: trimmed });
      if (res.via_recovery) {
        setRecoverySession(res);
        setStep("recovery");
        return;
      }
      await finish(res);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && err.message === "Invalid code") {
        setMfaCode("");
        setError("That code didn’t work. Check it and try again. Each code works only once.");
      } else if (err instanceof ApiError && err.status === 401) {
        backToPassword("Your sign-in timed out. Sign in again.");
      } else if (err instanceof ApiError && err.status === 429) {
        setError(
          err.message === "Too many requests, try again later"
            ? "Too many attempts. Wait a minute and try again."
            : "Too many wrong codes. Wait 15 minutes, then sign in again.",
        );
      } else if (err instanceof ApiError && err.status === 403) {
        // Deactivated, or the organization now requires Microsoft sign-in.
        backToPassword(err.message);
      } else {
        setError(messageFor(err, "Could not check the code. Try again."));
      }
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
            <p className="muted">
              Use a number you have verified in Settings in the BeamOS web app. To add or
              verify one, sign in there another way first.
            </p>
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
              Email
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
              placeholder="you@company.com"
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

        {step === "mfa" && (
          <form onSubmit={submitMfa} noValidate>
            <p className="muted">
              Two-factor authentication: enter the 6-digit code from your authenticator
              app. If you can’t use the app, enter one of your recovery codes instead.
            </p>
            <label className="field-label" htmlFor="mfa-code">
              Authentication or recovery code
            </label>
            <input
              id="mfa-code"
              className="input input--code"
              type="text"
              autoComplete="one-time-code"
              autoCapitalize="off"
              spellCheck={false}
              autoFocus
              maxLength={32}
              placeholder="6-digit code"
              value={mfaCode}
              onChange={(e) => setMfaCode(e.target.value)}
            />
            {error && <p className="error" role="alert">{error}</p>}
            <button className="button" type="submit" disabled={busy}>
              {busy ? "Verifying…" : "Verify"}
            </button>
            <button
              className="button button--link"
              type="button"
              disabled={busy}
              onClick={() => backToPassword("")}
            >
              Back to sign in
            </button>
          </form>
        )}

        {step === "recovery" && recoverySession && (
          <div>
            <p>
              <strong>You signed in with a recovery code.</strong> It can’t be used again.
              You have {Number(recoverySession.recovery_codes_remaining) || 0} left.
            </p>
            {Number(recoverySession.recovery_codes_remaining) <= 3 && (
              <p className="error" role="alert">
                Create new recovery codes in Settings in the BeamOS web app before you run out.
              </p>
            )}
            <button className="button" type="button" disabled={busy} onClick={() => finish(recoverySession)}>
              Continue
            </button>
          </div>
        )}

        {step === "otp" && (
          <form onSubmit={submitCode} noValidate>
            <p className="muted">
              If <strong>{phone}</strong> can be used to sign in, a code is on its way. It is
              valid for 5 minutes.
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
              maxLength={6}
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
