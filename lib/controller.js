import { count, identifier, fields, requireCondition, trustedKey, verifyManifest } from './manifest.js';
import { newSimulator, parseFaults, simulate } from './simulator.js';

export const MAX_DEVICES = 48;
const MAX_ROLLOUTS = 48;
const MAX_RELEASES = 64;
const RUNNING = ['active', 'paused', 'suspended', 'rolling_back', 'rollback_failed'];
const PHASES = {
  downloading: 1, download_verified: 2, staged: 3, trial_boot: 4, healthy: 5,
};

function current(state) { return state.rollouts.at(-1); }

export function project(state, event) {
  const effects = [];
  if (!state) state = { clock: 0, trust: null, devices: new Map(), releases: new Map(), rollouts: [] };
  if (!event) return { state, effects };
  requireCondition(event.type === 'init' || state.trust, 'Initialize the workspace first.');
  const add = (type, detail = {}) => effects.push({ type, tick: state.clock, ...detail });
  const rollout = current(state);
  switch (event.type) {
    case 'init':
      fields(event, ['type', 'publicKey'], 'Initialization');
      requireCondition(!state.trust, 'This workspace is already initialized.');
      state.trust = trustedKey(event.publicKey);
      add('workspace_initialized');
      break;
    case 'enroll': {
      fields(event, ['type', 'device', 'hardware', 'version'], 'Enrollment');
      const id = identifier(event.device, 'Device ID');
      requireCondition(!state.devices.has(id), 'Device already enrolled.');
      requireCondition(state.devices.size < MAX_DEVICES, 'Workspace device limit reached.');
      const hardware = identifier(event.hardware, 'Hardware class');
      const version = identifier(event.version, 'Initial firmware version');
      state.devices.set(id, {
        id, hardware, observed: { version, sha256: null, bank: 'A', boot: 1, sequence: 0, at: state.clock, phase: 'enrollment' },
        manifestSequence: 0, release: null, faults: [], sim: newSimulator(version),
      });
      add('device_enrolled', { device: id, hardware, version });
      break;
    }
    case 'release': {
      fields(event, ['type', 'id', 'document'], 'Release registration');
      const id = identifier(event.id, 'Release ID');
      requireCondition(!state.releases.has(id), 'Release already exists.');
      requireCondition(state.releases.size < MAX_RELEASES, 'Workspace release limit reached.');
      const manifest = verifyManifest(event.document, state.trust);
      state.releases.set(id, manifest);
      add('release_verified', { release: id, sha256: manifest.sha256, sequence: manifest.sequence });
      break;
    }
    case 'faults': {
      fields(event, ['type', 'device', 'faults'], 'Fault script');
      const device = state.devices.get(event.device);
      requireCondition(device, 'Device is not enrolled.');
      device.faults = parseFaults(event.faults);
      add('fault_plan_set', { device: device.id, entries: device.faults.length });
      break;
    }
    case 'start':
      start(state, rollout, event, add);
      break;
    case 'pause':
      fields(event, ['type'], 'Pause');
      requireCondition(rollout?.status === 'active', 'There is no active rollout to pause.');
      rollout.status = 'paused';
      add('rollout_paused', { rollout: rollout.id });
      break;
    case 'resume':
      fields(event, ['type'], 'Resume');
      resume(state, rollout, add);
      break;
    case 'rollback':
      fields(event, ['type'], 'Rollback');
      rollback(state, rollout, add);
      break;
    case 'tick':
      fields(event, ['type', 'artifactValid'], 'Tick');
      requireCondition(typeof event.artifactValid === 'boolean', 'Tick artifact check must be true or false.');
      requireCondition(state.clock < 100_000, 'Workspace tick limit reached.');
      state.clock++;
      if (rollout && RUNNING.includes(rollout.status)) tick(state, rollout, event.artifactValid, add);
      break;
    default:
      throw new Error('Unsupported journal event.');
  }
  return { state, effects };
}

