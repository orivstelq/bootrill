import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { digest } from '../lib/manifest.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/bootrill.js', import.meta.url));

async function simulation(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bootrill-explain-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = join(dir, 'run');
  const text = async (...args) => (await exec(process.execPath, [cli, ...args, '--workspace', workspace])).stdout;
  const run = async (...args) => JSON.parse(await text(...args, '--json'));
  const tick = steps => run('tick', '--steps', String(steps));
  async function faults(device, plan) {
    const file = join(dir, 'faults.json');
    await writeFile(file, JSON.stringify(plan));
    await run('faults', device, '--file', file);
  }
  return { workspace, text, run, tick, faults };
}

async function snapshot(dir) {
  const tree = {};
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    tree[entry.name] = entry.isDirectory() ? await snapshot(path) : await readFile(path);
  }
  return tree;
}

test('an initialized workspace without a rollout is idle', async t => {
  const { workspace, run, text } = await simulation(t);
  const file = join(workspace, '..', 'public.pem');
  const { publicKey } = generateKeyPairSync('ed25519');
  await writeFile(file, publicKey.export({ format: 'pem', type: 'spki' }));
  await run('init', '--public-key', file);
  const idle = await run('explain');
  assert.equal(idle.rollout, null);
  assert.equal(idle.gate.kind, 'idle');
  assert.deepEqual(idle.blockers, []);
  assert.match(await text('explain'), /No rollout has started/);
});

test('explain distinguishes dispatch, retry backoff, canary suspension and a new attempt', async t => {
  const { run, text, tick, workspace } = await simulation(t);
  await run('demo', 'canary');
  const initial = await run('explain');
  assert.equal(initial.revision, 9);
  assert.equal(initial.gate.waveRevision, 9);
  assert.deepEqual(initial.blockers, ['bench-01']);
  assert.deepEqual(initial.queued, [
    { wave: 2, devices: ['bench-02', 'bench-03'] }, { wave: 3, devices: ['bench-04', 'bench-05'] },
  ]);
  const [device] = initial.devices;
  assert.equal(device.dispatch.revision, 9);
  assert.equal(device.requested, '2.0.0');
  assert.equal(device.reported, '1.0.0');
  assert.equal(device.observedRevision, 2);
  assert.equal(device.acceptedReport, null);
  assert.equal(device.nextReport, 'download_verified');
  assert.match(await text('explain'), /no accepted report for this command/);

  await tick(5);
  const retry = await run('explain');
  assert.equal(retry.gate.kind, 'retry_backoff');
  assert.match(retry.gate.message, /backoff/);
  assert.equal(retry.devices[0].failure.revision, 14);
  assert.equal(retry.devices[0].retryAt, 7);
  assert.equal(retry.devices[0].reason, 'failed_boot');
  await tick(11);
  const before = await snapshot(workspace);
  const json = await text('explain', '--json');
  const output = await text('explain');
  assert.equal(await text('explain'), output);
  assert.equal(await text('explain', '--json'), json);
  assert.deepEqual(await snapshot(workspace), before);
  assert.match(output, /Canary failed/);
  assert.match(output, /failed_boot r21/);
  const suspended = JSON.parse(json);
  assert.equal(suspended.revision, 25);
  assert.equal(suspended.gate.event, 'rollout_suspended');
  assert.equal(suspended.gate.revision, 21);
  assert.equal(suspended.devices[0].dispatch.revision, 16);
  assert.equal(suspended.devices[0].acceptedReport.tick, 12);
  assert.equal(suspended.devices[0].acceptedReport.phase, 'recovered');
  assert.equal(suspended.devices[0].attempt, 2);
  await run('resume');
  const [rearmed] = (await run('explain')).devices;
  assert.equal(rearmed.dispatch.correlation, 'bench-rollout:bench-01:3');
  assert.equal(rearmed.observedRevision, 21);
  assert.equal(rearmed.acceptedReport, null);
  assert.equal(rearmed.failure, null);
  await tick(24);
  const done = await run('explain');
  assert.equal(done.rollout.status, 'completed');
  assert.equal(done.gate.event, 'rollout_completed');
  assert.deepEqual(done.blockers, []);
  assert.deepEqual(done.queued, []);
});

