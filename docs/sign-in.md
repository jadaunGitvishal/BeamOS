# Sign-in with email or mobile number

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
   `POST /api/auth/totp/verify`;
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
- `GET /api/auth/users` includes `phone` only for platform admins.
- `GET /api/auth/me` includes the caller's own `phone`.

Member exports don't include numbers.

### `GET /api/auth/config`

Two new fields: `phone_default_country_code` (the default for the selectors)
and `field_otp_enabled` (whether the field-tech app's phone + code sign-in is
available).

### `GET /api/auth/me`

Two new fields: `phone`, and `field_app_mode` (`technician` or `management`,
see below).

## Field-tech app

- Technicians and management sign in with email or mobile number + password on
  the same form. The phone + code sign-in is unchanged and still offered when
  it is available.
- When the code sign-in is unavailable (`FIELD_OTP_ENABLED` off, or
  production), the app opens on the password form.
- The screens are chosen by the server from the user's roles
  (`field_app_mode`), not by the form used. A user whose only roles are
  `field_technician` gets the visit screens. Everyone else gets the reports.
- Session rules and the SSO-only rule are unchanged. A technician in an
  organization that requires Microsoft sign-in can't use a password.
- An account that must change its password is told to do so in the web app
  first.

## Logging

Mobile numbers never appear in full in the audit log or the server's console.
They are shown as `***` plus the last three digits:

- failed sign-ins by mobile number: `auth:login_failed`, details
  `***210 (mobile) - Wrong password`;
- successful ones: `auth:login_success`, details
  `<email> (signed in with mobile number)`;
- `admin_create_user`, `phone_changed`, `admin_phone_changed`;
- the field-tech placeholder code log line.

Error responses never repeat the number.