function start(state, prior, event, effect) {
  const names = ['type', 'id', 'release', 'devices', 'canary', 'waveSize', 'maxAttempts', 'retryDelay', 'healthSamples', 'timeout'];
  // Older journals recorded prior-image matching without a specific physical bank.
  if (Object.hasOwn(event, 'pinFallbackBank')) {
    names.push('pinFallbackBank');
    requireCondition(event.pinFallbackBank === true, 'Unsupported fallback bank policy.');
  }
  fields(event, names, 'Rollout');
  requireCondition(!prior || !RUNNING.includes(prior.status), 'Finish or roll back the current rollout before starting another.');
  const id = identifier(event.id, 'Rollout ID');
  requireCondition(state.rollouts.length < MAX_ROLLOUTS && !state.rollouts.some(row => row.id === id), 'Rollout ID already exists or workspace limit reached.');
  const manifest = state.releases.get(event.release);
  requireCondition(manifest, 'Release is not registered.');
  const devices = event.devices ?? [...state.devices.values()].filter(device => device.hardware === manifest.hardware).map(device => device.id);
  requireCondition(Array.isArray(devices) && devices.length > 0 && devices.length <= MAX_DEVICES &&
    new Set(devices).size === devices.length, 'Select a nonempty set of unique eligible devices.');

  const ordered = devices.map(id => {
    const device = state.devices.get(id);
    requireCondition(device && device.hardware === manifest.hardware, 'Device ' + String(id) + ' is absent or has the wrong hardware class.');
    requireCondition(device.manifestSequence < manifest.sequence ||
      (device.manifestSequence === manifest.sequence && device.release === event.release),
      'Manifest sequence is obsolete or already reserved by another release on ' + device.id + '.');
    return device.id;
  }).sort();
  const canary = count(event.canary, 1, ordered.length, 'Canary size');
  const waveSize = count(event.waveSize, 1, MAX_DEVICES, 'Wave size');
  const maxAttempts = count(event.maxAttempts, 1, 6, 'Maximum attempts');
  const retryDelay = count(event.retryDelay, 1, 12, 'Retry delay');
  const healthSamples = count(event.healthSamples, 1, 6, 'Health samples');
  const timeout = count(event.timeout, 8, 60, 'Attempt timeout');
  requireCondition(timeout >= 5 + healthSamples, 'Attempt timeout cannot cover an uninterrupted trial with this health sample count.');

  const waves = [ordered.slice(0, canary)];
  for (let index = canary; index < ordered.length; index += waveSize) waves.push(ordered.slice(index, index + waveSize));
  const assignments = new Map();
  for (const [wave, ids] of waves.entries()) {
    for (const deviceId of ids) assignments.set(deviceId, {
      wave, device: deviceId, status: 'queued', generation: 0, attempt: 0, fallback: null, command: null,
      deadline: null, retryAt: null, consecutive: 0, nextPhase: 1, stopReason: null, lastBytes: 0,
    });
  }
  const rollout = {
    id, release: event.release, version: manifest.version, status: 'active', wave: 0, waves, assignments,
    maxAttempts, retryDelay, healthSamples, timeout, resumeCount: 0, pinFallbackBank: event.pinFallbackBank === true,
  };
  state.rollouts.push(rollout);
  effect('rollout_started', { rollout: id, version: manifest.version, waves: waves.map(wave => wave.length) });
  openWave(state, rollout, effect);
}

function openWave(state, rollout, effect) {
  effect('wave_opened', { rollout: rollout.id, wave: rollout.wave + 1, canary: rollout.wave === 0 });
  for (const id of rollout.waves[rollout.wave]) dispatch(state, rollout, rollout.assignments.get(id), 'update', effect);
}

function dispatch(state, rollout, assignment, mode, effect) {
  const device = state.devices.get(assignment.device);
  const manifest = state.releases.get(rollout.release);
  assignment.generation++;
  assignment.attempt++;
  assignment.fallback ??= { version: device.observed.version, sha256: device.observed.sha256, bank: device.observed.bank };
  assignment.status = mode === 'update' ? 'running' : 'rollback_pending';
  assignment.deadline = state.clock + rollout.timeout;
  assignment.retryAt = null;
  assignment.consecutive = 0;
  assignment.nextPhase = 1;
  assignment.trialBoot = null;
  assignment.trialBank = null;
  assignment.stopReason = null;
  assignment.lastBytes = 0;
  assignment.command = {
    correlation: [rollout.id, device.id, assignment.generation].join(':'),
    mode, target: mode === 'update' ? rollout.version : assignment.fallback.version,
    targetDigest: mode === 'update' ? manifest.sha256 : assignment.fallback.sha256,
    fallback: assignment.fallback.version, fallbackDigest: assignment.fallback.sha256,
    fallbackBank: rollout.pinFallbackBank ? assignment.fallback.bank : null,
  };
  if (mode === 'update') {
    // Reserve the manifest sequence before the simulated device can receive the command.
    device.manifestSequence = manifest.sequence;
    device.release = rollout.release;
  }
  effect('command_dispatched', {
    rollout: rollout.id, device: device.id, correlation: assignment.command.correlation,
    mode, target: assignment.command.target, attempt: assignment.attempt,
  });
}

export function canRetryWave(rollout) { return rollout.resumeCount < 3; }

