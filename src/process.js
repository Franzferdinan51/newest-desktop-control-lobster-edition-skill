import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export async function runFile(command, args = [], options = {}) {
  const result = await execFileAsync(command, args.map(String), {
    timeout: options.timeout ?? 30000,
    maxBuffer: options.maxBuffer ?? 1024 * 1024 * 20,
    encoding: options.encoding ?? 'utf8',
    cwd: options.cwd,
    env: options.env,
  });
  return result;
}

export function runFileWithInput(command, args = [], input = '', options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args.map(String), {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const maxBuffer = options.maxBuffer ?? 1024 * 1024 * 20;
    let overflow = false;
    const capture = (chunks) => {
      const bucket = { chunks, bytes: 0 };
      bucket.push = (chunk) => {
        if (overflow) return;
        const size = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
        if (bucket.bytes + size > maxBuffer) {
          overflow = true;
          child.kill('SIGTERM');
          return;
        }
        chunks.push(chunk);
        bucket.bytes += size;
      };
      return bucket;
    };
    const stdout = capture([]);
    const stderr = capture([]);
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`${command} timed out`));
    }, options.timeout ?? 30000);

    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (overflow) {
        reject(new Error(`${command} produced more than ${maxBuffer} bytes of output`));
        return;
      }
      const out = Buffer.concat(stdout.chunks);
      const err = Buffer.concat(stderr.chunks);
      if (code === 0) resolve({ stdout: out, stderr: err });
      else reject(new Error(err.toString('utf8') || `${command} exited ${code}`));
    });
    // If the helper dies before reading stdin (import error, bad JSON) the
    // write fails with EPIPE. Without a listener that is an unhandled 'error'
    // event and it takes the whole MCP server down.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
