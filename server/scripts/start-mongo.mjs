// Starts a local MongoDB for development, with no installation step.
//
// `mongodb-memory-server` (a dev dependency, used by the tests) downloads a
// real `mongod` binary into node_modules. This runs that same binary as an
// ordinary server on port 27017, pointed at `server/.mongo-data` so the data
// survives a restart — unlike the tests, which throw their database away.
//
//   npm run mongo:dev
//
// This is a stopgap for developing before MongoDB Atlas is set up, not a way to
// run in production. See README section 1.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cacheDir = path.join(
  serverDir,
  'node_modules',
  '.cache',
  'mongodb-memory-server',
);

const binary = fs.existsSync(cacheDir)
  ? fs
      .readdirSync(cacheDir)
      .filter((name) => name.startsWith('mongod'))
      .map((name) => path.join(cacheDir, name))
      .find((file) => fs.statSync(file).isFile())
  : undefined;

if (!binary) {
  console.error(
    'No mongod binary found. Run `npm install` (which installs\n' +
      'mongodb-memory-server), then `npm test` once to download it.',
  );
  process.exit(1);
}

const dataDir = path.join(serverDir, '.mongo-data');
fs.mkdirSync(dataDir, { recursive: true });

console.log(`[mongo:dev] ${path.basename(binary)}`);
console.log(`[mongo:dev] data in ${dataDir}`);
console.log('[mongo:dev] listening on mongodb://127.0.0.1:27017');

const mongod = spawn(binary, ['--dbpath', dataDir, '--port', '27017'], {
  stdio: 'inherit',
});

mongod.on('exit', (code) => process.exit(code ?? 0));

// Ctrl-C should stop the database, not orphan it holding a lock on the data
// directory — which would make the next start fail.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => mongod.kill(signal));
}