function resume(state, rollout, effect) {
  requireCondition(['paused', 'suspended'].includes(rollout?.status), 'There is no paused or suspended rollout to resume.');
  if (rollout.status === 'suspended') {
    requireCondition(canRetryWave(rollout), 'Resume limit reached. Roll back the rollout.');
    rollout.resumeCount++;
    for (const id of rollout.waves[rollout.wave]) {
      const a = rollout.assignments.get(id);
      if (a.status !== 'failed') continue;
      a.attempt = 0;
      a.status = 'retry_wait';
      a.retryAt = state.clock;
    }
  }
  rollout.status = 'active';
  effect('rollout_resumed', { rollout: rollout.id, operatorRetries: rollout.resumeCount });
  reconcile(state, rollout, effect);
}

function rollback(state, rollout, effect) {
  requireCondition(rollout && !['rolling_back', 'rolled_back'].includes(rollout.status), 'There is no rollout eligible for rollback.');
  rollout.status = 'rolling_back';
  effect('rollback_started', { rollout: rollout.id });
  for (const assignment of rollout.assignments.values()) {
    if (assignment.status === 'rolled_back') continue;
    if (!assignment.command) {
      assignment.status = 'cancelled';
      continue;
    }
    assignment.attempt = 0;
    dispatch(state, rollout, assignment, 'rollback', effect);
  }
  reconcile(state, rollout, effect);
}

function tick(state, rollout, integrity, effect) {
  const manifest = state.releases.get(rollout.release);
  for (const assignment of rollout.assignments.values()) {
    const device = state.devices.get(assignment.device);
    if (!['running', 'rollback_pending'].includes(assignment.status)) continue;
    if (state.clock > assignment.deadline) {
      failAttempt(state, rollout, assignment, 'timeout', effect);
      continue;
    }
    for (const report of simulate(device, state.clock, assignment.command, manifest, integrity, effect)) {
      acceptReport(state, rollout, assignment, device, report, effect);
    }
  }
  reconcile(state, rollout, effect);
}

function acceptReport(state, rollout, assignment, device, report, effect) {
  const previous = device.observed;
  let rejection;
  if (report.device !== device.id || report.correlation !== assignment.command.correlation) rejection = 'obsolete_command';
  else if (report.boot < previous.boot || (report.boot === previous.boot && report.sequence <= previous.sequence)) rejection = 'stale_or_duplicate';
  else if (!['running', 'rollback_pending'].includes(assignment.status)) rejection = 'terminal_attempt';
  else if (!validEvidence(state, rollout, assignment, previous, report)) rejection = 'invalid_transition';
  if (rejection) {
    effect('report_ignored', { device: device.id, correlation: report.correlation, boot: report.boot, sequence: report.sequence, reason: rejection });
    return;
  }

  device.observed = {
    version: report.version, sha256: report.sha256, bank: report.bank, boot: report.boot,
    sequence: report.sequence, phase: report.phase, at: state.clock,
  };
  if (report.phase !== 'downloading') effect('report_accepted', {
    device: device.id, correlation: report.correlation, phase: report.phase, version: report.version,
    boot: report.boot, sequence: report.sequence, bank: report.bank,
  });
  if (['recovered', 'integrity_failed', 'recovery_unavailable'].includes(report.phase)) {
    failAttempt(state, rollout, assignment, report.reason, effect);
    return;
  }
  if (report.phase === 'rollback_confirmed') {
    assignment.status = 'rolled_back';
    return;
  }
  assignment.lastBytes = report.bytes;
  if (report.phase === 'trial_boot') {
    assignment.trialBoot = report.boot;
    assignment.trialBank = report.bank;
  }
  if (report.phase === 'healthy') {
    if (report.sequence !== previous.sequence + 1) assignment.consecutive = 0;
    if (++assignment.consecutive === rollout.healthSamples) assignment.status = 'healthy';
    return;
  }
  if (report.phase !== 'downloading') assignment.nextPhase = PHASES[report.phase] + 1;
}

function validEvidence(state, rollout, assignment, previous, report) {
  const manifest = state.releases.get(rollout.release);
  if (!Number.isSafeInteger(report.boot) || report.boot < 1 || !Number.isSafeInteger(report.sequence) || report.sequence < 1) return false;
  if (!['A', 'B'].includes(report.bank)) return false;
  if (report.phase === 'recovery_unavailable') return true;
  const command = assignment.command;
  const bankMatches = command.fallbackBank === null || report.bank === command.fallbackBank;
  const fromFallback = report.version === command.fallback && report.sha256 === command.fallbackDigest && bankMatches;
  const fromTarget = report.version === command.target && report.sha256 === command.targetDigest;
  if (assignment.status === 'rollback_pending') return report.phase === 'rollback_confirmed' && fromTarget && bankMatches;
  if (report.phase === 'recovered' || report.phase === 'integrity_failed') return fromFallback;
  if (!Number.isSafeInteger(report.bytes) || report.bytes < assignment.lastBytes || report.bytes > manifest.bytes) return false;
  if (report.phase === 'downloading') return assignment.nextPhase <= 2 && report.bytes < manifest.bytes && fromFallback;
  const phase = Object.hasOwn(PHASES, report.phase) ? PHASES[report.phase] : 0;
  if (phase < 2 || report.bytes !== manifest.bytes) return false;
  if (phase === 2) return assignment.nextPhase <= 2 && fromFallback;
  if (report.phase === 'trial_boot' && (report.boot <= previous.boot || report.bank === previous.bank)) return false;
  if (report.phase === 'healthy' && (report.boot !== assignment.trialBoot || report.bank !== assignment.trialBank)) return false;
  return phase === assignment.nextPhase && (phase >= 4 ? fromTarget : fromFallback);
}

