'use strict';

// scripts/upgrade.sh and scripts/backup.sh with stand-ins for the programs they call, so
// each failure can be produced on purpose. The real dump and the real rsync are covered by
// backup-mysql.test.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const WIN = process.platform === 'win32';
// Windows: Git's own bash ("bash" on the PATH can be WSL).
const GIT = 'C:\\Program Files\\Git';
const BASH = WIN ? `${GIT}\\usr\\bin\\bash.exe` : 'bash';
const skip = WIN && !fs.existsSync(BASH) && 'needs Git Bash';
// The scripts expect POSIX paths.
const px = (p) => (WIN ? p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`) : p);

// What "node scripts/backup-mysql.js <file>" is replaced with. FAKE_DUMP=fail: as when the
// dump fails. Notes the commit that is checked out while it runs.
const FAKE_NODE = `echo "$1 HEAD=$(git rev-parse HEAD 2>/dev/null)" >> "$CALLS"
[ "$FAKE_DUMP" = fail ] && { echo "[backup] mysqldump failed" >&2; exit 1; }
for out; do :; done
echo dump > "$out"`;

function setup(t, fakes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beamos-scripts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  const calls = path.join(dir, 'calls');
  fs.mkdirSync(bin);
  fs.writeFileSync(calls, '');
  for (const [name, body] of Object.entries({ 'fake-node': FAKE_NODE, ...fakes })) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  }
  const PATH = [bin, ...(WIN ? [`${GIT}\\usr\\bin`, `${GIT}\\mingw64\\bin`] : []), process.env.PATH].join(path.delimiter);
  const env = { ...process.env, CALLS: px(calls), NODE_BIN: px(path.join(bin, 'fake-node')) };
  for (const k of Object.keys(env)) if (k.toUpperCase() === 'PATH') delete env[k];   // "Path" on Windows
  env.PATH = PATH;
  const run = (script, args, extra) => {
    fs.writeFileSync(calls, '');
    const r = spawnSync(BASH, [px(script), ...args], { encoding: 'utf8', cwd: dir, env: { ...env, ...extra } });
    return { ...r, calls: fs.readFileSync(calls, 'utf8') };
  };
  return { dir, run };
}

// ---------------------------------------------------------------- upgrade.sh

function upgradeSetup(t) {
  const note = (name) => `echo "${name} $*" >> "$CALLS"`;
  const s = setup(t, { npm: note('npm'), sudo: note('sudo'), curl: 'echo \'{"ok":true}\'' });
  const app = path.join(s.dir, 'app');
  const origin = path.join(s.dir, 'origin.git');
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...a], { cwd: app, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  fs.mkdirSync(path.join(app, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(app, 'server'));
  fs.copyFileSync(path.join(ROOT, 'scripts', 'upgrade.sh'), path.join(app, 'scripts', 'upgrade.sh'));
  fs.writeFileSync(path.join(app, 'server', 'code.txt'), 'old');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'old');
  const oldHead = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(app, 'server', 'code.txt'), 'new');
  git('commit', '-qam', 'new');
  git('tag', 'v9.0.0');
  git('init', '-q', '--bare', origin);
  git('remote', 'add', 'origin', origin);
  git('push', '-q', 'origin', 'v9.0.0');
  git('checkout', '-q', oldHead);
  const backups = path.join(s.dir, 'my backups');
  return {
    oldHead, backups,
    code: () => fs.readFileSync(path.join(app, 'server', 'code.txt'), 'utf8'),
    upgrade: (args = [], extra = {}) => s.run(path.join(app, 'scripts', 'upgrade.sh'), args, { BACKUP_DIR: px(backups), ENV_FILE: 'my settings.env', ...extra }),
  };
}

test('upgrade.sh: a failed backup stops the upgrade before any code changes', { skip }, (t) => {
  const u = upgradeSetup(t);
  const r = u.upgrade([], { FAKE_DUMP: 'fail' });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /backup failed, so the upgrade stopped/);
  assert.equal(u.code(), 'old');
  assert.doesNotMatch(r.calls, /^(npm|sudo) /m);
});

test('upgrade.sh: backs up first, shows the file, then upgrades', { skip }, (t) => {
  const u = upgradeSetup(t);
  const r = u.upgrade();
  assert.equal(r.status, 0, r.stderr);
  const files = fs.readdirSync(u.backups);
  assert.equal(files.length, 1);
  assert.match(files[0], /^mysql-pre-v9\.0\.0-\d{8}-\d{6}\.sql\.gz$/);
  assert.ok(r.stdout.includes(`Database backup: ${px(u.backups)}/${files[0]}`), r.stdout);
  // The old code was still checked out during the dump; ENV_FILE counts from the caller's folder.
  assert.match(r.calls, new RegExp(`^--env-file-if-exists=/.*/my settings\\.env HEAD=${u.oldHead}\\nnpm ci .*\\nsudo systemctl restart`));
  assert.equal(u.code(), 'new');
});

test('upgrade.sh: only --skip-backup skips the backup, with a warning', { skip }, (t) => {
  const u = upgradeSetup(t);
  const typo = u.upgrade(['--skip-backups']);
  assert.equal(typo.status, 1);
  assert.match(typo.stderr, /unknown option/);
  assert.equal(u.code(), 'old');

  const r = u.upgrade(['--skip-backup', 'v9.0.0'], { FAKE_DUMP: 'fail' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /WARNING: --skip-backup: NO database backup/);
  assert.doesNotMatch(r.calls, /--env-file/);
  assert.ok(!fs.existsSync(u.backups));
  assert.equal(u.code(), 'new');
});

// ---------------------------------------------------------------- backup.sh, uploads part

// Copies, then exits with FAKE_MIRROR or FAKE_SNAPSHOT (the call with --link-dest).
const FAKE_RSYNC = `code="$FAKE_MIRROR"
for a; do case "$a" in --link-dest=*) code="$FAKE_SNAPSHOT" ;; esac; done
src="\${@: -2:1}"; dst="\${@: -1}"
mkdir -p "$dst" && cp -r "$src." "$dst"
exit "\${code:-0}"`;

function backupSetup(t) {
  const s = setup(t, { rsync: FAKE_RSYNC });
  const uploads = path.join(s.dir, 'uploads');
  const backups = path.join(s.dir, 'backups');
  fs.mkdirSync(uploads);
  fs.mkdirSync(backups);
  fs.writeFileSync(path.join(uploads, 'picture.txt'), 'content');
  const oldDump = path.join(backups, 'mysql-20200101-030000.sql.gz');
  fs.writeFileSync(oldDump, 'old');
  fs.utimesSync(oldDump, new Date('2020-01-01'), new Date('2020-01-01'));
  for (let i = 1; i <= 9; i++) fs.mkdirSync(path.join(backups, `content-2020010${i}-0300`));
  const list = (re) => fs.readdirSync(backups).filter((f) => re.test(f));
  return {
    oldDumpKept: () => fs.existsSync(oldDump),
    oldSnapshots: () => list(/^content-2020/).length,
    newDumps: () => list(/^mysql-(?!2020).*\.sql\.gz$/).length,
    newSnapshots: () => list(/^content-(?!2020|latest)/).length,   // daily + monthly
    backup: (extra) => s.run(path.join(ROOT, 'scripts', 'backup.sh'), [], { SCREENTINKER_DIR: px(ROOT), BACKUP_DIR: px(backups), UPLOADS: px(uploads), ENV_FILE: '/none', ...extra }),
  };
}

for (const part of ['FAKE_MIRROR', 'FAKE_SNAPSHOT']) {
  test(`backup.sh: uploads failure (${part}): the dump is kept, exit 1, nothing older deleted`, { skip }, (t) => {
    const b = backupSetup(t);
    const r = b.backup({ [part]: '23' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /uploaded files were not fully backed up \(the database dump mysql-\S+\.sql\.gz is good\)/);
    assert.equal(b.newDumps(), 1);
    assert.equal(b.newSnapshots(), 0, 'an incomplete snapshot was left behind');
    assert.ok(b.oldDumpKept());
    assert.equal(b.oldSnapshots(), 9);
  });
}

test('backup.sh: both parts fail: the message says so', { skip }, (t) => {
  const r = backupSetup(t).backup({ FAKE_MIRROR: '23', FAKE_DUMP: 'fail' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no database dump was made; the uploaded files were not fully backed up\./);
});

test('backup.sh: a file that vanished during the copy (rsync 24) is a success', { skip }, (t) => {
  const b = backupSetup(t);
  const r = b.backup({ FAKE_MIRROR: '24', FAKE_SNAPSHOT: '24' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(b.newDumps(), 1);
  assert.equal(b.newSnapshots(), 2);
  assert.ok(!b.oldDumpKept());
  assert.ok(b.oldSnapshots() < 9);
});
