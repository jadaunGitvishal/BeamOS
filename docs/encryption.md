# Encryption of Data at Rest and in Transit (Ref 2)

This document is BeamOS's evidence for Ref 2. It covers:

- what data BeamOS stores;
- what the **application** encrypts at rest, and how;
- what TLS guarantees in transit;
- how encryption keys are managed.

It follows the style of [docs/entra-auth.md](entra-auth.md) and
[docs/bi-integration.md](bi-integration.md). Every claim cites real code and
real tests, and the gaps are stated plainly.

**Scope.** This document covers the **application layer**: what BeamOS's own
code does. Encrypting the whole database, the disks, backups and the network
underneath is an **infrastructure** decision for each deployment. That
includes MySQL/InnoDB encryption, managed-database encryption, volume
encryption and private networking. Those controls belong with the RFP's
hosting ("Server (Azure)") items. This document says where it depends on
them, but does not try to answer them.

**Summary**

| Requirement | State |
|---|---|
| AES-256 at rest | ✅ **For secrets the app must read back** (TOTP seeds, customer AI keys): AES-256-GCM. ✅ **Verify-only secrets** are one-way hashed instead: passwords (bcrypt); API, SCIM and device tokens and recovery codes (SHA-256). ✅ **Personal data** (names, emails, phone numbers, audit details, field-visit photos and positions): AES-256-GCM with its own keys (§4d). ⚠️ **All other data** (content, telemetry, tickets, proof-of-play) is **not** encrypted by the application. It relies on database/disk encryption, which is an infrastructure control. |
| TLS 1.2+ in transit | ✅ **Whenever BeamOS terminates TLS itself**, TLS 1.0/1.1 are refused and HSTS is sent. ⚠️ **Plain HTTP remains possible by design** for self-hosted LANs. ✅ **App-to-MySQL TLS is available and verified** (`MYSQL_SSL=verify-ca` / `verify-full`, TLS 1.2+, §3d). ⚠️ It is **off by default**, and a remote DB without it logs a start-up warning. |
| Keys in a certified KMS/HSM | ⚠️ **BeamOS has no built-in KMS/HSM integration.** It accepts an **externally supplied** key (`DATA_ENCRYPTION_KEY`), which a deployment can load from Key Vault, Secrets Manager or similar at start-up. The key is then held in process memory. That is not HSM-resident or envelope encryption. |

---

## 1. What data BeamOS stores

Everything below is stored either in the MySQL database or under the data
directory (`DATA_DIR`, [`server/config.js`](../server/config.js)). **BeamOS
never handles card data.** Payments go through Stripe-hosted Checkout and the
billing portal ([`server/routes/stripe.js`](../server/routes/stripe.js)).
BeamOS stores only Stripe's customer and subscription IDs.

| Category | Where | What exactly | Sensitivity | Application-layer protection at rest |
|---|---|---|---|---|
| **User accounts** | `users`, `organization_members`, `workspace_members`, `*_invites` | Email, name, phone (Ref 43), avatar URL, role, plan, Stripe customer/subscription IDs, login provider, SCIM IDs, last login | Personal data | Password: **bcrypt**. TOTP seed: **AES-256-GCM**. Email, name, phone and avatar URL: **AES-256-GCM** (§4d). Everything else is plaintext. |
| **Authentication secrets** | `users.password_hash`, `users.totp_secret_enc`, `totp_recovery_codes`, `api_tokens`, `scim_tokens`, `devices.device_token` | See §2 | Credentials | All hashed or encrypted (§2) |
| **Content** | `content`, `playlists*`, `layouts`, `layout_zones`, `widgets`, `kiosk_pages`, `schedules`, `campaigns`, `content_folders` + **files** in `uploads/content/` | Uploaded images and videos, their metadata, playlists, schedules, widget and kiosk definitions | Customer business data | Plaintext (DB and disk) |
| **Devices** | `devices`, `device_groups*`, `video_walls*`, `device_fingerprints` | Name, IP address, hardware identity (model, serial, MAC, SIM ICCID and provider), install and warranty dates, assignment | Asset data; the IP address is personal-adjacent | Plaintext, except `device_token`, which is SHA-256 hashed |
| **Device telemetry** | `device_telemetry`, `device_status_log`, `device_events`, `device_usage_daily`, `device_network_usage`, `event_loop_lag`, `player_debug_logs` | Battery, storage, RAM, CPU, Wi-Fi SSID and RSSI, uptime, **GPS lat/long of the display** (Ref 32), status history, data usage, players' error logs with their IP address | Operational; **location data** | Plaintext, except the IP address in `player_debug_logs` (§4d) |
| **Screenshots** | `screenshots` + **files** in `uploads/screenshots/` | What a screen was displaying | Can show customer content | Plaintext |
| **Proof-of-play** | `play_logs` | Which content played where and when, for how long | Business/contract data | Plaintext |
| **Field visits** (Ref 43) | `field_visits`, `field_visit_photos` + **files** in `uploads/field-visit-photos/` | Technician, remarks, device metrics, **geotagged photos** (lat/long, accuracy, place name) | Personal data + **location** | Position, accuracy, place name and the photo files: **AES-256-GCM** (§4d). Remarks and metrics are plaintext |
| **Tickets and SLA** | `tickets`, `ticket_escalations`, `outage_history`, `outage_escalations`, `warranty_alerts`, `alert_configs` | Titles, descriptions, status, outage timeline | Operational | Plaintext |
| **SIM inventory** (Ref 65) | `sim_inventory` | ICCID, serial, carrier, notes | Asset data | Plaintext |
| **Audit log** (Ref 17) | `activity_log`, `activity_log_chain` | Who did what, from which IP | Security record | Details and IP address encrypted (§4d); the rest plaintext. **Tamper-evident** SHA-256 hash chain |
| **Branding and AI settings** | `white_labels`, `ai_settings` | Brand name, colours, logo, custom CSS, domain; AI endpoint + **customer API keys** | API keys are credentials | API keys: **AES-256-GCM**; the rest is plaintext |
| **Organisation / tenancy** | `organizations`, `workspaces`, `regions`, `teams*`, `plans`, `app_settings` | Structure, plan, token-lifetime policy (Ref 34), a few operational settings | Low | Plaintext |
| **Database backups** | `server/db/backups/*.sql` (gitignored); `<BACKUP_DIR>/mysql-*.sql.gz` | `mysqldump` snapshots taken before schema migrations and by the migration scripts; nightly dumps by `scripts/backup.sh` ([backup-restore.md](backup-restore.md)) | **Everything above**, including hashes and the encrypted fields | Plaintext SQL. Encrypted fields stay encrypted inside. Treat these files as a full copy of the database. |
| **Instance secrets on disk** | `<CERTS_DIR>/.jwt_secret` (only if `JWT_SECRET` is unset); the TLS key file (`SSL_KEY`) | The JWT signing secret, which also derives the fallback encryption key (§3), and the TLS private key | **Keys** | Filesystem permissions only |
| **On the screen itself** | Android app-private storage (`filesDir/content_cache`); players' local settings | Cached content files; the device's raw `device_token` | Customer content; device credential | App sandbox; encrypted only if the OS encrypts storage (Android 10+ file-based encryption is mandatory; older supported devices such as Android 5.1 may not encrypt at all) |

