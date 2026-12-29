'use strict';

// scripts/backup-mysql.js and ../scripts/backup.sh: a failed or incomplete dump must never
// look like a good one, and must not cost an older backup.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const { backupDatabase, dumpArgs } = require('../scripts/backup-mysql');

const ROOT = path.join(__dirname, '..', '..');
const PASSWORD = 'example-password-for-this-test';
const CONFIG = {
  mysqlHost: 'db.example', mysqlPort: 3307, mysqlUser: 'someone', mysqlPassword: PASSWORD,
  mysqlDatabase: 'somedb', mysqlSocketPath: '', mysqlSsl: 'off', mysqlSslCa: '',
};

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beamos-backup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A stand-in for mysqldump: runs `body` in node.
function fakeDump(dir, body) {
  const file = path.join(dir, 'fake-mysqldump.js');
  fs.writeFileSync(file, body);
  return { command: process.execPath, prefixArgs: [file], flavour: 'mysql' };
}
const leftovers = (dir) => fs.readdirSync(dir).filter((f) => f.startsWith('out'));

test('dump arguments: consistent, with triggers and routines, no password', () => {
  const args = dumpArgs(CONFIG, 'mysql');
  for (const a of ['--single-transaction', '--routines', '--triggers', '--host=db.example', '--port=3307', '--user=someone']) assert.ok(args.includes(a), a);
  assert.equal(args.at(-1), 'somedb');
  assert.ok(!args.join(' ').includes(PASSWORD));
  assert.ok(dumpArgs({ ...CONFIG, mysqlSocketPath: '/run/mysqld.sock' }, 'mysql').includes('--socket=/run/mysqld.sock'));
  // MariaDB's client doesn't know this option.
  assert.ok(!dumpArgs(CONFIG, 'mariadb').some((a) => a.startsWith('--set-gtid')));
});

test('dump arguments: same verified TLS as the server', () => {
  const tls = { ...CONFIG, mysqlSsl: 'verify-full', mysqlSslCa: '/ca.pem' };
  assert.ok(dumpArgs(tls, 'mysql').includes('--ssl-mode=VERIFY_IDENTITY'));
  assert.ok(dumpArgs(tls, 'mysql').includes('--ssl-ca=/ca.pem'));
  assert.throws(() => dumpArgs({ ...tls, mysqlSsl: 'verify-ca' }, 'mariadb'), /not supported/);
});

test('a complete dump: compressed, private, password only in the environment', async (t) => {
  const dir = tempDir(t);
  const out = path.join(dir, 'out.sql.gz');
  await backupDatabase(CONFIG, out, fakeDump(dir, `
    const ok = process.env.MYSQL_PWD === ${JSON.stringify(PASSWORD)} && !process.argv.join(' ').includes(process.env.MYSQL_PWD);
    console.log(ok ? 'password ok' : 'password wrong');
    console.log('-- Dump completed on today');`));
  assert.match(zlib.gunzipSync(fs.readFileSync(out)).toString(), /^password ok/);
  assert.deepEqual(leftovers(dir), ['out.sql.gz']);
  if (process.platform !== 'win32') assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  await assert.rejects(backupDatabase(CONFIG, out, fakeDump(dir, '')), /already exists/);
});

test('a failed or cut-short dump leaves no file', async (t) => {
  const dir = tempDir(t);
  const out = path.join(dir, 'out.sql.gz');
  const run = (body) => backupDatabase(CONFIG, out, fakeDump(dir, body));
  await assert.rejects(run(`console.log('-- Dump completed'); console.error('Got error: 1045'); process.exitCode = 2;`), /exit 2.*Got error: 1045/);
  await assert.rejects(run(`console.log('CREATE TABLE t (id INT);');`), /incomplete/);
  await assert.rejects(run(''), /incomplete/);
  await assert.rejects(backupDatabase(CONFIG, out, { command: path.join(dir, 'no-such-program'), flavour: 'mysql' }), /could not run mysqldump/);
  assert.deepEqual(leftovers(dir), []);
});

const has = (cmd) => spawnSync(cmd, ['--version']).status === 0;
const realTools = has('mysqldump') && has('mysql');

