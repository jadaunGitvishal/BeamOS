# Sign-in: email or mobile number, Google, mobile code, and two-factor authentication

A password account can sign in with its email address or its mobile number,
using the same password. Both lead to the same account and follow the same
checks, so the session is identical whichever one was typed.

## Signing in

`POST /api/auth/login`

```json
{ "identifier": "98765 43210", "password": "..." }
```

- `identifier` is an email address or a mobile number. A value containing `@`
  is an email; anything else is read as a mobile number.
- `email` is still accepted in place of `identifier`, so clients written
  before this change keep working unchanged.
- A mobile number may be typed with or without a country code, with spaces,
  dashes or brackets, or with a leading `0`. Without a `+`, the server's
  default country code (`FIELD_AUTH_DEFAULT_CC`, `91` if unset) is used. A
  number from another country must start with `+` and its country code.

After the account is found, the checks are the same for both ways in:

1. the password;
2. a deactivated account: `403` with the deactivation message;
3. an organization that requires Microsoft sign-in: `403 SSO_REQUIRED`;
4. two-factor authentication: `200 { mfa_required, mfa_token }`, finished with
   `POST /api/auth/totp/verify` (see [Two-factor authentication](#two-factor-authentication));
5. the session, including the forced password change after an admin set a
   temporary password.

Accounts linked to Google or Microsoft can't sign in with a password, whether
the email or the mobile number is typed.

**Refusals.** An unknown email, an unknown mobile number, an invalid number and
a wrong password all get the same response:

```
401 { "error": "Invalid email, mobile number or password" }
```

When no usable password hash exists (unknown identifier, an account linked to
Google or Microsoft), the password is checked against a dummy hash of the same
cost, so these responses take about as long as a wrong password. The message
changed from `Invalid email or password`.

## Mobile code sign-in

A user can sign in with a mobile number and a one-time code instead of the
password, on the main sign-in page and in the field-tech app. It is for every
role: owners, admins, workspace users, viewers, technicians and platform
admins. The session has the same workspace, role and permissions as after a
password sign-in. Accounts are never created this way.

It is off until a sender is set:

| Variable | Value |
| --- | --- |
| `OTP_SENDER` | how codes are sent. Unset = off. `dummy` = for testing, sends nothing |
| `OTP_DUMMY_CODE` | with `dummy`: the 6-digit code to accept |
| `OTP_DUMMY_NUMBERS` | with `dummy`: the only numbers it works for, separated by commas |

There is no SMS sender yet. The server refuses to start with
`OTP_SENDER=dummy` when `NODE_ENV=production`, and with a missing or wrong
setting. A new sender is an entry in
[`server/lib/otp-senders.js`](../server/lib/otp-senders.js) with its settings;
the sign-in code stays the same. Real senders get a random code each time.
`FIELD_OTP_ENABLED` and the fixed code it used are gone.

### Verifying a number

Only a number its owner has verified can be used. *Settings → Account → Mobile
number* shows whether it is verified and sends a code to verify it. A platform
admin can add or change a user's number, but the user still verifies it.

- A changed number has to be verified again.
- Numbers verified with `dummy` don't count once another sender is used.
- An account without a password must have signed in within the last 15 minutes
  (`403 RECENT_SIGN_IN_REQUIRED`).
- The user must sign in some other way first. A technician in an organization
  that requires Microsoft sign-in can't use a password, so they need Microsoft
  for that first sign-in.
- Recorded as `phone_verified`, with the number masked.

`POST /api/auth/phone/send-code` (no body) sends the code to the caller's own
number; `POST /api/auth/phone/verify` `{ "request_id", "code" }` checks it.

### Signing in with a code

`POST /api/auth/otp/send` `{ "phone": "98765 43210", "phone_country_code": "91" }`

```
200 { "sent": true, "request_id": "...", "resend_after": 60, "expires_in": 300 }
```

`POST /api/auth/otp/verify` `{ "request_id": "...", "code": "123456" }` answers like
`/api/auth/login`: a session, or `{ mfa_required, mfa_token }`.

The first answer is the same whether or not the number belongs to an account or
is verified. A wrong, used or expired code and an unknown number all get
`401 OTP_INVALID`. After the right code:

1. a deactivated account: `403` with the deactivation message;
2. an organization that requires Microsoft sign-in: `403 SSO_REQUIRED`;
3. a platform account without two-factor: `403 OTP_TWO_FACTOR_REQUIRED`;
4. two-factor, when it is on: the code step, as after a password;
5. the session, with the forced password change if one is due.

The session's sign-in method is `otp`, also after the two-factor step.

The field-tech app uses `POST /api/field-auth/send-otp` and `/verify-otp`,
with the same bodies, answers and checks. One difference: a technician-only
user may sign in there although their organization requires Microsoft sign-in
(method `field_otp`, see [sso-scim-integration.md](sso-scim-integration.md)).

### Limits

- A code is valid for 5 minutes, works once and allows 5 tries.
- A new code for the same number: after 60 seconds, at most 5 an hour.
- From one address: at most 30 codes an hour, for all numbers together.
- Over a limit: `429 { "code": "OTP_WAIT", "retry_after": <seconds> }`.

The database (`otp_codes`) holds keyed hashes of the code, the number and the
address, never the values, and rows are deleted after a day.

## Google sign-in

Any verified Google account works, Gmail included; there is no list of allowed
domains. The button on the sign-in page and the section in Settings appear only
when all three settings are present:

| Variable | Value |
| --- | --- |
| `GOOGLE_CLIENT_ID` | the ID of an OAuth client of type *Web application* |
| `GOOGLE_CLIENT_SECRET` | that client's secret |
| `GOOGLE_REDIRECT_URI` | `https://<your address>/api/auth/google/callback`, exactly as entered under *Authorized redirect URIs* in the Google Cloud console. `http://` only for `localhost` |

If only some are set, or the address can't be used, the server says so in its log
at startup and Google sign-in stays off. People must open BeamOS at the address
used in `GOOGLE_REDIRECT_URI`: a sign-in started at another address can't finish.

**Set `DISABLE_REGISTRATION=true` before switching Google sign-in on**, unless
open sign-up is wanted. While registration is open, anyone with a Google
account can create a BeamOS account with it.

### Who can sign in

- **An account with Google connected.** It is found by its Google account ID
  (`users.google_id`), so it keeps working after the person's Google email
  address changes. The BeamOS email stays as it was.
- **An existing account without Google connected** is refused
  (`409 GOOGLE_NOT_CONNECTED`), also when the email is the same: it is never
  linked by its email. The person signs in the usual way and connects Google in
  Settings.
- **Someone new** gets an account only while public registration is on
  (`DISABLE_REGISTRATION`), as before.

After that, the checks are those of a password sign-in: deactivated account,
an organization that requires Microsoft sign-in (`403 SSO_REQUIRED`), the
two-factor code when it is on, and the forced password change. The session has
the same workspace, role and permissions. It is recorded in the audit log as
`<email> (signed in with Google)`; refused attempts as `auth:login_failed`.

### Connecting Google in Settings

*Settings → Account → Google sign-in*. An account can then use its password and
Google.

- A password account confirms its current password first (wrong passwords count
  towards the [failed sign-in limit](#failed-sign-in-limit)).
- An account without a password (Microsoft, SCIM) must have signed in within the
  last 15 minutes (`403 RECENT_SIGN_IN_REQUIRED`).
- The Google account's email may differ from the BeamOS email. One Google
  account can be connected to one BeamOS account (`409 GOOGLE_IN_USE`).
- Disconnecting needs the same confirmation. An account created with Google
  can't disconnect it. Sessions already open stay open.
- Both are recorded: `account_linked_google`, `account_unlinked_google`.
- Members of an organization that requires Microsoft sign-in can't connect it.

### Disconnecting another user's Google account

Resetting a user's password leaves a connected Google account working. On the
Users page (Admin → All Users) a platform admin sees a **Google** badge on
accounts with Google connected, and a **Disconnect Google** button. It calls:

`DELETE /api/admin/users/:id/google` → `200 { "id": "...", "changed": true }`

- Platform admins only (`403`), and not for their own account (`400`, use
  Settings). `404` for an unknown user; `changed: false` when no Google account
  was connected.
- `409 GOOGLE_ONLY_SIGN_IN` when Google is the user's only way in: an account
  created with Google, or a password account that has no password.
- The user's sessions are ended (see [Ended sessions](#resetting-another-users-two-factor)).
- Recorded as `admin_google_disconnected`, details
  `target: <email>, sessions ended`, in the same transaction.

### How it works

The server runs OpenID Connect's authorization code flow with `state`, `nonce`
and PKCE ([`server/lib/google-oauth.js`](../server/lib/google-oauth.js)). The
page loads no script from Google.

| Request | What it does |
| --- | --- |
| `POST /api/auth/google/start` | `{ url }`: the Google address to go to |
| `GET /api/auth/google/callback` | Google sends the browser here; the server checks the answer and sends the browser on to the web app |
| `POST /api/auth/google/finish` | the web app collects the sign-in: `{ token, user, current_workspace_id }` or `{ mfa_required, mfa_token }` |
| `POST /api/auth/google/connect` | signed in; `{ current_password }` → `{ url }` |
| `POST /api/auth/google/connect/finish` | signed in; `{ google_connected: true }` |
| `POST /api/auth/google/disconnect` | signed in; `{ current_password }` → `{ google_connected: false }` |

Between the steps the browser holds an encrypted cookie that scripts can't read
(10 minutes for the visit to Google, 2 minutes for the result, used once). A
session token is never part of an address. `GET /api/auth/me` has a new field,
`google_connected`, and `googleEnabled` in `GET /api/auth/config` is true only
when Google sign-in is fully set up (`googleClientId` is no longer returned).

### `POST /api/auth/google`

`{ "credential": "<Google ID token>" }`, for clients that already hold a Google
ID token issued to this server's `GOOGLE_CLIENT_ID`. It needs only that setting,
and follows the same account rules. Google access tokens are not accepted.

| Response | Meaning |
| --- | --- |
| `200` | as for `/finish` |
| `400 GOOGLE_EXPIRED`, `GOOGLE_CANCELLED`, `GOOGLE_FAILED` | the flow did not complete (`/finish`, `/connect/finish`) |
| `401 { "error": "Google authentication failed" }` | not a valid ID token for this server |
| `403 GOOGLE_EMAIL_UNVERIFIED` | the Google account's email address is not verified |
| `403 GOOGLE_ACCOUNT_MISMATCH` | the BeamOS account with this email has another Google account connected |
| `403` | deactivated, `SSO_REQUIRED`, or registration is off |
| `404` | Google sign-in is not set up |
| `409 GOOGLE_NOT_CONNECTED` | an account with this email exists; connect Google in Settings |

### Accounts from earlier versions

At startup the server adds `users.google_id` and fills it for accounts created
through Google. Nothing else changes for them.

## Failed sign-in limit

On top of the per-address request limit (10 requests a minute to
`/api/auth/login`), failed sign-ins are counted per account
([`server/lib/login-limiter.js`](../server/lib/login-limiter.js)):

- When the email or mobile number belongs to a user, the count is that user's,
  so failures by email and by mobile number add up together. Otherwise the
  count belongs to the typed identifier, so unknown identifiers are limited in
  the same way and the response never shows whether an account exists.
- **5 failures in 15 minutes** for one account from one IP address: that
  address is refused for that account.
- **20 failures in 15 minutes** for one account from all addresses together:
  the account is refused from every address. One address can add at most 5
  before it is refused, so locking someone out everywhere takes several
  addresses.
- A refused attempt isn't counted, so the lock ends 15 minutes after the
  failures that caused it.
- A successful sign-in clears that account's failures from that address.
- The refusal is the same for every account:
  `429 { "code": "LOGIN_LOCKED", "error": "Too many failed sign-in attempts. Try again in 15 minutes." }`

**The counts are kept in memory by each server process.** They reset when the
process restarts, and with several processes each one keeps its own counts.
The per-address request limit and the two-factor code lockout work the same
way.

## Mobile numbers on accounts

Numbers are stored in `users.phone` in one form (`+` and digits, for example
`+919876543210`). The column is nullable and unique.

**Required** with the email when an account is created through:

- `POST /api/auth/register`, including the first setup and invited users who
  register;
- `POST /api/admin/users` (see below);
- `scripts/create-platform-admin.js` (now `<email> <name> <password> <mobile>`).

**Not required** for accounts created by SCIM, Microsoft sign-in or Google
sign-in, which can't supply one.

The forms have a country code selector. It starts at the server's default
(`phone_default_country_code` in `GET /api/auth/config`) and applies only to a
number typed without `+`.

**Duplicates.** A number already used by another account gets
`409 { "code": "PHONE_IN_USE", "error": "That mobile number is already used by another account" }`.
A duplicate email gets `409 { "code": "EMAIL_IN_USE", ... }`. The database's
unique key decides between two requests that arrive at once: one succeeds and
the other gets the `409`.

**Existing accounts without a number** sign in with their email as before. Web
app users with a password account see a reminder to add a number. Nothing is
blocked.

## API changes

### `POST /api/admin/users`

Two new body fields:

| Field | Required | Meaning |
|---|---|---|
| `phone` | yes | The mobile number. Missing: `400 "Mobile number required"`. Invalid: `400 "Enter a valid mobile number"`. |
| `phoneCountryCode` | no | The country code from the form's selector (digits, optional `+`). Used only when `phone` has no `+`. Default: `FIELD_AUTH_DEFAULT_CC`. |

The `201` response includes `phone` (the stored form). `409` responses now name
the column: `PHONE_IN_USE` or `EMAIL_IN_USE`. Before, a duplicate always
reported the email.

### `POST /api/auth/register`

New required `phone`, optional `phone_country_code`. Same `400` and `409`
responses as above.

### `PUT /api/auth/me` (the user's own number)

`phone` and optional `phone_country_code`. For a password account:

- adding or changing the number needs `current_password`. Without it, or with a
  wrong one: `403 { "code": "CURRENT_PASSWORD_REQUIRED" }`. It is `403`, not
  `401`, so the web app doesn't treat it as an ended session;
- once set, the number can be changed but not removed:
  `400 { "code": "PHONE_REMOVAL_NOT_ALLOWED" }`;
- sending the number already stored changes nothing and needs no password.

An account linked to Google or Microsoft can set or remove its number without a
password (it has none). Every change is audited as `phone_changed` with both
numbers masked.

### `PUT /api/admin/users/:id/phone` (new)

Sets, corrects or clears another user's number. **Platform admins only**: not
platform operators, and not organization or workspace admins. Body:
`{ "phone": "...", "phoneCountryCode": "91" }`; an empty `phone` clears it.

- `200 { id, phone, changed }`
- `400` for an invalid number, or for the caller's own account (use Settings,
  which asks for the password)
- `403` for anyone but a platform admin
- `404` for an unknown user
- `409 PHONE_IN_USE`

Clearing a number never affects signing in with email. Audited as
`admin_phone_changed`, with `target: <email>, phone: ***123 -> ***456` (both
numbers masked), in the same transaction as the change.

### Who sees numbers

- `GET /api/workspaces/:id/members` includes `phone` only for callers who hold
  `members.manage` in that workspace.
- `GET /api/auth/users` includes `phone`, `phone_verified` and `google_connected`
  only for platform admins.
- `GET /api/auth/me` includes the caller's own `phone`.

Member exports don't include numbers.

### `GET /api/auth/config`

Two new fields: `phone_default_country_code` (the default for the selectors)
and `otp_enabled` (whether signing in with a mobile code is available).

### `GET /api/auth/me`

New fields: `phone`, `phone_verified`, and `field_app_mode` (`technician` or `management`,
see below).

## Two-factor authentication

Password accounts can turn on two-factor authentication with an authenticator
app (TOTP). Accounts linked to Google or Microsoft can't turn it on; they use
their provider's own two-factor settings instead. If two-factor is on for an
account that signs in with Google or a mobile code, the code is asked for there
too.

### Signing in

After a correct password, `POST /api/auth/login` returns
`200 { "mfa_required": true, "mfa_token": "..." }` and no session. The web app
and the field-tech app then ask for a code and send (Google and mobile code
sign-in work the same way):

`POST /api/auth/totp/verify`

```json
{ "mfa_token": "...", "code": "123456" }
```

- `code` is the 6-digit code from the authenticator app, or one of the
  account's recovery codes (spaces, dashes and case don't matter).
- It works the same whether the password step used the email or the mobile
  number. A sign-in by mobile number is audited as
  `<email> (signed in with mobile number)` after the code step too.
- The `mfa_token` is valid for 5 minutes and opens no other route.
- Before the code is checked, the account is checked again: deactivated since
  the password step → `403` with the deactivation message; its organization now
  requires Microsoft sign-in → `403 SSO_REQUIRED`. A refused attempt uses up no
  code.

| Response | Meaning | What the apps do |
| --- | --- | --- |
| `200 { token, user, via_recovery, recovery_codes_remaining }` | signed in | open the app; after a recovery code, first say how many are left |
| `401 { "error": "Invalid code" }` | wrong code, or a code already used | stay on the code step |
| `401 { "error": "mfa session expired" }` / `"invalid mfa token"` | the 5 minutes ran out, or two-factor was turned off meanwhile | back to the password form |
| `429` | 5 wrong codes: this account is locked for 15 minutes (or more than 10 requests a minute from one address) | say so |
| `403` | deactivated, or `SSO_REQUIRED` | back to the password form with the message |

### Each code works once

An authenticator code works once: a code from a time step that was already used
is refused, also on a new sign-in. A recovery code works once. This holds for
two requests sent at the same moment with the same code: exactly one succeeds.

Every route that accepts a code (`verify`, `enable`, `disable`,
`recovery-codes/regenerate`) records it with a conditional `UPDATE` and checks
the number of rows changed:

- authenticator code: `UPDATE users SET totp_last_step = <step> WHERE id = ?
  AND totp_last_step < <step>` (enable also requires two-factor still off and
  the same secret);
- recovery code: `UPDATE totp_recovery_codes SET used_at = ... WHERE user_id = ?
  AND code_hash = ? AND used_at IS NULL`.

Only the request whose `UPDATE` changed a row is accepted; the other gets the
same answer as a wrong code.

### Wrong-code lockout and request limits

5 wrong codes lock the account's codes for 15 minutes. The count is per
account (not per `mfa_token` or session) and shared by `POST /totp/verify`,
`POST /totp/disable` and `POST /totp/recovery-codes/regenerate`: wrong codes on
any of them add up, and while locked all three answer
`429 { "error": "Too many invalid codes. Try again later." }`, for recovery codes
too. Signing in again with the password doesn't reset it; a successful code
does. Like the failed sign-in limit, the count is kept in the server process's
memory: it is per process and resets on restart.

On top of that, each of these three routes allows 10 requests a minute from one
IP address (`429 { "error": "Too many requests, try again later" }`).

### Turning it on and off (Settings)

Settings → Account → **Two-factor authentication**, shown for password accounts
only. It uses these routes, all with the user's own session:

| Route | Use |
| --- | --- |
| `GET /api/auth/totp/status` | `{ enabled, eligible, recovery_codes_remaining }` |
| `POST /api/auth/totp/setup` | a new secret and its `otpauth://` URI; not active yet. `400` for a Google/Microsoft account, `409` when already on |
| `POST /api/auth/totp/enable { code }` | confirms with a code from the app, turns it on and returns 10 recovery codes, **shown once**. `400 Invalid code` leaves it off |
| `POST /api/auth/totp/disable { code }` | turns it off with an authenticator code or a recovery code; removes the secret and the recovery codes. `400 Invalid code`; `429` when locked |
| `POST /api/auth/totp/recovery-codes/regenerate { code }` | new recovery codes (authenticator code required); the old ones stop working. `400 Invalid code`; `429` when locked |

The QR code is drawn in the browser from the `otpauth://` URI
(`frontend/vendor/qrcode.js`); the secret is not sent to any other service. The
key is also shown as text for apps that can't scan. Recovery codes are stored
as hashes and can't be shown again; the page offers Copy and Download while
they are on screen.

### Resetting another user's two-factor

For a user who lost both the authenticator app and the recovery codes.

**Users page** (Admin → All Users): a platform admin sees a **2FA** badge on
accounts with two-factor on, and a **Reset 2FA** button. It calls:

`DELETE /api/admin/users/:id/two-factor` → `200 { "id": "...", "changed": true }`

- Platform admins only: `platform_operator`, organization admins and workspace
  admins get `403`.
- Not for the admin's own account: `400`. They turn it off in Settings with a
  code.
- `404` for an unknown user; `changed: false` when two-factor was already off
  (nothing is written and the user's sessions are kept).

**Server script**, for when no platform admin can sign in:

```sh
node scripts/reset-two-factor.js <email>
```

It prints what it did and nothing secret. Exit code `0` = reset or already off,
`1` = no such account or an error.

Both do the same thing ([`server/lib/two-factor-reset.js`](../server/lib/two-factor-reset.js)),
in one transaction with the user's row locked:

1. two-factor is turned off and the secret is removed;
2. every recovery code is deleted;
3. every session of the user is ended: `users.sessions_valid_after` is set to
   now;
4. the audit row is written: `admin_totp_reset`, details
   `target: <email>, was_enabled: true, sessions ended, via: admin|script`. The
   actor is the platform admin, or none for the script. If the audit row can't
   be written, nothing changes (`503`).

The user's wrong-code lockout is also cleared. The user can then sign in with
the password alone and turn two-factor on again in Settings.

**Ended sessions.** Every session token carries its issue time in milliseconds
(`iat_ms`; older tokens count from the start of their `iat` second). A session
issued at or before `sessions_valid_after` is refused on its next request with
`401 { "code": "SESSION_ENDED", "error": "Your session has ended. Sign in again." }`.
This applies to every sign-in method, wherever a session is accepted: API
routes, screenshot and content links, and the dashboard socket. The admin
route also closes the user's open dashboard sockets at once. The script runs
outside the server process, so an open socket there closes when it next
reconnects. The web app signs out and shows the message on the sign-in page. A
sign-in waiting at the code step also stops working, because two-factor is off.
API tokens are not sessions and are not affected.

A session keeps its original issue time for its whole life. Switching
workspace issues a new token with the same `iat_ms`, so a switch cannot
outlast a reset. A signed screenshot link carries the issue time of the
session that requested it (`iat`, covered by the signature), so links from a
session started after the reset load normally and links from an ended session
are refused. A link without `iat`, or with a changed one, is refused.

### Change Password

`PUT /api/auth/me` with a missing or wrong `current_password` now returns
`403 { "error": "Current password is incorrect", "code": "CURRENT_PASSWORD_INCORRECT" }`
instead of `401`. The web app treats any `401` as an ended session and signed the
user out; now the user stays signed in and sees the message.

## Password changes end sessions

Both password changes use `users.sessions_valid_after`, the same cut-off as a
two-factor reset (see **Ended sessions** above). In each case the new password,
the cut-off and the audit row are written in one transaction. If the audit row
can't be written, nothing changes (`503 AUDIT_UNAVAILABLE`).

**An admin resets a user's password** (`PUT /api/auth/users/:id/password`):

- every session the user holds is ended, whether they signed in by email or by
  mobile number;
- their open dashboard sockets are closed at once with the reason, so their open
  pages sign out;
- the audit row is `password_reset_for_user`, details `target: <email>, sessions ended`.

**A user changes their own password** (`PUT /api/auth/me` with `password`),
including the forced change at first sign-in:

- every other session of the user is ended, and their sockets are closed;
- the current session continues. The response is the user's profile plus
  `token`, a replacement for the session token. It keeps the same session id,
  sign-in method, workspace and fixed end. Its issue time is just after the
  cut-off, so it is the only session that continues. The old token is refused
  from then on;
- the current session's open sockets stay open and switch to the replacement
  token's claims;
- the web app stores the replacement token, and the dashboard socket reads the
  stored token each time it reconnects;
- the audit row is `password_changed`, details
  `self, must_change_password cleared: <true|false>, other sessions ended`.

A refused change (a wrong current password, or a password that is too short)
ends nothing and returns no token. A recovery token
(`scripts/reset-admin.js`) is never ended by the cut-off, so it gets no
replacement.

Screenshot links already open on a page carry the old session's issue time, so
they stop loading. The device list fetches new links when an image fails, and the
device page does the same for its image, both using the replacement token. API tokens are
not sessions and keep working.

## Field-tech app

- Technicians and management sign in with email or mobile number + password on
  the same form, or with a [mobile code](#mobile-code-sign-in) when that is on.
- When mobile code sign-in is off, the app opens on the password form.
- The screens are chosen by the server from the user's roles
  (`field_app_mode`), not by the form used. A user whose only roles are
  `field_technician` gets the visit screens. Everyone else gets the reports.
- Session rules and the SSO-only rule are unchanged. A technician in an
  organization that requires Microsoft sign-in can't use a password, only
  Microsoft in the web app or a mobile code in this app. Until an SMS sender
  exists, codes are not available in production.
- An account that must change its password is told to do so in the web app
  first.
- Two-factor accounts get the same code step as the web app after the
  password or the mobile code (authenticator or recovery code). Two-factor is turned on and off in
  the web app's Settings.

## Logging

Mobile numbers never appear in full in the audit log or the server's console.
They are shown as `***` plus the last three digits:

- failed sign-ins by mobile number: `auth:login_failed`, details
  `***210 (mobile) - Wrong password`;
- successful ones: `auth:login_success`, details
  `<email> (signed in with mobile number)`;
- `admin_create_user`, `phone_changed`, `admin_phone_changed`;
- mobile code sign-ins: `auth:login_success`, details
  `<email> (signed in with mobile code)`; refused ones `auth:login_failed`,
  details `***210 - Wrong or expired mobile code`;
- `phone_verified`, and a failed delivery in the server's console. Codes are
  never logged.

Error responses never repeat the number.