Data that leaves BeamOS:

- **Email** is sent through Microsoft Graph.
- The optional **data-platform export** (Ref 28) writes NDJSON to the
  customer's S3 bucket, covered by that bucket's own encryption
  ([docs/data-platform-integration.md](data-platform-integration.md)).
- **AI prompts** go to whichever provider the workspace configured.

---

## 2. What the application encrypts or hashes at rest

The complete audit, with every column checked and why each got its verdict, is
in [docs/encryption-coverage-audit.md](encryption-coverage-audit.md).

### 2a. Reversible encryption: `lib/secretbox.js`

This is used only where the server must read the plaintext back.

| Field | Why it must be reversible |
|---|---|
| `users.totp_secret_enc` | The server recomputes TOTP codes from the seed (#100) |
| `ai_settings.api_key_enc` | Sent to the customer's AI provider on each call (#41) |
| `ai_settings.image_api_key_enc` | Same, for the image provider |

How it works ([`server/lib/secretbox.js`](../server/lib/secretbox.js)):

- **Cipher:** AES-256-GCM, Node's built-in `crypto`, which is OpenSSL.
- **IV:** a fresh random 96-bit IV for every encryption.
- **Tag:** a 128-bit authentication tag.
- **Stored format:** `base64(iv ‖ tag ‖ ciphertext)`.
- **Tampering or wrong key:** GCM authentication fails and `decrypt()`
  returns `null`. It never yields garbage plaintext.
- **Key:** see §4.

### 2b. One-way hashing (verify-only secrets)

A secret the server only needs to **check** is never stored in a reversible
form. Leaking the database then yields nothing usable, and there is no key to
steal alongside it.

| Field | Hash |
|---|---|
| `users.password_hash` | bcrypt, cost 10 ([`routes/auth.js`](../server/routes/auth.js)): a slow, salted hash suited to low-entropy passwords |
| `totp_recovery_codes.code_hash` | SHA-256 ([`lib/totp.js`](../server/lib/totp.js)) |
| `api_tokens.token_hash` | SHA-256 ([`middleware/apiToken.js`](../server/middleware/apiToken.js)) |
| `scim_tokens.token_hash` | SHA-256 ([`middleware/scimAuth.js`](../server/middleware/scimAuth.js)) |
| `devices.device_token` | `sha256:` + SHA-256 ([`lib/device-token.js`](../server/lib/device-token.js)). **New in Ref 2 Stage 3.** It was plaintext before. See the migration step below. |

Plain SHA-256 is correct for the tokens because each one is at least 256
random bits, so guessing the preimage isn't feasible. Slow hashing is for
passwords.

**Operator action for existing screens.** Deploying Stage 3 hashes only
tokens issued *after* the deploy. Existing rows stay in plaintext until you
run the one-time backfill:

```bash
node server/scripts/hash-device-tokens.js --dry-run
node server/scripts/hash-device-tokens.js --yes
```

Read the script header first. Three things matter:

- The backfill is irreversible.
- Downgrading past Stage 3 afterwards locks those devices out.
- The pre-migration snapshot it takes contains the plaintext tokens. Delete
  it once the rollout is confirmed.

Screens need no update. They keep the token they already have.

### 2c. What the application does **not** encrypt

Everything else in the §1 table is stored in plaintext **as far as BeamOS's
code is concerned**. That includes:

- content files and metadata
- telemetry, and the GPS position of displays
- screenshots
- proof-of-play
- tickets, field-visit remarks and device notes
- organization names, and who did what and when in the audit log
- backups (apart from the values that are encrypted in the database)

User names, emails, phone numbers, the details and IP addresses in the audit log, and the
photos and positions of field visits **are**
encrypted (§4d), but some personal data also appears in the places above: see ["Personal data in other places"](#personal-data-in-other-places).

Encrypting these at rest is the job of the layers underneath. Each deployment
has to enable them:

- **The database.** Use MySQL/InnoDB tablespace encryption with a keyring
  component, or a managed service's built-in encryption at rest (Azure
  Database for MySQL, Amazon RDS).
- **The disks.** Encrypt the volume holding `DATA_DIR` (uploads, the
  `certs/` folder, `db/backups/`): Azure Disk Encryption / SSE, EBS
  encryption, LUKS or BitLocker.
- **The backups.** Wherever `db/backups/*.sql` or other database backups
  are copied, use encrypted storage.

BeamOS neither enables nor checks any of these. It can't tell from inside the
process whether the disk is encrypted. That is why they appear in the
hosting/infrastructure evidence and not here.

---

## 3. Encryption in transit

### 3a. What BeamOS guarantees (Ref 2 Stage 1)

This applies when certificates exist at `SSL_CERT` / `SSL_KEY`. By default
those are `<DATA_DIR>/certs/cert.pem` and `key.pem`
([`server/config.js`](../server/config.js)). BeamOS then serves HTTPS and
secure WebSockets on `HTTPS_PORT` (default 3443). It also redirects
`http://…:PORT` to `https://` with a 301 ([`server/server.js`](../server/server.js)).

- **TLS 1.2 is the floor, pinned explicitly.** The HTTPS server's options come
  from [`lib/tls-policy.js`](../server/lib/tls-policy.js) `buildSslOptions()`,
  which sets `minVersion: 'TLSv1.2'`.
  - Node 20's default is already TLS 1.2. That default is process-wide,
    though, and can be lowered (`node --tls-min-v1.0`, `NODE_OPTIONS`), and
    it has changed between Node versions. The explicit setting can't be
    lowered that way.
  - TLS 1.3 is negotiated when the client supports it. Cipher suites are
    Node/OpenSSL's defaults.
- **HSTS** (`max-age=31536000; includeSubDomains`) is sent on every request
  that arrived over TLS (`req.secure`). That covers the HTTPS server itself,
  and a **trusted** TLS-terminating proxy that sends `X-Forwarded-Proto:
  https`: Cloudflare, or a LAN reverse proxy on the `trust proxy` list in
  [`config/cloudflareIps`](../server/config/cloudflareIps.js).
  - It is **not** sent over plain HTTP, where it can't be backed up and
    browsers ignore it anyway (RFC 6797 §8.1).
  - It is not sent when an **untrusted** client sets `X-Forwarded-Proto`.
- The **same port and TLS settings** carry the dashboard, the REST API, the
  public API (`st_` tokens), SCIM, and the players' socket.io connections
  (`wss://`).

**Evidence.** [`server/test/tls-policy.test.js`](../server/test/tls-policy.test.js)
has 8 tests, using real TLS handshakes with the exact options production uses:

- TLS 1.0 and 1.1 are **refused** even with the process default lowered to
  TLSv1. A control server proves the test client really can negotiate 1.0 and
  1.1, so the refusal comes from the server's pin, not the client.
- TLS 1.2 and 1.3 are accepted.
- HSTS is present over HTTPS and behind a trusted proxy, and absent over
  plain HTTP and for an untrusted `X-Forwarded-Proto`.
- Removing the pin makes the refusal tests fail.

It was also checked against the real `server.js` started with a certificate.
`openssl s_client -tls1` and `-tls1_1` got a server alert 70
(`protocol_version`). `-tls1_2` and `-tls1_3` connected. The HSTS header and
the HTTP→HTTPS 301 were present. Started without certificates, the server
serves plain HTTP with no HSTS.

### 3b. Plain HTTP is still possible, on purpose

With no certificate files, BeamOS serves **plain HTTP** on `PORT`. This is
intended for self-hosted deployments on a closed LAN. It is not a production
configuration.

> **A production or internet-facing deployment MUST use TLS.** Over plain
> HTTP, credentials cross the network in cleartext, and so does everything
> else: passwords, session JWTs, `st_` and `scim_` tokens, screens'
> `device_token`s, and all content and telemetry.

There are two supported ways to use TLS:

1. **BeamOS terminates TLS.** Put a certificate and key at `SSL_CERT` /
   `SSL_KEY`, or in `<DATA_DIR>/certs/cert.pem` and `key.pem`. BeamOS then
   serves HTTPS on `HTTPS_PORT` with the guarantees in §3a, and redirects
   HTTP.
2. **A reverse proxy or CDN terminates TLS.** This is the pattern in
   [`docker-compose.example.yml`](../docker-compose.example.yml), and how
   public production runs behind Cloudflare. **BeamOS's TLS 1.2 floor does
   not apply to that hop. The proxy's TLS settings do.** Configure it for
   TLS 1.2 minimum: Cloudflare "Minimum TLS Version", nginx
   `ssl_protocols TLSv1.2 TLSv1.3;`, or Azure Application Gateway / Front
   Door TLS policy. Keep the proxy-to-BeamOS hop on a private network, or
   encrypt it too.

Screens must be pointed at an `https://` server URL for their traffic to be
encrypted. The player uses whatever URL it was provisioned with.

### 3c. Outbound connections

| Hop | Transport | Notes |
|---|---|---|
| BeamOS ↔ **MySQL** | ✅ **Verified TLS 1.2+ when `MYSQL_SSL` is set**. ⚠️ Plaintext when it is off (the default) | Covers the app's connection pool, the migration script's connection, and every `mysqldump` the app runs. Off is fine for a DB on the same host or a Unix socket (`MYSQL_SOCKET_PATH`). For a DB on another host, turn it on. See §3d. |
| BeamOS → Microsoft Graph (email), Entra JWKS (SSO / Service Principal / SCIM login checks), Stripe | HTTPS | Fixed `https://` endpoints inside the SDKs (`@azure/msal-node`, `jose`'s remote JWKS, `stripe`) |
| BeamOS → S3 (data-platform export, Ref 28) | HTTPS by default | AWS SDK v3. A custom `DATA_PLATFORM_S3_ENDPOINT` (MinIO, R2) uses whatever scheme it's given. Give it `https://`. |
| BeamOS → customer's AI provider | ⚠️ HTTP or HTTPS | The address may be `http:` or `https:`, because self-hosted setups can use a local model server ([docs/local-ai-setup.md](local-ai-setup.md)). Private addresses need `AI_ALLOWED_PRIVATE_HOSTS`, link-local and cloud metadata addresses are always refused, redirects are not followed, and a saved key goes only to the address it was saved for ([`lib/guarded-fetch.js`](../server/lib/guarded-fetch.js)). An `http://` endpoint sends the workspace's AI API key and prompts **in cleartext**. Use `https://` for anything off the host. |

### 3d. TLS to MySQL (`MYSQL_SSL`)

BeamOS can encrypt and **verify** every connection it makes to MySQL. That
covers the connection pool in [`db/database.js`](../server/db/database.js),
the direct connection in `scripts/migrate-sqlite-to-mysql.js`, and every
`mysqldump`: the pre-migration snapshot, `GET /api/status/backup`, and both
scripts' snapshots. The policy lives in
[`lib/mysql-tls.js`](../server/lib/mysql-tls.js).

| `MYSQL_SSL` | What it guarantees | Use it for |
|---|---|---|
| `off` (default) | No TLS. Behaviour is identical to before this option existed | A DB on the same host, or a Unix socket |
| `verify-ca` | TLS 1.2+. The server's certificate must chain to `MYSQL_SSL_CA`. The hostname is **not** checked | Self-hosted MySQL with its auto-generated certificates, which name `MySQL_Server_<version>_Auto_Generated_Server_Certificate` rather than the host |
| `verify-full` | `verify-ca`, **plus** the certificate must name `MYSQL_HOST` | Managed databases: Azure Database for MySQL Flexible Server, Amazon RDS, and similar |

`MYSQL_SSL_CA` is the path to the CA certificate (PEM). It is **required**
whenever `MYSQL_SSL` is not `off`. There is deliberately **no
"encrypt but don't verify" mode**: TLS without verification doesn't stop an
active man-in-the-middle.

**Setup: Azure Database for MySQL (or another managed DB).**

1. Download the provider's CA bundle as PEM. Azure publishes its root CAs
   (DigiCert Global Root G2, plus Microsoft RSA Root CA 2017 for newer
   servers); combine them into one `.pem` file if the provider says to.
   RDS publishes a per-region bundle.
2. Set `MYSQL_HOST` to the server's **DNS name** (for example,
   `myserver.mysql.database.azure.com`), `MYSQL_SSL=verify-full`, and
   `MYSQL_SSL_CA=/path/to/ca.pem`.
3. Leave `MYSQL_SOCKET_PATH` unset.

**Setup: self-hosted MySQL.**

1. Copy the server's `ca.pem` somewhere the BeamOS process can read it. It
   is in the data directory; find it with `SELECT @@ssl_ca, @@datadir;`. On
   Windows, the data directory is readable only by administrators, so copy
   the file from an elevated shell. It is a public certificate, not a key.
2. Set `MYSQL_SSL=verify-ca` and `MYSQL_SSL_CA=/path/to/ca.pem`. Use
   `verify-full` only if you've issued the server a certificate that names
   the host BeamOS connects to.

**Evidence at start-up.** With TLS on, after the pool is created and before
the server accepts any traffic, BeamOS asks MySQL for that session's cipher
(`SHOW SESSION STATUS LIKE 'Ssl_cipher'`) and logs it:

```
[db] MySQL TLS active: TLS_AES_256_GCM_SHA384 (verify-ca)
```

If the cipher is empty, BeamOS refuses to start.

**Refusing to start.** BeamOS exits with a clear message instead of
connecting when:

- `MYSQL_SSL` is not one of `off`, `verify-ca` or `verify-full`;
- `MYSQL_SSL_CA` is unset, missing or unreadable;
- `MYSQL_SSL` is on together with `MYSQL_SOCKET_PATH`. TLS over a local
  socket is meaningless, so unset one of them;
- `MYSQL_SSL=verify-full` with an **IP address** as `MYSQL_HOST`. The MySQL
  driver (mysql2) can't check a certificate against an IP. For an IP host,
  it passes no server name, and Node then checks the certificate against
  `localhost`. Use the DNS name on the certificate, or `verify-ca`;
- the certificate doesn't verify: wrong CA, or (for `verify-full`) a name
  that doesn't match.

**Warning when it's off.** If `MYSQL_SSL=off`, no socket is used, and
`MYSQL_HOST` is not `localhost`, `127.0.0.1` or `::1`, BeamOS logs one
warning at start-up that DB traffic is unencrypted. It still starts.

**`mysqldump` and the MariaDB client.** The dump runs with the same mode.
With the MySQL client tools (which BeamOS detects from `mysqldump --version`),
`verify-ca` maps to `--ssl-mode=VERIFY_CA` and `verify-full` to
`--ssl-mode=VERIFY_IDENTITY`. The **MariaDB** client can verify the CA only
together with the hostname (`--ssl-verify-server-cert`). So with a MariaDB
`mysqldump`, `verify-full` works and `verify-ca` **fails the dump with a
clear error**. BeamOS never quietly downgrades to an unverified dump. A
failed pre-migration snapshot is logged and boot continues, as before. The
backup endpoint returns an error.

**How the hostname check is enforced.** mysql2 checks the hostname **only**
when its `ssl.verifyIdentity` option is `true`, and ignores a
`checkServerIdentity` passed to it (`startTLS()` in
`node_modules/mysql2/lib/base/connection.js`). `verify-full` sets
`verifyIdentity: true`. `verify-ca` leaves it out.

**Tests.** [`server/test/mysql-tls.test.js`](../server/test/mysql-tls.test.js)
covers the option shapes, the dump arguments for both client flavours, and
every refusal case. With `BEAMOS_TEST_MYSQL_CA` pointing at a local MySQL
server's CA, it also proves against a real server that:

- `verify-ca` connects with a non-empty cipher;
- `verify-full` against the auto-generated certificate is **refused** on
  the hostname, for both `127.0.0.1` and `localhost`;
- a wrong CA is refused;
- `off` connects exactly as before.

Removing `verifyIdentity` makes the `verify-full` cases fail. Setting
`rejectUnauthorized: false` makes the wrong-CA case fail.

**At-rest encryption is unchanged.** This section covers the wire only.
Encrypting the database's files remains an infrastructure control (§2c).

---

## 4. Key management

### 4a. The honest state

- **BeamOS does not integrate with any KMS or HSM.** It does not call Azure
  Key Vault, AWS KMS, Google Cloud KMS or an HSM (PKCS#11) API, and has no
  envelope-encryption scheme.
- There is **one** data-encryption key, used by `lib/secretbox.js` for the
  three fields in §2a. It is resolved **once at start-up** and held in
  process memory. Personal data has its own keys (§4d).

It comes from one of two sources ([`lib/secretbox.js`](../server/lib/secretbox.js)).
The boot log says which one is active (the label only, never the key):
`Data encryption key source: …`.

| Source | When | Key |
|---|---|---|
| `DATA_ENCRYPTION_KEY` (Ref 2 Stage 2) | The env var is set | Used **directly** as the AES-256 key: 64 hex characters, or base64/base64url that decodes to exactly 32 bytes. A set but **invalid** value **stops the server from starting**, rather than quietly falling back. |
| Derived from `JWT_SECRET` (original behaviour) | The env var is unset or empty | `SHA-256(JWT_SECRET + ':secretbox-v1')`, unchanged. If `JWT_SECRET` is also unset, it is generated once and kept in `<CERTS_DIR>/.jwt_secret` on disk. That is the "key in a file on disk" case, and the weakest option. |

### 4b. Connecting a KMS, secret store or HSM

Because the key is **supplied from outside**, a deployment can keep it in a
managed vault and inject it at start-up. BeamOS never sees the vault. It only
sees the resulting environment variable. Examples:

- **Azure App Service or Functions:** set the app setting
  `DATA_ENCRYPTION_KEY=@Microsoft.KeyVault(SecretUri=https://<vault>.vault.azure.net/secrets/<name>/)`,
  with a managed identity that can read the secret.
- **Azure Container Apps:** a secret that references Key Vault, mapped to the
  `DATA_ENCRYPTION_KEY` env var.
- **Kubernetes:** the Secrets Store CSI driver (Azure Key Vault, AWS or GCP
  provider) syncing to a Secret that is exposed as the env var.
- **AWS ECS:** the task definition's `secrets` pulling from Secrets Manager or
  SSM Parameter Store.
- **Anything else:** an entrypoint that fetches the key and then runs `node
  server.js`. For example,
  `export DATA_ENCRYPTION_KEY="$(az keyvault secret show --vault-name … --name … --query value -o tsv)"`.

Generate the key once, inside the vault's tooling or with
`openssl rand -base64 32`.

**What this does and doesn't meet.** It meets "the key is created and stored
in a managed, access-controlled, audited key store, not in a file next to the
app". It does **not** meet "the key never leaves the HSM":

- The AES key is delivered to the BeamOS process and used there, in memory.
- Key Vault Premium or Managed HSM protect it while it's stored, not while
  BeamOS uses it.

If the RFP means HSM-resident keys or envelope encryption, where only a
wrapped data key leaves the HSM and each use goes through KMS, that is **not
built** and would be new work. It would mean adding key IDs to the ciphertext
format and a KMS client per cloud.

### 4c. Rotation

This is about `DATA_ENCRYPTION_KEY`. For the `PII_*` keys, see §4d, "Changing the keys".

There is a single active key, and no key ID is stored in the ciphertext. So
**any key change makes previously encrypted values unreadable**:

- rotating `DATA_ENCRYPTION_KEY`
- rotating `JWT_SECRET` while `DATA_ENCRYPTION_KEY` is unset
- switching an existing deployment from the JWT-derived key to
  `DATA_ENCRYPTION_KEY`

This is the same caveat secretbox has always had for `JWT_SECRET`, carried
forward. Values fail cleanly (`null`), never as garbage:

- **AI keys:** a workspace admin re-enters them.
- **TOTP:** enrolled users sign in with a recovery code and re-enrol. Recovery
  codes are hashed, so they don't depend on the key. This is proven by
  [`test/totp-keyrotation.test.js`](../server/test/totp-keyrotation.test.js).

**There is no re-encryption tool or dual-key read yet.** Plan a key change as
a maintenance event, and tell TOTP users in advance. Setting
`DATA_ENCRYPTION_KEY` separately from `JWT_SECRET` has a practical benefit:
rotating `JWT_SECRET`, which signs out every session, **no longer** destroys
the stored secrets. That is proven by
[`test/secretbox.test.js`](../server/test/secretbox.test.js).

`JWT_SECRET` (session signing), the TLS private key, and the other
integration secrets in `config.js` are **separate** keys. They too come only
from the environment or files and are never stored in the database
([audit](encryption-coverage-audit.md#verdicts-configuration-secrets-not-in-the-database)).
The same vault-injection pattern applies to them.

**Evidence for Stage 2.** [`server/test/secretbox.test.js`](../server/test/secretbox.test.js)
has 9 tests, each run in a fresh process with its own environment:

- With the var **unset**, ciphertexts captured from the **unmodified**
  pre-Stage-2 code still decrypt exactly.
- With it **set**, values round-trip. The key is used directly: an
  independent AES-GCM decrypt with that exact key succeeds. Hex, base64 and
  base64url forms are interchangeable. Rotating `JWT_SECRET` has no effect.
- Any key change yields `null`.
- An invalid key refuses to load, and the error never echoes it.

Separately, all **77 real encrypted rows** in the dev database were
fingerprinted before and after the change (SHA-256 of each decrypted value,
so no plaintext was printed). The results were identical.

### 4d. Keys for personal data (`PII_*`)

Names, emails, phone numbers, and the photos and positions of field visits are stored **only
encrypted**. The keys are
required: without them the server and its scripts refuse to start. BeamOS never makes keys
by itself, and has no default ones. An older database has to be converted once: see
["Converting an existing database"](#converting-an-existing-database).

These keys are separate from `DATA_ENCRYPTION_KEY`, which keeps its job and its values.

| Setting | What it is |
|---|---|
| `PII_ENCRYPTION_KEYS` | One or more `keyId:key` pairs, comma separated |
| `PII_ACTIVE_KEY_ID` | The ID of the key used for new values |
| `PII_LOOKUP_KEY` | A separate key for lookup codes |

Each key is 32 bytes, as 64 hex characters or base64. All three are required. The server
refuses to start on a malformed key, a repeated key ID, an unknown active ID, or a key used
twice (also when it equals `DATA_ENCRYPTION_KEY` or the JWT secret). The message names the
setting, never its value.

The tests use fixed keys that are published in this repository and marked `test-only`. The
server refuses them when `NODE_ENV` is `production`.

**Format.** AES-256-GCM with a new random IV for every value, stored as
`v1:<keyId>:<data>`. The version, the key ID and the column (`table.column`) are
authenticated, so a value copied into another column doesn't decrypt. It isn't tied to its
row: a value copied to another row of the same column does. A wrong key or a damaged value
is an error, never an empty or wrong value.

**Lookup codes.** HMAC-SHA-256, so that a user can be found by email or phone without
decrypting everyone. Emails are trimmed and lowercased; phone numbers are put in
international form, as at sign-in. A bare number gets the country code in
`FIELD_AUTH_DEFAULT_CC`.

An older database compared the readable emails in MySQL (`utf8mb4_0900_ai_ci`). The codes
differ from that:

| Difference between two emails | Before (MySQL) | Now (lookup code) |
|---|---|---|
| Upper or lower case | same | same |
| Accents (`jose` / `josé`), `ß` / `ss`, full-width letters, invisible characters | **same** | **different** |
| Space at the start or end | **different** | **same** |

#### What is encrypted

The list is in [`lib/pii-fields.js`](../server/lib/pii-fields.js):

| Table | Encrypted (`<column>_enc`) | Lookup code (`<column>_lookup`) |
|---|---|---|
| `users` | `email`, `name`, `phone`, `scim_user_name`, `avatar_url` | `email`, `phone` (unique) |
| `workspace_invites`, `team_invites` | `email` | `email` |
| `workspaces` | `billing_contact_email`, `billing_notes` | |
| `outage_escalations`, `ticket_escalations`, `warranty_alerts` | `recipient_email` | |
| `activity_log` | `details`, `ip_address` | |
| `field_visit_photos` | `latitude`, `longitude`, `gps_accuracy_meters`, `place_name` | |
| `player_debug_logs` | `ip` | |

The picture files of field visits are encrypted too: see
["Photos of field visits"](#photos-of-field-visits).

**What is not encrypted:**

- free text in tickets and their comments, the remarks of field visits, and device notes
- organization names, and other names that people type
- content files (`uploads/content/`) and screenshots
- the GPS position of a display (`device_telemetry`): it is equipment data

These rely on the encryption of the database and its disk (§2c). More places are listed under
["Personal data in other places"](#personal-data-in-other-places).

How the values are saved:

- A save writes the encrypted value and its lookup code in one SQL statement. If a value
  can't be encrypted, the save fails. Clearing a value clears both.
- **Emails** are trimmed and lowercased whenever they are saved.
- **Two spellings of one email or number:** the lookup codes are unique for users, so an
  email that differs from an existing one only by outer spaces, or a number that differs
  only in how it is written, is refused as already in use.
- **Length:** MySQL can't check the length of an encrypted value, so BeamOS does. A value
  that is too long gets `400 PII_TOO_LONG`. The limits are the ones the readable columns had.

The encrypted columns are never part of an API response or an export.

**The audit log's tamper check** ([`audit-logging.md`](audit-logging.md#tamper-evidence)) works
as before: `entry_hash` is made from the original text, so encrypting old entries or changing
a key never changes a hash. An entry that can't be decrypted is reported as `unreadable`, with
its row ID. A change that must be audited still fails when its entry can't be saved, and that
includes an entry that can't be encrypted.

**A limit:** `entry_hash` is not secret, and needs no key. Someone with the database can't read
an entry from it, but can test a guess: with the previous hash, the user, the action and the
time, which are readable, they can work out the hash for a guessed `details` and `ip_address`
and compare it. Both have to be guessed exactly and together. That is realistic for entries
with little unknown text, such as a sign-in by a known email from one of a few IP addresses.

#### Photos of field visits

A picture can show people, and phones write a GPS position into it. The files in
`uploads/field-visit-photos/` are therefore encrypted ([`lib/photo-files.js`](../server/lib/photo-files.js)):

- **Format:** AES-256-GCM with the same keys. A file is called `<photo ID>.enc` and starts with
  `beamos-file:v1:<keyId>`. It is bound to its photo ID: files that change places don't open.
- **Saving:** an upload stays in memory until it is encrypted. It is written under a temporary
  name, already encrypted, and then renamed. A readable copy is never on the disk, also not
  after an error.
- **Viewing:** only through the API, which checks the permission first and then decrypts. No
  other address reaches the folder. Browsers are told not to store the picture.
- **Errors:** a missing file gives `404 PHOTO_FILE_MISSING`. A damaged file, one that belongs to
  another photo, or one whose key is missing gives `503 PHOTO_UNREADABLE`. The log names the
  photo's ID.

A position or accuracy that can't be read is `null` in the API, never text.

**Place names** ("Gurugram, Haryana, India") come from OpenStreetMap's Nominatim service. For
that, the technician's position is sent to it, so this is **off by default**. To turn it on, set
`REVERSE_GEOCODE_ENABLED=true`; `NOMINATIM_URL` can point to a server of your own. Place names
that were saved before stay.

#### How the values are read

All reads go through [`lib/pii-read.js`](../server/lib/pii-read.js). API responses keep the
same fields, values and permissions as before.

- Lists show `[unavailable]` for a value that is missing or can't be decrypted (no picture,
  for a picture's address). The log names the table, column and row ID, once per value until
  the server restarts.
- **A sign-in that needs the value fails** with `503 PII_UNAVAILABLE`. A session that is
  already open goes on.
- `[unavailable]` is never saved: a form that sends it back gets `400 PII_UNAVAILABLE_TEXT`.
  (Only the audit log takes any text, so that nobody can keep an entry out of it that way.)
  The audit log names such a user by ID. No email is sent to it.
- The SCIM filter on `displayName` decrypts the names of the organization's members to
  compare them. All other searches use the lookup code.

**To check a database**, run `node scripts/verify-pii-copies.js` in `server/`. It decrypts
every value and photo file, works out every lookup code again, changes nothing, and prints counts,
row IDs and file IDs only. Photos in the database without any file are a warning. Exit code 0 means that everything is right.

**To repair a value**, enter it again in BeamOS, or take the row's `_enc` and `_lookup`
columns from a backup made with the same keys. There is no readable value left to make it
from. A damaged photo file can only come from a backup of the uploads folder. An audit entry can only come from a backup: BeamOS never changes one.

#### Personal data in other places

Encryption covers the columns above. Names, emails or phone numbers can also be in:

| Where | What |
|---|---|
| `organizations.name` | Organizations created before the neutral default name ("Organization 1a2b3c4d") can still be named after the person. They aren't renamed |
| Free text and names that people type | Tickets and their comments, field-visit notes, names of devices, locations, groups, tokens and content |
| Content files and screenshots | Whatever they show |
| Browsers of people who are signed in | Name, email and mobile number. Removed at sign-out, and when the session ends or expires. If the page is closed at that moment: the next time BeamOS is opened there |
| Session tokens from before this change | The email, until the token expires. New tokens have the user ID and role only |
| Data-platform export (S3) | Email addresses in files from before this change, and in new files if `DATA_PLATFORM_EXPORT_USER_EMAILS=true` |
| Messages from the homepage's contact form (only if `CONTACT_FORM_TO` is set) | The visitor's name, email, company, message and IP address, in the email that is sent. BeamOS doesn't save or log them |
| The "Raise request" form | It is a Google form page: Google gets what the user types there, and their IP address. BeamOS itself sends no user details |
| Emails, CSV/Excel/PDF exports and scheduled reports that were sent or downloaded | Names and emails |
| Google, Microsoft, the SCIM identity provider, Stripe, and the email and SMS providers | What a sign-in, a payment or a message needs |
| Older database backups, dumps, snapshots, MySQL binary logs, replicas | Every readable value, from before the conversion |
| **Older backups of the uploads folder** (`content-latest/`, `content-<date>/`, `content-monthly-<month>/`, disk snapshots) | **Readable field-visit photos**, from before the conversion |
| OpenStreetMap, only if `REVERSE_GEOCODE_ENABLED=true` | Where a technician was when a photo was uploaded. Older versions sent this by default |
| SQLite files from before MySQL (`server/db/*.db` and copies) | Every readable value |

Server logs have row IDs and masked values (`a***@example.com`, `***210`). They have no
request bodies, no search text from addresses, no email subjects and nothing about a contact
form's visitor. IP addresses can be in them (a refused display, for example). Log files from
before this change can have more. The command-line scripts in `scripts/` do show the account
that they are run for.

#### Converting an existing database

If the readable columns still exist, **the server refuses to start**, before it changes
anything, and names the scripts below in this order. It never removes the columns by itself.
It also refuses while the folder of field-visit photos has readable pictures. The scripts convert
both, so they need the server's `UPLOADS_DIR` or `DATA_DIR` too, if it is set.

You need MySQL's own `mysqldump`, and free disk space for a backup and for a second copy of
the largest table. In `server/`, with the same settings as the server, including the three
`PII_*` settings:

1. **Stop every BeamOS server** that uses this database, and back up the database and the uploads
   ([`backup-restore.md`](backup-restore.md)).
2. Encrypt, and check:

```bash
node scripts/encrypt-existing-pii.js            # dry run: counts only, writes nothing
node scripts/encrypt-existing-pii.js --apply
node scripts/verify-pii-copies.js               # exit code 0 = everything is right
```

3. Remove the readable columns. This can't be undone, except from a backup:

```bash
node scripts/remove-readable-pii.js             # dry run: counts only
node scripts/remove-readable-pii.js --apply --database=<name>
```

4. Start the server. Sign in, and check some users.
5. **Delete what still has the readable values**, once you no longer need it: older backups of
   the uploads folder (**they still hold readable photos**), older database backups
   and dumps (also the one that step 3 makes), snapshots of the database or its disk, and
   MySQL binary logs. The script doesn't delete any of them. Replicas remove their columns
   when they replay the change, but their own binary logs and backups stay.

`encrypt-existing-pii.js --apply` first brings the tables up to date and records the keys,
as a starting server does. It can be stopped with Ctrl+C, and continues when it is run
again. It doesn't change `updated_at` or any readable value. Two things need a person; it
lists their row IDs and ends with exit code 1:

- **Users with the same email or number as another user**, once spaces and number format
  are ignored. Correct one of the accounts.
- **Values without a lookup code**, such as an old number that isn't a valid phone number.
  Correct the number.

Correct them in the database (`users.email`, `users.phone`), then run it again. The first
time, it stops there before it records the keys.

`remove-readable-pii.js --apply` stops with nothing removed when:

- `--database` isn't exactly the name of the database in the settings
- the keys aren't the ones this database was encrypted with
- anything else is connected to the database, such as a BeamOS server. MySQL shows a user
  without the `PROCESS` privilege only its own connections, so a server that uses another
  MySQL user has to be stopped by you
- one value is missing, different or unreadable
- the backup fails (`mysql-pre-pii-removal-<time>.sql.gz` in `BACKUP_DIR`, or in
  `--backup-dir=<folder>`)

It then locks one table at a time, checks it again, and rebuilds it into a new file, so
that the old values don't stay in the table's file. The space of the old file is given back
to the disk, but not overwritten: encrypt the disk (§2c). If it is interrupted, each table is
either unchanged or done. Run it again: it continues with the rest.

**The photo files** are encrypted one by one, next to the readable ones, so the disk needs room for
a second copy of them. A file is always complete or not there: stop the scripts and run them again
at any time. `remove-readable-pii.js` deletes the readable files last, after every encrypted
file was checked, and compares each one again directly before. The database backup it makes
doesn't have them. Pictures whose visit was deleted are kept too, encrypted as
`<file name>.enc`; they aren't shown anywhere, and you can delete them.

**A large audit log** is handled in small batches, and long steps print their progress every few
seconds. With 200,000 entries, on a development laptop with MySQL on the same machine:

| Step | Time |
|---|---|
| `encrypt-existing-pii.js --apply` | 50 s |
| `verify-pii-copies.js` | 4 s |
| `remove-readable-pii.js --apply`, with its backup | 25 s |
| `reencrypt-pii.js --apply`, with its backup | 61 s |
| `reencrypt-pii.js --retire`, with its backup | 18 s |
| the audit log's tamper check | 4 s |

No step used more than about 125 MB of memory. A database that was converted before the audit
log, or the field visits, were added to the list goes through the same steps again; what is
encrypted already stays as it is.

An older BeamOS version can't run on the converted database. To go back, restore the backup
from step 1 or 3.

`scripts/create-platform-admin.js` and `server/scripts/migrate-sqlite-to-mysql.js` save
encrypted values too, and need the same settings.

#### Checklist for a new live server

1. Make new keys for this server (below). Save them in the secret store **and** in a second
   secure copy that two named people can reach.
2. Set `NODE_ENV=production`, the three `PII_*` settings, `DATA_ENCRYPTION_KEY` and `JWT_SECRET`.
   Every key has its own value.
3. Turn on disk encryption for the database, the uploads folder and the backups, and
   `MYSQL_SSL` if MySQL is on another host.
4. Start the server. The log must say `[pii] keys verified`.
5. If you bring an older database or uploads folder: convert them first (above).
6. Run `node scripts/verify-pii-copies.js`. It must end with exit code 0.
7. Set up the nightly backup of the database **and** the uploads folder. Never put the keys next
   to it. Restore it once as a test, with the keys from the second copy.
8. Leave `REVERSE_GEOCODE_ENABLED`, `CONTACT_FORM_TO` and
   `DATA_PLATFORM_EXPORT_USER_EMAILS` unset, unless you want personal data to go there.
9. Delete the old readable copies, once they are no longer needed: databases, dumps, uploads
   backups, SQLite files, logs.

#### Creating the keys

Run this in a terminal, on a trusted machine:

```bash
cd server
node scripts/generate-pii-keys.js 2027a     # "2027a" is the key ID: any short name
```

It prints the three settings once and stores nothing. It refuses to write to a file or a
pipe. Save them straight away in two places:

1. **The secret store** the servers read from (below).
2. **A second secure copy** outside that store, for example in a password manager vault or
   a sealed envelope in a safe. **Two named people** must be able to reach it, so that one
   person leaving, or one lost account, doesn't lose the keys.

**Never store the keys with the database backups**, in the same bucket, folder or disk.
Whoever has both can read everything. `.env` files are not backups of keys either.

#### Loading them from AWS Secrets Manager

BeamOS doesn't call AWS. The server's start command reads the secret and passes it on in
the environment. Store one secret with three fields named like the settings, and give the
server's IAM role `secretsmanager:GetSecretValue` on that secret only.

On **ECS**, use `secrets` in the task definition, once per setting:

```json
{ "name": "PII_LOOKUP_KEY", "valueFrom": "arn:aws:secretsmanager:<region>:<account>:secret:<name>:PII_LOOKUP_KEY::" }
```

On **EC2**, use a small start script as the systemd `ExecStart` (needs the AWS CLI and
`jq`):

```bash
#!/bin/bash
set -euo pipefail
secret="$(aws secretsmanager get-secret-value --secret-id <name> --query SecretString --output text)"
PII_ENCRYPTION_KEYS="$(jq -er .PII_ENCRYPTION_KEYS <<<"$secret")"
PII_ACTIVE_KEY_ID="$(jq -er .PII_ACTIVE_KEY_ID <<<"$secret")"
PII_LOOKUP_KEY="$(jq -er .PII_LOOKUP_KEY <<<"$secret")"
export PII_ENCRYPTION_KEYS PII_ACTIVE_KEY_ID PII_LOOKUP_KEY
unset secret
cd /opt/beamos/server
exec node server.js
```

If the secret can't be read, the script stops and the server doesn't start. Don't write the
values to a file, and don't add `set -x`, which would log them.

#### The check at startup

The table `pii_key_checks` holds one known text encrypted with each key ID, and one lookup
code. It holds no key and no personal data. Before the server accepts any request:

| Settings | Table | Result |
|---|---|---|
| None | Any | **Refuses to start** |
| Valid | Any, with readable columns left | **Refuses to start**, changes nothing (see "Converting an existing database") |
| Valid | Empty, or every check matches | Records keys seen for the first time, and starts |
| A recorded key ID is missing | Has checks | **Refuses to start** |
| A key is not the recorded one | Has checks | **Refuses to start** |

If it refuses, restore the right keys from the secret store or the second copy. Don't
delete rows from the table to get past it: the server would then run with a key that can't
read its data.

The first start with valid settings ties the database to those keys, so save both copies
**before** that start. A backup restored elsewhere needs the same keys.

#### Changing the keys

Keep these rules in every case:

- **Keep an old key until every backup made with it is deleted**, also backups of the uploads
  folder. Old backups, snapshots and
  MySQL binary logs still need the old encryption key, and a restored old database also needs
  the old lookup key. Store it as safely as the current keys, with a note of the backups that
  need it. Without it, those backups can't be read.
- The scripts run in `server/` with the same settings as the server. They print counts, row
  IDs and key IDs, never a key or a value. Without `--apply` they change nothing.
- `--apply` needs the exact database name, and makes a backup first with `mysqldump`
  (`BACKUP_DIR`, or `--backup-dir=<folder>`).
- "Stop every server" means everything that uses this database. The scripts refuse while they
  see another connection, but without the `PROCESS` privilege MySQL shows them only
  connections of the same MySQL user.

##### Planned change of the encryption key

The servers keep running until step 5.

1. Make a key: `node scripts/generate-pii-keys.js --add 2027b`. Add the printed pair to
   `PII_ENCRYPTION_KEYS`, after the old one. Save it in the second copy too.
2. Restart **every** server, with the old key still active. Now all of them can read values
   made with either key.
3. Set `PII_ACTIVE_KEY_ID=2027b` and restart every server. New values use the new key.
4. Move the old values:

```bash
node scripts/reencrypt-pii.js                             # dry run: values per key ID
node scripts/reencrypt-pii.js --apply --database=<name>
```

   It can be stopped with Ctrl+C and run again. It doesn't change `updated_at`. It also moves the
   photo files, one by one. The backup it makes is of the database only.

5. **Stop every server** and retire the old key. This checks every value again:

```bash
node scripts/reencrypt-pii.js --retire=2027a              # dry run
node scripts/reencrypt-pii.js --retire=2027a --apply --database=<name>
```

   It refuses while a value or a photo file still uses the key. It also refuses when photos in
   the database have no file, because a wrong `UPLOADS_DIR` looks the same. If the files really
   are lost, add `--missing-photos=<number>`.

6. **Before any server starts,** remove the old pair from `PII_ENCRYPTION_KEYS` on every
   server. A server that still has it records the key again when it starts, and step 5 has to
   be repeated.
7. Start the servers and sign in. Keep the old key for the old backups (above).

##### Planned change of the lookup key

All codes change at once, so the servers are stopped for the whole change.

1. Make a key: `node scripts/generate-pii-keys.js --lookup`. Save it in the secret store and
   the second copy, next to the current one.
2. **Stop every server.** Set `PII_NEW_LOOKUP_KEY` to the new key, and leave `PII_LOOKUP_KEY`
   as it is:

```bash
node scripts/change-pii-lookup-key.js                     # dry run
node scripts/change-pii-lookup-key.js --apply --database=<name>
```

3. On every server, set `PII_LOOKUP_KEY` to the new key and remove `PII_NEW_LOOKUP_KEY`.
4. Start the servers. Sign in with an email, and with a mobile code if you use them.

The change happens completely or not at all. After an interruption, run the script again: it
says whether the change was made. A server with the wrong one of the two keys refuses to
start, and says so.

##### A key has leaked, or may have

Whoever has the encryption key **and** the database or a backup can read the values. The
lookup key alone doesn't decrypt anything, but with the database it shows whether a guessed
email or number is in it.

1. **Close the leak:** remove the access that exposed the key, and check who could reach the
   database and its backups. Change the MySQL password if it was in the same place.
2. Change the key as above, without delay. If all keys were kept in one place, change **both**.
   Also change the other secrets that were there (`JWT_SECRET`, `DATA_ENCRYPTION_KEY`: §4c).
3. **Changing the key doesn't protect copies made before.** Delete old backups, snapshots and
   binary logs as soon as you can do without them, including the ones these scripts made.
   Then delete the old key.
4. If someone may also have a copy of the database, treat the names, emails and phone numbers
   in it as exposed. Ask whoever is responsible for privacy whether people have to be told.

##### A person with access to the keys leaves

1. On the same day, remove their access to the secret store, the servers, the database, the
   backups and the second copy. If they were one of the two people who can reach the second
   copy, name another.
2. Change both keys as planned above. They may have a copy of the old ones. If they could also
   reach backups or the database, follow "A key has leaked".
3. Save the new keys in the store and the second copy, and check that both named people can
   open it.

#### If a key is lost

- **An encryption key:** everything encrypted with it is lost for good. There is no way
  around it, and a database backup doesn't help.
- **The lookup key:** the codes can't be made or compared any more, and the server refuses
  to start. The encrypted values themselves stay readable with their own key.

The scripts that change a key need the current one, so they can't replace a lost key.
Restore it from the second copy.

**Tests.** [`pii-crypto.test.js`](../server/test/pii-crypto.test.js),
[`pii-key-check.test.js`](../server/test/pii-key-check.test.js),
[`pii-key-change.test.js`](../server/test/pii-key-change.test.js) (both key changes),
[`field-visit-photo-files.test.js`](../server/test/field-visit-photo-files.test.js) (photos),
[`pii-write-paths.test.js`](../server/test/pii-write-paths.test.js),
[`pii-read-paths.test.js`](../server/test/pii-read-paths.test.js) and
[`pii-existing-data.test.js`](../server/test/pii-existing-data.test.js) (converting an older
database). The last two also search a full `mysqldump` for every value that was saved.

---

## 5. Known gaps

1. **No application-layer encryption of general data** (§2c), except personal data (§4d). This depends on
   the deployment's database and disk encryption.
2. **No KMS/HSM API integration, and no envelope encryption.** The key is
   supplied from outside and held in memory (§4b).
3. **No key rotation tooling for `DATA_ENCRYPTION_KEY`.** A change needs a
   maintenance event (§4c). The keys for personal data can be changed (§4d).
4. **App-to-MySQL TLS is opt-in.** It is off by default, so a remote DB
   stays plaintext until `MYSQL_SSL` is set. BeamOS warns at start-up when
   that happens (§3d). `verify-full` needs a DNS name, not an IP, and a
   MariaDB `mysqldump` supports only `verify-full`.
5. **Plain HTTP is allowed** for LAN self-hosting (§3b). Internet-facing
   deployments must enable TLS.
6. **The TLS floor on the proxy hop is the proxy's responsibility** when a
   proxy or CDN terminates TLS (§3b).
7. **AI endpoints accept `http://`** (§3c).
8. **Existing screens' tokens stay in plaintext until the backfill script is
   run** (§2b).
9. **Instance secrets on disk.** The `.jwt_secret` fallback and the TLS key
   file are protected only by filesystem permissions (§1).
10. **Screens' local storage** is encrypted only where the OS does it (§1).

---

## 6. RFP evidence map

| RFP evidence asked for | Where it is answered |
|---|---|
| **What data is stored** | [§1](#1-what-data-beamos-stores): inventory by category, location and sensitivity, plus what leaves BeamOS |
| **Encryption configuration** | [§2](#2-what-the-application-encrypts-or-hashes-at-rest): algorithms, fields and formats. [§3a](#3a-what-beamos-guarantees-ref-2-stage-1): TLS floor and HSTS. [§4a](#4a-the-honest-state): key sources. [Audit](encryption-coverage-audit.md): column-by-column verdicts |
| **Encryption policy** | [§2b](#2b-one-way-hashing-verify-only-secrets): hash what is verified, encrypt only what must be read back. [§3b](#3b-plain-http-is-still-possible-on-purpose): production MUST use TLS. [§4b](#4b-connecting-a-kms-secret-store-or-hsm)–[§4c](#4c-rotation): key custody and rotation |
| **Data flow** | [§3](#3-encryption-in-transit): every hop, including browser, API client, SCIM and screen ↔ BeamOS, BeamOS ↔ MySQL, Graph, Entra, Stripe, S3 and AI provider, each with its transport |
| **AES-256+ at rest** | [§2a](#2a-reversible-encryption-libsecretboxjs) (AES-256-GCM, for application secrets). Everything else relies on infrastructure ([§2c](#2c-what-the-application-does-not-encrypt)) |
| **TLS 1.2+ in transit** | [§3a](#3a-what-beamos-guarantees-ref-2-stage-1) (guaranteed when BeamOS terminates TLS), [§3b](#3b-plain-http-is-still-possible-on-purpose) (proxy hop), [§3c](#3c-outbound-connections) (outbound hops), [§3d](#3d-tls-to-mysql-mysql_ssl) (verified TLS to MySQL) |
| **Keys in a certified KMS/HSM** | [§4b](#4b-connecting-a-kms-secret-store-or-hsm): supported by supplying the key from the vault. **Not** HSM-resident; see the limits stated there |
| **Server / hosting (Azure) controls** | Out of scope here. Database encryption, disk encryption, networking and backup storage belong to the hosting and infrastructure evidence |
