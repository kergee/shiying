const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The profile is shared across browser restarts within a single test run.
function temporaryProfile(prefix) {
  const root = path.resolve(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, prefix));
  process.once('exit', () => {
    if (path.dirname(dir) !== root || !path.basename(dir).startsWith(prefix)) return;
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
  });
  return dir;
}

function mp4Fixture(file) {
  if (file) return fs.readFileSync(file);
  if (process.env.SY_FIXTURES) return fs.readFileSync(path.join(process.env.SY_FIXTURES, 'large.mp4'));

  // Structural test data only. Distinct payloads expose out-of-order range writes.
  const block = 4 * 1024 * 1024;
  const data = Buffer.alloc(2 * block + 1024 * 1024);
  data.fill(1, block, 2 * block);
  data.fill(2, 2 * block);
  for (const [at, type, size] of [[0, 'ftyp', 16], [16, 'moov', 16], [32, 'mdat', data.length - 32]]) {
    data.writeUInt32BE(size, at);
    data.write(type, at + 4);
  }
  return data;
}

module.exports = {temporaryProfile, mp4Fixture};
