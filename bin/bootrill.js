#!/usr/bin/env node
import { generateKeyPairSync } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { MAX_ARTIFACT_BYTES, count, readBounded, requireCondition, signManifest } from '../lib/manifest.js';
import { appendEvent, checkArtifact, readJournal, recoverRelease, registerRelease } from '../lib/journal.js';
import { explain, formatExplanation } from '../lib/explain.js';
import { project, status } from '../lib/controller.js';

const help = `Bootrill | Local firmware rollout simulator

Usage: bootrill <command> [arguments] [options]
Workspace commands accept --workspace DIR (default .bootrill) and --json.

Initialize and prepare
  keygen --private-key PEM --public-key PEM
  init --public-key PEM
  sign --private-key PEM --artifact FILE --hardware CLASS --version VERSION
       --sequence N --output JSON
  enroll DEVICE --hardware CLASS --version VERSION
  release RELEASE --manifest JSON --artifact FILE
  recover-release --offline  Inspect and clear interrupted registration staging

Run and inspect
  start ROLLOUT --release RELEASE [--devices ID,ID] [--canary 1] [--wave-size 4]
        [--max-attempts 2] [--retry-delay 2] [--health-samples 2] [--timeout 24]
  tick [--steps 1]        Advance the simulation by one or more virtual ticks
  status                 Compare requested and observed versions
  explain                Show rollout blockers and supporting journal revisions
  history [--limit 20]   Inspect the verified journal tail
  pause | resume         Control dispatch in the latest rollout
  rollback               Return dispatched devices to their retained banks
  faults DEVICE --file JSON
  demo canary|healthy    Initialize a sample fleet in an empty workspace

Help: bootrill help
`;

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const optionsByCommand = {
  keygen: ['private-key', 'public-key'],
  init: ['public-key'],
  sign: ['private-key', 'artifact', 'hardware', 'version', 'sequence', 'output'],
  enroll: ['hardware', 'version'],
  release: ['manifest', 'artifact'],
  'recover-release': [],
  start: ['release', 'devices', 'canary', 'wave-size', 'max-attempts', 'retry-delay', 'health-samples', 'timeout'],
  tick: ['steps'],
  status: [],
  explain: [],
  history: ['limit'],
  pause: [],
  resume: [],
  rollback: [],
  faults: ['file'],
  demo: [],
};
const positionCounts = { enroll: 1, release: 1, start: 1, faults: 1, demo: 1 };

function option(values, name) {
  const value = values[name];
  requireCondition(typeof value === 'string' && value.length > 0, 'Missing --' + name + '.');
  return value;
}

function integer(values, name, fallback, min, max) {
  const value = values[name] ?? (fallback === null ? option(values, name) : String(fallback));
  requireCondition(/^\d+$/.test(value), '--' + name + ' must be an unsigned decimal integer.');
  return count(Number(value), min, max, '--' + name);
}

function keys() {
  return generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
}

const readText = async (path, max = 16_384) => (await readBounded(path, max)).toString('utf8');
const readJSON = async path => JSON.parse(await readText(path));

