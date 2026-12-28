#!/usr/bin/env node
'use strict';

// Dumps the MySQL database to a compressed file. scripts/backup.sh runs this every night.
//
//   node --env-file-if-exists=.env scripts/backup-mysql.js <output.sql.gz>
//
// - Uses the server's own MYSQL_* settings (config.js) and the same verified TLS
//   (lib/mysql-tls.js).
// - The password reaches mysqldump through its environment (MYSQL_PWD), never the command
//   line, and is never printed.
// - Writes "<output>.partial" with mode 0600 and renames it only after mysqldump succeeded
//   AND the finished file reads back completely, so <output> is always a good dump.
// - Any problem: the partial file is removed and the exit code is 1.

const fs = require('fs');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const mysqlTls = require('../lib/mysql-tls');

// mysqldump's last line (needs --comments). Missing = the dump was cut short.
const TRAILER = /^-- Dump completed/m;

function dumpArgs(config, flavour) {
  return [
    // As the server connects: the socket when one is set, else TCP ("localhost" would
    // otherwise make the client pick its own socket).
    ...(config.mysqlSocketPath
      ? [`--socket=${config.mysqlSocketPath}`]
      : ['--protocol=TCP', `--host=${config.mysqlHost}`, `--port=${config.mysqlPort}`]),
    `--user=${config.mysqlUser}`,
    ...mysqlTls.mysqldumpTlsArgs(config, flavour),
    '--single-transaction',
    '--routines',
    '--triggers',
    '--comments',
    '--default-character-set=utf8mb4',
    // Not used by BeamOS; dumping them needs the global PROCESS privilege.
    '--no-tablespaces',
    // Otherwise a dump from a server with GTIDs on can't be restored without admin rights.
    ...(flavour === 'mysql' ? ['--set-gtid-purged=OFF'] : []),
    config.mysqlDatabase,
  ];
}

// Decompresses the whole file (which checks its CRC) and looks for the trailer at the end.
async function verifyDump(file) {
  let tail = '';
  try {
    await pipeline(fs.createReadStream(file), zlib.createGunzip(), async (source) => {
      for await (const chunk of source) tail = (tail + chunk.toString('latin1')).slice(-1024);
    });
  } catch (e) {
    throw new Error(`the dump file is damaged: ${e.message}`);
  }
  if (!TRAILER.test(tail)) throw new Error('the dump is incomplete (no "Dump completed" line at the end)');
}

// command / prefixArgs / flavour are for tests (a stand-in for mysqldump).
async function backupDatabase(config, outPath, { command = 'mysqldump', prefixArgs = [], flavour } = {}) {
  mysqlTls.validateMysqlTls(config);
  if (fs.existsSync(outPath)) throw new Error(`${outPath} already exists`);
  const args = dumpArgs(config, flavour || await mysqlTls.detectMysqldumpFlavour());
  const partial = `${outPath}.partial`;

  // 'wx': never write into an existing file, whose permissions could be wider.
  const file = fs.createWriteStream(partial, { flags: 'wx', mode: 0o600, flush: true });
  await new Promise((resolve, reject) => file.once('open', resolve).once('error', reject));
  let child;
  const onSignal = () => {
    if (child) child.kill();
    fs.rmSync(partial, { force: true });
    process.exit(1);
  };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(s, onSignal);
  try {
    child = spawn(command, [...prefixArgs, ...args], {
      env: { ...process.env, MYSQL_PWD: config.mysqlPassword },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    const exited = new Promise((resolve) => {
      child.once('error', (e) => resolve(`could not run mysqldump: ${e.message}`));
      child.once('close', (code, signal) => resolve(code === 0 ? null : `mysqldump failed (${signal || `exit ${code}`}): ${stderr.trim()}`));
    });
    const written = pipeline(child.stdout, zlib.createGzip(), file).then(() => null, (e) => {
      child.kill();
      return `could not write the dump: ${e.message}`;
    });
    const [writeProblem, dumpProblem] = await Promise.all([written, exited]);
    if (writeProblem || dumpProblem) throw new Error(writeProblem || dumpProblem);
    await verifyDump(partial);
    fs.renameSync(partial, outPath);
  } catch (e) {
    file.destroy();
    fs.rmSync(partial, { force: true });
    throw e;
  } finally {
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.removeListener(s, onSignal);
  }
}

if (require.main === module) {
  // config.js creates a JWT secret file when none is set. A backup needs no such secret
  // and must not create one.
  if (!process.env.JWT_SECRET) process.env.JWT_SECRET = 'not-used-by-backup';
  const outPath = process.argv[2];
  (async () => {
    if (!outPath) throw new Error('usage: backup-mysql.js <output.sql.gz>');
    await backupDatabase(require('../config'), outPath);
  })().catch((e) => {
    console.error(`[backup] ${e.message}`);
    process.exitCode = 1;
  });
}

module.exports = { backupDatabase, dumpArgs, verifyDump };
