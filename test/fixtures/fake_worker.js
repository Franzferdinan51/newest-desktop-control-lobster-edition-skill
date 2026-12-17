// Minimal --serve worker used by test/worker.test.js: echoes each request with
// this process's pid so tests can prove the worker is reused.
//
// `node --test` treats every .js under test/ as a test file, so when this fixture
// is launched without --serve (i.e. discovered as a test) it must exit at once
// instead of waiting on stdin forever.
if (!process.argv.includes('--serve')) process.exit(0);

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const request = JSON.parse(line);
    if (request.action === 'slow') {
      setTimeout(() => process.stdout.write(`${JSON.stringify({ pid: process.pid, action: request.action })}\n`), 200);
      continue;
    }
    if (request.action === 'crash') process.exit(3);
    process.stdout.write(`${JSON.stringify({ pid: process.pid, action: request.action, args: request.args ?? {} })}\n`);
  }
});
