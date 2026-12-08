import { Worker } from 'node:worker_threads';

/** A heavy database job in its own thread. Resolves with the result, rejects with the error of the job. */
export function runDbJob(op, args) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./dbjob-worker.js', import.meta.url), { workerData: { op, args }, execArgv: [] });
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    w.once('message', (m) => (m.ok ? done(resolve, m.out) : done(reject, new Error(m.error))));
    w.once('error', (e) => done(reject, e));
    w.once('exit', (code) => done(reject, new Error(`db job stopped (${code})`)));
  });
}