test('stale reports never count as health and an operator pause can hold a healthy wave', async t => {
  const { run, tick, text } = await simulation(t);
  await run('demo', 'healthy');
  await tick(4);
  const [download] = (await run('explain')).devices;
  assert.equal(download.acceptedReport.type, 'projected_download');
  assert.equal(download.acceptedReport.sequence, 2);
  assert.equal(download.ignoredReport.sequence, 1);
  assert.equal(download.ignoredReport.reason, 'stale_or_duplicate');
  assert.equal(download.ignoredReport.revision, 13);
  assert.equal(download.health.collected, 0);
  await tick(4);
  const trialGate = await run('explain');
  assert.equal(trialGate.gate.kind, 'health');
  const [trial] = trialGate.devices;
  assert.equal(trial.reported, trial.requested);
  assert.equal(trial.acceptedReport.phase, 'healthy');
  assert.equal(trial.acceptedReport.revision, 17);
  assert.equal(trial.nextReport, 'healthy');
  assert.deepEqual(trial.health, { collected: 1, required: 2, revisions: [17] });
  assert.match(await text('explain'), /health 1\/2.*ignored stale_or_duplicate.*r13/);
  await run('pause');
  assert.deepEqual((await run('explain')).blockers, ['bench-01']);
  await tick(1);
  const paused = await run('explain');
  assert.equal(paused.gate.event, 'rollout_paused');
  assert.equal(paused.gate.revision, 18);
  assert.deepEqual(paused.devices[0].health.revisions, [17, 19]);
  assert.deepEqual(paused.blockers, []);
  assert.equal(paused.queued.length, 2);
  await run('resume');
  const wave = await run('explain');
  assert.equal(wave.rollout.wave, 2);
  assert.deepEqual(wave.blockers, ['bench-02', 'bench-03']);
  assert.equal(wave.gate.waveRevision, 20);
});

test('a later wave can suspend with a healthy peer and rollback covers all dispatched waves', async t => {
  const { run, tick, faults } = await simulation(t);
  await run('demo', 'healthy');
  await faults('bench-03', [{ stage: 'boot', kind: 'failed_boot', times: 2 }]);
  await tick(21);
  const wave = await run('explain');
  assert.equal(wave.rollout.status, 'suspended');
  assert.equal(wave.rollout.wave, 2);
  assert.deepEqual(wave.blockers, ['bench-03']);
  assert.equal(wave.devices[0].state, 'healthy');
  assert.equal(wave.devices[1].reason, 'failed_boot');
  await run('rollback');
  const pending = await run('explain');
  assert.deepEqual(pending.blockers, ['bench-01', 'bench-02', 'bench-03']);
  assert.deepEqual(pending.queued, []);
  assert.ok(pending.devices.every(d => d.acceptedReport === null && d.nextReport === 'rollback_confirmed'));
  assert.equal(pending.devices[0].requested, '1.0.0');
  assert.equal(pending.devices[0].reported, '2.0.0');
  assert.equal(pending.devices[2].requested, pending.devices[2].reported);
  await tick(1);
  const done = await run('explain');
  assert.equal(done.rollout.status, 'rolled_back');
  assert.deepEqual(done.blockers, []);
  assert.ok(done.devices.every(d => d.acceptedReport.phase === 'rollback_confirmed' &&
    d.acceptedReport.revision === done.gate.revision && d.reportedBank === d.rollbackBank));
});

test('a timed-out rollback needs a new confirmation even for a matching version', async t => {
  const { run, tick, faults } = await simulation(t);
  await run('demo', 'healthy');
  await tick(24);
  await faults('bench-01', [{ stage: 'download', kind: 'disconnect', times: 1, delay: 12 },
    { stage: 'report', kind: 'stale', times: 1 }]);
  await run('start', 'second', '--release', 'bench-stable', '--timeout', '8');
  await tick(1);
  await run('rollback');
  const [pending] = (await run('explain')).devices;
  assert.equal(pending.outage.reconnectAt, 37);
  assert.equal(pending.reported, pending.requested);
  assert.equal(pending.acceptedReport, null);
  assert.equal(pending.ignoredReport, null);
  await tick(9);
  const failed = await run('explain');
  assert.equal(failed.gate.kind, 'rollback_failed');
  assert.deepEqual(failed.blockers, ['bench-01']);
  assert.equal(failed.devices[0].failure.reason, 'timeout');
  assert.equal(failed.devices[0].acceptedReport, null);
  await run('rollback');
  await tick(3);
  const [confirmed] = (await run('explain')).devices;
  assert.equal(confirmed.acceptedReport.phase, 'rollback_confirmed');
  assert.equal(confirmed.acceptedReport.correlation, 'second:bench-01:3');
  assert.equal(confirmed.ignoredReport.reason, 'obsolete_command');
  assert.equal(confirmed.ignoredReport.correlation, 'bench-rollout:bench-01:1');
  assert.equal(confirmed.failure, null);
});

test('explain rejects missing, hash-damaged and rehashed divergent journals without writing', async t => {
  const { run, text, workspace } = await simulation(t);
  await assert.rejects(run('explain'), /no journal/);
  await assert.rejects(readdir(workspace), { code: 'ENOENT' });
  await run('demo', 'canary');
  const file = join(workspace, 'journal', '00000009.json');
  const record = JSON.parse(await readFile(file));
  record.effects.pop();
  await writeFile(file, JSON.stringify(record));
  await assert.rejects(text('explain'), /hash check failed at revision 9/);
  const { hash, ...body } = record;
  await writeFile(file, JSON.stringify({ ...body, hash: digest(JSON.stringify(body)) }));
  const before = await snapshot(workspace);
  await assert.rejects(run('explain'), /effects diverge at revision 9/);
  assert.deepEqual(await snapshot(workspace), before);
});