function failAttempt(state, rollout, assignment, reason, effect) {
  assignment.stopReason = reason;
  if (assignment.status === 'rollback_pending') assignment.status = 'rollback_failed';
  else if (['artifact_check_failed', 'retained_bank_missing'].includes(reason) || assignment.attempt >= rollout.maxAttempts) assignment.status = 'failed';
  else {
    assignment.status = 'retry_wait';
    assignment.retryAt = state.clock + rollout.retryDelay;
  }
  effect('attempt_failed', { rollout: rollout.id, device: assignment.device, reason, state: assignment.status, retryAt: assignment.retryAt });
}

// A rollback covers every dispatched cohort, even when an earlier wave was healthy.
export function rolloutGate(rollout) {
  const rollback = ['rolling_back', 'rollback_failed', 'rolled_back'].includes(rollout.status);
  const members = rollback
    ? [...rollout.assignments.values()].filter(entry => entry.command)
    : rollout.waves[rollout.wave].map(id => rollout.assignments.get(id));
  const required = rollback ? 'rolled_back' : 'healthy';
  return { rollback, members, blockers: members.filter(entry => entry.status !== required) };
}

export function nextReport(assignment) {
  if (assignment.status === 'rollback_pending') return 'rollback_confirmed';
  if (assignment.status !== 'running') return null;
  // Partial downloads are optional. The first required milestone is verification.
  const required = Math.max(PHASES.download_verified, assignment.nextPhase);
  return Object.keys(PHASES).find(phase => PHASES[phase] === required);
}

function reconcile(state, rollout, effect) {
  if (!['active', 'paused', 'rolling_back'].includes(rollout.status)) return;
  const { rollback, blockers } = rolloutGate(rollout);
  if (rollback) {
    if (blockers.some(entry => entry.status === 'rollback_pending')) return;
    rollout.status = blockers.length ? 'rollback_failed' : 'rolled_back';
    effect(rollout.status, { rollout: rollout.id });
    return;
  }
  if (blockers.some(entry => entry.status === 'failed')) {
    rollout.status = 'suspended';
    effect('rollout_suspended', { rollout: rollout.id, wave: rollout.wave + 1, canary: rollout.wave === 0 });
    return;
  }
  if (rollout.status !== 'active') return;
  for (const entry of blockers) {
    if (entry.status === 'retry_wait' && state.clock >= entry.retryAt) dispatch(state, rollout, entry, 'update', effect);
  }
  if (blockers.length) return;
  effect('wave_verified', { rollout: rollout.id, wave: rollout.wave + 1 });
  if (rollout.wave + 1 === rollout.waves.length) {
    rollout.status = 'completed';
    effect('rollout_completed', { rollout: rollout.id });
  } else {
    rollout.wave++;
    openWave(state, rollout, effect);
  }
}

export function status(state) {
  const rollout = current(state);
  return {
    tick: state.clock,
    rollout: rollout ? { id: rollout.id, release: rollout.release, target: rollout.version, status: rollout.status,
      wave: rollout.wave + 1, totalWaves: rollout.waves.length, healthSamples: rollout.healthSamples } : null,
    devices: [...state.devices.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0).map(device => {
      const a = rollout?.assignments.get(device.id);
      const progress = a?.command ? { downloaded: a.lastBytes, total: state.releases.get(rollout.release).bytes } : null;
      return { id: device.id, hardware: device.hardware, requested: a?.command?.target ?? null, reported: device.observed.version,
        requestedDigest: a?.command?.targetDigest ?? null, reportedDigest: device.observed.sha256, reportedBank: device.observed.bank,
        observedAt: device.observed.at, reportedPhase: device.observed.phase, wave: a ? a.wave + 1 : null,
        state: a?.status ?? 'enrolled', attempt: a?.attempt ?? 0, progress, reason: a?.stopReason ?? null };
    }),
  };
}
