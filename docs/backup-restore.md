# Backup and restore

A full backup of a BeamOS server is three separate things:

| What | Backed up by |
|---|---|
| The MySQL database | `scripts/backup.sh`, or Amazon RDS snapshots |
| Uploaded files (`server/uploads/`) | `scripts/backup.sh` |
| Settings and keys (`.env`, `JWT_SECRET`, `DATA_ENCRYPTION_KEY`, `PII_*`, ...) | **You**, in a secret store. Never together with the database backups |

`backup.sh` never copies `.env` files or keys. A backup that holds both the encrypted
values and their key protects nothing. Without the keys, though, the encrypted values in a
restored database can't be read, so keep a safe copy of them somewhere else
([encryption.md](encryption.md#4-key-management)).

The photos of field visits are in the uploads folder, encrypted (`field-visit-photos/*.enc`), and
the backup copies them like every other file. They need the `PII_*` keys too.
**Uploads backups from before these photos were encrypted still hold readable photos.** Delete
them when you no longer need them ([encryption.md](encryption.md#photos-of-field-visits)).

## Nightly backup

Needs `node`, `rsync` and the MySQL client tools (`mysqldump`).

Add the script to the crontab of **the user the server runs as**. Only the user that makes
a dump can read it.

```
0 3 * * * SCREENTINKER_DIR=/opt/beamos /opt/beamos/scripts/backup.sh
```

| Setting | Default | Meaning |
|---|---|---|
| `SCREENTINKER_DIR` | `/opt/screentinker` | Install folder |
| `BACKUP_DIR` | `<install>/backups` | Where backups go. Use another disk, or copy them off the server |
| `UPLOADS` | `<install>/server/uploads` | Uploaded files. Set it if the server uses `DATA_DIR` or `UPLOADS_DIR` |
| `ENV_FILE` | `<install>/server/.env` | File with the server's `MYSQL_*` settings |
| `NODE_BIN` | `node` | Full path to node, if cron can't find it |
| `DB_KEEP_DAYS` | 30 | Days a database dump is kept |
| `DAILY_KEEP`, `MONTHLY_KEEP` | 7, 12 | Upload snapshots kept |

**The database settings.** The dump uses the server's own `MYSQL_*` settings, including
[`MYSQL_SSL`](encryption.md#3d-tls-to-mysql-mysql_ssl). Cron can't see settings written as
`Environment=` lines in a systemd unit. Move them to a file that only the service user can
read, load it in the unit with `EnvironmentFile=`, and point `ENV_FILE` at the same file.

**Database privileges.** The MySQL user needs `SELECT`, `SHOW VIEW` and `TRIGGER` on the
database. Without `TRIGGER`, mysqldump leaves triggers out without an error. If you add
stored routines that belong to another MySQL user, it also needs `SHOW_ROUTINE`.

### What it makes

- `mysql-<date>-<time>.sql.gz`: one compressed `mysqldump` per run, a consistent copy taken
  while the server runs, with triggers and routines.
- `content-latest/`, `content-<date>/`, `content-monthly-<month>/`: the uploaded files.
- `backup.log`: what happened.

A dump is written as `….sql.gz.partial`. It gets its real name only after mysqldump
succeeded and the file was read back and found complete. So every `mysql-*.sql.gz` is a
finished dump.

If any part fails, the script exits with code 1, says which part, writes the reason to
`backup.log`, and deletes nothing older:

- **The dump fails:** the uploads are still copied.
- **Copying the uploads fails:** the database dump is kept and is good. No incomplete
  uploads snapshot is left behind.

A file that disappears during the copy is normal on a running server and is not a failure.
Watch for failures: cron mails the message, or check `backup.log`.

The dump is compressed, **not encrypted**. It holds everything in the database. Keep
`BACKUP_DIR` on an encrypted disk, and encrypt copies that leave the server.

The Docker image has no `mysqldump` or `rsync`. Run the script on the host or on another
machine that can reach the database, or use your database service's own backups.

## Before an upgrade

`scripts/upgrade.sh` makes a database dump before it changes any code, and shows its name:
`mysql-pre-<release>-<date>-<time>.sql.gz` in `BACKUP_DIR`. If the dump fails, the upgrade
stops and no code is changed. It uses `ENV_FILE`, `NODE_BIN` and `BACKUP_DIR` as above.
The nightly script later deletes these dumps by the same `DB_KEEP_DAYS` rule, so move one
elsewhere to keep it longer. Uploaded files are not part of this dump.

`scripts/upgrade.sh --skip-backup` upgrades without a dump and prints a warning. Use it
only for a fresh install with no data yet, or when you have just taken an RDS snapshot and
it has finished.

An upgrade is run by the script of the version you are leaving. Older versions of
`upgrade.sh` don't back up MySQL, so make a dump yourself before the first upgrade to a
version that does.

## Restore

Restore into a **new** database first. Check it, then switch the server to it. The old
database stays untouched until you are sure.

1. Create an empty database:

   ```sql
   CREATE DATABASE beamos_restored CHARACTER SET utf8mb4;
   ```

   The MySQL user needs all privileges on it.

2. Load the dump. `mysql` asks for the password:

   ```bash
   set -o pipefail
   gunzip -c backups/mysql-20260101-030000.sql.gz \
     | mysql --default-character-set=utf8mb4 -h <host> -u <user> -p beamos_restored
   ```

   Stop here if it reports an error. If the server uses `MYSQL_SSL`, add the matching
   options: `--ssl-ca=<file>` with `--ssl-mode=VERIFY_CA` or `VERIFY_IDENTITY`.

3. Compare the number of tables, and the row counts of the main ones (`users`, `devices`,
   `content`, `playlists`), with what you expect.

4. Stop the server. Put back the uploads you need:

   ```bash
   rsync -a backups/content-<date>/ server/uploads/
   ```

5. Set `MYSQL_DATABASE=beamos_restored`. Make sure the server has the **same**
   `JWT_SECRET` and encryption keys (`DATA_ENCRYPTION_KEY`, `PII_*`) as when the backup was
   made, and start it. If the database or the uploads are from before personal data was
   encrypted, the server refuses to start until they are converted:
   [encryption.md](encryption.md#converting-an-existing-database).

6. Sign in, and check that screens reconnect. Remove the old database only after that.

Practise this from time to time. A backup that was never restored is not yet proven.

## Amazon RDS

If the database runs on Amazon RDS, its snapshots are the simpler choice for the database:

- **Automated backups** take a daily snapshot and allow a restore to any second within the
  retention period (up to 35 days). Check that retention is not 0, which turns them off.
- **Manual snapshots** stay until you delete them. Take one before an upgrade.
- Turn on **storage encryption** when you create the instance. Its snapshots are then
  encrypted too. It can't be switched on later; you would copy a snapshot with encryption
  and restore from that.

A restore always creates a **new** instance. Check it, then set `MYSQL_HOST` to its address
and restart the server.

RDS snapshots don't include the uploaded files or the keys. The `uploads` folder still
needs its own backup (`backup.sh`, or snapshots of its disk). A `mysqldump` as well is
useful as a copy outside the AWS account.