test('a real dump restores: rows, emoji, routine', { skip: !realTools && 'needs the MySQL client tools' }, async (t) => {
  const config = require('../config');
  const mysql = require('mysql2/promise');
  const mysqlTls = require('../lib/mysql-tls');
  const { assertSafeTestDb } = require('../lib/test-db-guard');
  const tag = require('crypto').randomBytes(4).toString('hex');
  const src = `beamos_test_bk_${tag}`;
  const dst = `beamos_test_bk_${tag}_restored`;
  for (const database of [src, dst]) assertSafeTestDb({ database, user: config.mysqlUser });
  const conn = await mysql.createConnection({
    host: config.mysqlHost, port: config.mysqlPort, user: config.mysqlUser, password: config.mysqlPassword,
    ...(config.mysqlSocketPath && { socketPath: config.mysqlSocketPath }), ssl: mysqlTls.mysqlSslOptions(config),
  });
  t.after(async () => {
    for (const database of [src, dst]) await conn.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await conn.end();
  });
  await conn.query(`CREATE DATABASE \`${src}\``);
  await conn.query(`CREATE DATABASE \`${dst}\``);
  await conn.query(`CREATE TABLE \`${src}\`.t (id INT PRIMARY KEY, v VARCHAR(50)) DEFAULT CHARSET=utf8mb4`);
  await conn.query(`INSERT INTO \`${src}\`.t VALUES (1, 'plain'), (2, 'emoji 😀')`);
  await conn.query(`CREATE PROCEDURE \`${src}\`.p() SELECT 1`);
  // Needs log_bin_trust_function_creators on a server with binary logging.
  const trigger = await conn.query(`CREATE TRIGGER \`${src}\`.trg BEFORE INSERT ON \`${src}\`.t FOR EACH ROW SET NEW.v = UPPER(NEW.v)`).then(() => 1, (e) => {
    if (e.errno !== 1419) throw e;
    t.diagnostic('this server does not let the test user create triggers: trigger not checked');
    return 0;
  });

  const out = path.join(tempDir(t), 'out.sql.gz');
  await backupDatabase({ ...config, mysqlDatabase: src }, out);
  const restore = spawnSync('mysql', [
    '--protocol=TCP', `--host=${config.mysqlHost}`, `--port=${config.mysqlPort}`, `--user=${config.mysqlUser}`,
    '--default-character-set=utf8mb4', dst,
  ], { input: zlib.gunzipSync(fs.readFileSync(out)), env: { ...process.env, MYSQL_PWD: config.mysqlPassword } });
  assert.equal(restore.status, 0, String(restore.stderr));

  const [rows] = await conn.query(`SELECT v FROM \`${dst}\`.t ORDER BY id`);
  assert.deepEqual(rows.map((r) => r.v), ['plain', 'emoji 😀']);
  const [[{ p }]] = await conn.query('SELECT COUNT(*) AS p FROM information_schema.routines WHERE routine_schema = ?', [dst]);
  assert.equal(Number(p), 1);
  const [[{ g }]] = await conn.query('SELECT COUNT(*) AS g FROM information_schema.triggers WHERE trigger_schema = ?', [dst]);
  assert.equal(Number(g), trigger);
});

test('backup.sh: a failed dump exits 1 and deletes nothing', { skip: (process.platform === 'win32' || !has('rsync')) && 'needs bash and rsync' }, (t) => {
  const dir = tempDir(t);
  const bin = path.join(dir, 'bin');
  const uploads = path.join(dir, 'uploads');
  const backups = path.join(dir, 'backups');
  for (const d of [bin, uploads, backups]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(uploads, 'picture.txt'), 'content');
  // The encrypted files of field-visit photos (lib/photo-files.js).
  const photo = Buffer.concat([Buffer.from('beamos-file:v1:k1\n'), require('crypto').randomBytes(200)]);
  fs.mkdirSync(path.join(uploads, 'field-visit-photos'));
  fs.writeFileSync(path.join(uploads, 'field-visit-photos', 'ph1.enc'), photo, { mode: 0o600 });
  const old = ['mysql-20200101-030000.sql.gz', 'remote_display-20200101-0300.db'];
  for (const f of old) {
    fs.writeFileSync(path.join(backups, f), 'old');
    fs.utimesSync(path.join(backups, f), new Date('2020-01-01'), new Date('2020-01-01'));
  }
  for (let i = 1; i <= 9; i++) fs.mkdirSync(path.join(backups, `content-2020010${i}-0300`));
  const oldContent = () => fs.readdirSync(backups).filter((f) => f.startsWith('content-2020')).length;
  const dumps = () => fs.readdirSync(backups).filter((f) => f.startsWith('mysql-'));

  const run = (fakeBody) => {
    fs.writeFileSync(path.join(bin, 'mysqldump'), `#!/bin/sh\n[ "$1" = --version ] && { echo 'mysqldump  Ver 8.0'; exit 0; }\n${fakeBody}\n`, { mode: 0o755 });
    return spawnSync('bash', [path.join(ROOT, 'scripts', 'backup.sh')], {
      encoding: 'utf8',
      env: {
        ...process.env, PATH: `${bin}:${process.env.PATH}`, SCREENTINKER_DIR: ROOT, BACKUP_DIR: backups, UPLOADS: uploads,
        ENV_FILE: path.join(dir, 'none'), NODE_BIN: process.execPath, MYSQL_PASSWORD: PASSWORD, MYSQL_SSL: 'off',
      },
    });
  };

  for (const bad of ['echo "-- half"; exit 2', 'echo "-- half"; exit 0']) {
    const r = run(bad);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /backup failed/);
    assert.deepEqual(dumps(), [old[0]]);
    assert.ok(fs.existsSync(path.join(backups, old[1])));
    assert.equal(oldContent(), 9);
  }

  const good = run('echo "-- Dump completed on today"');
  assert.equal(good.status, 0, good.stderr);
  assert.equal(dumps().length, 1);
  assert.notEqual(dumps()[0], old[0]);
  assert.equal(fs.statSync(path.join(backups, dumps()[0])).mode & 0o777, 0o600);
  assert.ok(!fs.existsSync(path.join(backups, old[1])));
  assert.ok(oldContent() < 9);
  assert.equal(fs.readFileSync(path.join(backups, 'content-latest', 'picture.txt'), 'utf8'), 'content');
  const snapshots = fs.readdirSync(backups).filter((f) => /^content-(?!2020010)/.test(f));
  assert.ok(snapshots.length >= 2, snapshots.join());
  for (const s of snapshots) assert.ok(fs.readFileSync(path.join(backups, s, 'field-visit-photos', 'ph1.enc')).equals(photo), s);
  assert.ok(!fs.readFileSync(path.join(backups, 'backup.log'), 'utf8').includes(PASSWORD));
});