async function main(command, args) {
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(help.trimEnd());
    return;
  }
  requireCondition(Object.hasOwn(optionsByCommand, command), 'Unknown command. Run bootrill help.');
  const names = Object.fromEntries(optionsByCommand[command].map(name => [name, string]));
  const offline = command === 'keygen' || command === 'sign';
  const options = offline ? names : { ...names, workspace: string, json: boolean };
  if (command === 'recover-release') options.offline = boolean;
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true });
  requireCondition(positionals.length === (Object.hasOwn(positionCounts, command) ? positionCounts[command] : 0),
    'Unexpected or missing positional arguments. Run bootrill help.');
  const workspace = values.workspace ?? '.bootrill';
  const id = positionals[0];
  const put = (event, initialize = false) => appendEvent(workspace, project,
    typeof event === 'function' ? event : () => event, { initialize });
  const show = projected => printStatus(status(projected.state), values.json);

  switch (command) {
    case 'keygen': {
      const privatePath = option(values, 'private-key');
      const publicPath = option(values, 'public-key');
      requireCondition(privatePath !== publicPath, 'Use separate paths for the two keys.');
      const { publicKey, privateKey } = keys();
      await writeFile(privatePath, privateKey, { flag: 'wx', mode: 0o600 });
      await writeFile(publicPath, publicKey, { flag: 'wx', mode: 0o644 });
      console.log('Wrote a private signing key and its public key.');
      return;
    }
    case 'sign': {
      const key = await readText(option(values, 'private-key'));
      const bytes = await readBounded(option(values, 'artifact'), MAX_ARTIFACT_BYTES);
      const doc = signManifest(key, bytes, option(values, 'hardware'), option(values, 'version'),
        integer(values, 'sequence', null, 1, Number.MAX_SAFE_INTEGER));
      await writeFile(option(values, 'output'), JSON.stringify(doc, null, 2) + '\n', { flag: 'wx' });
      console.log('Wrote a signed manifest for ' + doc.manifest.version + '.');
      return;
    }
    case 'init':
      show(await put({ type: 'init', publicKey: await readText(option(values, 'public-key')) }, true));
      return;
    case 'enroll':
      show(await put({ type: 'enroll', device: id, hardware: option(values, 'hardware'), version: option(values, 'version') }));
      return;
    case 'release': {
      const document = await readJSON(option(values, 'manifest'));
      const bytes = await readBounded(option(values, 'artifact'), MAX_ARTIFACT_BYTES);
      const registered = await registerRelease(workspace, project, id, document, bytes);
      const manifest = registered.state.releases.get(id);
      if (values.json) console.log(JSON.stringify({ release: id, ...manifest }, null, 2));
      else console.log('Registered release ' + id + ' (' + manifest.version + ', SHA-256 ' + manifest.sha256 + ').');
      return;
    }
    case 'recover-release': {
      requireCondition(values.offline, 'Stop all release and recovery commands in this workspace, then pass --offline.');
      const recovered = await recoverRelease(workspace, project);
      if (values.json) console.log(JSON.stringify({ recovered }));
      else console.log(recovered ? 'Cleared interrupted release staging.' : 'No interrupted release staging found.');
      return;
    }
    case 'start': {
      const release = option(values, 'release');
      show(await put(async state => {
        const manifest = state.releases.get(release);
        requireCondition(manifest, 'Release is not registered.');
        requireCondition(await checkArtifact(workspace, manifest), 'Stored artifact failed verification.');
        return {
          type: 'start', id, release, pinFallbackBank: true, devices: values.devices === undefined ? null : values.devices.split(','),
          canary: integer(values, 'canary', 1, 1, 48), waveSize: integer(values, 'wave-size', 4, 1, 48),
          maxAttempts: integer(values, 'max-attempts', 2, 1, 6), retryDelay: integer(values, 'retry-delay', 2, 1, 12),
          healthSamples: integer(values, 'health-samples', 2, 1, 6), timeout: integer(values, 'timeout', 24, 8, 60),
        };
      }));
      return;
    }
    case 'tick': {
      const steps = integer(values, 'steps', 1, 1, 100);
      let result;
      for (let index = 0; index < steps; index++) {
        result = await put(async state => {
          const rollout = state.rollouts.at(-1);
          const manifest = ['active', 'paused', 'suspended'].includes(rollout?.status) ? state.releases.get(rollout.release) : null;
          return { type: 'tick', artifactValid: Boolean(manifest && await checkArtifact(workspace, manifest)) };
        });
      }
      show(result);
      return;
    }
    case 'status':
      show(await readJournal(workspace, project));
      return;
    case 'explain': {
      const result = explain(await readJournal(workspace, project));
      console.log(values.json ? JSON.stringify(result, null, 2) : formatExplanation(result));
      return;
    }
    case 'history': {
      const limit = integer(values, 'limit', 20, 1, 4096);
      const { records } = await readJournal(workspace, project);
      if (values.json) console.log(JSON.stringify(records.slice(-limit), null, 2));
      else for (const record of records.slice(-limit)) {
        console.log(String(record.sequence).padStart(4) + '  ' + record.hash.slice(0, 12) + '  ' + record.event.type);
        for (const { type, tick, ...effect } of record.effects) {
          console.log(('      t' + tick + '  ' + type + '  ' + Object.entries(effect).map(([key, value]) => key + '=' + value).join(' ')).trimEnd());
        }
      }
      return;
    }
    case 'pause':
    case 'resume':
    case 'rollback':
      show(await put({ type: command }));
      return;
    case 'faults':
      show(await put({ type: 'faults', device: id, faults: await readJSON(option(values, 'file')) }));
      return;
    case 'demo':
      show(await demo(id, workspace, put));
      return;
    default:
      throw new Error('Unknown command.');
  }
}

async function demo(scenario, workspace, put) {
  requireCondition(scenario === 'canary' || scenario === 'healthy', 'Choose the canary or healthy demo.');
  const { publicKey, privateKey } = keys();
  const bytes = Buffer.from('Bootrill synthetic firmware image for bench-v1.\n');
  const document = signManifest(privateKey, bytes, 'bench-v1', '2.0.0', 1);
  await put({ type: 'init', publicKey }, true);
  for (const device of ['bench-01', 'bench-02', 'bench-03', 'bench-04', 'bench-05']) {
    await put({ type: 'enroll', device, hardware: 'bench-v1', version: '1.0.0' });
  }
  if (scenario === 'canary') {
    await put({ type: 'faults', device: 'bench-01', faults: [{ stage: 'boot', kind: 'failed_boot', times: 2 }] });
  } else {
    await put({ type: 'faults', device: 'bench-01', faults: [{ stage: 'download', kind: 'disconnect', times: 1 },
      { stage: 'report', kind: 'stale', times: 1 }] });
  }
  await registerRelease(workspace, project, 'bench-stable', document, bytes);
  return put({ type: 'start', id: 'bench-rollout', release: 'bench-stable', pinFallbackBank: true, devices: null, canary: 1,
    waveSize: 2, maxAttempts: 2, retryDelay: 2, healthSamples: 2, timeout: 24 });
}

function printStatus(report, json) {
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const heading = report.rollout
    ? report.rollout.id + ' | ' + report.rollout.status + ' | wave ' + report.rollout.wave + '/' + report.rollout.totalWaves
    : 'No rollout';
  console.log(heading + ' | tick ' + report.tick);
  if (!report.devices.length) return;
  const header = ['DEVICE', 'WAVE', 'REQUESTED', 'REPORTED', 'BANK', 'STATE', 'ATTEMPT', 'LAST REPORT'];
  const rows = report.devices.map(device => [
    device.id, device.wave ?? '—', device.requested ?? '—', device.reported, device.reportedBank, device.state, device.attempt, device.observedAt,
  ].map(String));
  const lengths = header.map((value, i) => Math.max(value.length, ...rows.map(row => row[i].length)));
  for (const row of [header, ...rows]) console.log(row.map((value, i) => value.padEnd(lengths[i])).join('  ').trimEnd());
}

try { await main(process.argv[2], process.argv.slice(3)); }
catch (error) {
  console.error('bootrill: ' + error.message.replace(/[\x00-\x1f\x7f]/g, ' '));
  process.exitCode = 1;
}
