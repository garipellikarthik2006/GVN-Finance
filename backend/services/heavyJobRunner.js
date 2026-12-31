const { fork } = require('child_process');
const path = require('path');

const WORKER_SCRIPT = path.resolve(__dirname, 'heavyJobWorker.js');
const DEFAULT_TIMEOUT_MS = 120 * 1000;

// Serialize all heavy ML/OCR jobs so peak memory never doubles under concurrent requests
let queueChain = Promise.resolve();

function runSingleFork(task, payload, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const child = fork(WORKER_SCRIPT, [], {
      execArgv: ['--max-old-space-size=256'],
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      env: { ...process.env, GVN_HEAVY_WORKER: '1' },
    });

    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(reject, new Error(`Verification task "${task}" timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);

    child.once('message', (msg) => {
      if (msg && msg.ok) {
        finish(resolve, msg.result);
      } else {
        const err = new Error(msg?.error?.message || `Heavy worker failed for task "${task}".`);
        finish(reject, err);
      }
    });

    child.once('error', (err) => {
      finish(reject, err);
    });

    child.once('exit', (code, signal) => {
      if (!settled) {
        const detail = signal ? `signal ${signal}` : `code ${code}`;
        finish(reject, new Error(`Verification worker exited unexpectedly (${detail}). Try a smaller, clearer image or PDF.`));
      }
    });

    child.send({ task, payload });
  });
}

/**
 * Runs a memory-heavy ML/OCR task in a serialized, short-lived child process so
 * TensorFlow/Tesseract WASM memory is always freed back to the OS immediately.
 */
function runHeavyJob(task, payload, options = {}) {
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const run = () => runSingleFork(task, payload, timeoutMs);
  const next = queueChain.then(run, run);
  queueChain = next.catch(() => {});
  return next;
}

module.exports = { runHeavyJob };
