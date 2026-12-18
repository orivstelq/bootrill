import { canRetryWave, nextReport, rolloutGate, status } from './controller.js';

// A revision can contain several reports and a new dispatch. Follow effect order
// and start collecting attempt evidence only at the current command.
function evidence(records, rollout) {
  const ticks = [null];
  const enrollments = new Map();
  const outages = new Map();
  const attempts = new Map();
  const gate = {};
  for (const { sequence: revision, event, effects } of records) {
    if (event.type === 'tick') ticks.push(revision);
    for (const effect of effects) {
      const { type, device, correlation } = effect;
      if (type === 'device_enrolled') enrollments.set(device, revision);
      if (type === 'disconnect' || type === 'power_loss') outages.set(device, { revision, ...effect });
      if (type === 'device_reconnected') outages.delete(device);
      if (effect.rollout === rollout.id) {
        if (type === 'rollout_started') gate.startRevision = revision;
        if (type === 'wave_opened') gate.waveRevision = revision;
        if (['wave_opened', 'rollout_paused', 'rollout_resumed', 'rollout_suspended',
          'rollout_completed', 'rollback_started', 'rollback_failed', 'rolled_back'].includes(type)) {
          gate.event = type;
          gate.revision = revision;
        }
      }
      if (type === 'command_dispatched' && rollout.assignments.get(device)?.command?.correlation === correlation) {
        attempts.set(device, {
          dispatch: { revision, ...effect }, acceptedReport: null, ignoredReport: null, failure: null, samples: [],
        });
      }
      const attempt = attempts.get(device);
      if (!attempt) continue;
      if (type === 'report_accepted') {
        attempt.acceptedReport = { revision, ...effect };
        if (effect.phase === 'healthy') attempt.samples.push(revision);
      }
      // An obsolete report can carry a different correlation from the active command.
      if (type === 'report_ignored') attempt.ignoredReport = { revision, ...effect };
      if (type === 'attempt_failed') attempt.failure = { revision, ...effect };
    }
  }
  return { ticks, enrollments, outages, attempts, gate };
}

function describeGate(rollout, blockers) {
  const kind = rollout.status;
  switch (rollout.status) {
    case 'active':
      if (blockers.every(a => a.status === 'retry_wait')) {
        return { kind: 'retry_backoff', message: 'Waiting for retry backoff to expire.' };
      }
      if (blockers.every(a => nextReport(a) === 'healthy')) {
        return { kind: 'health', message: 'Waiting for consecutive healthy samples from the same trial boot and bank.' };
      }
      return { kind: 'in_flight', message: 'Every wave member must report the target and pass consecutive health checks.' };
    case 'paused':
      return { kind, message: 'Operator pause holds dispatch and retries. ' + (blockers.length
        ? 'In-flight reports can still arrive.' : 'All members are healthy. Resume to advance.') };
    case 'suspended':
      return { kind, message: (rollout.wave === 0 ? 'Canary' : 'Wave') + ' failed. ' + (canRetryWave(rollout)
        ? 'Resume to retry failed devices or roll back.' : 'Resume limit reached. Roll back.') };
    case 'completed': return { kind, message: 'All waves passed their health checks.' };
    case 'rolling_back': return { kind, message: 'Waiting for fresh rollback confirmation from every dispatched device.' };
    case 'rollback_failed': return { kind, message: 'Rollback failed. Reissue rollback for unconfirmed devices.' };
    case 'rolled_back': return { kind, message: 'All dispatched devices confirmed rollback.' };
  }
}

export function explain({ state, records }) {
  const { tick, rollout, devices } = status(state);
  const revision = records.at(-1).sequence;
  const current = state.rollouts.at(-1);
  if (!current) return {
    tick, revision, rollout, gate: { kind: 'idle', message: 'No rollout has started.' }, blockers: [], devices: [], queued: [],
  };

  const { rollback, members, blockers } = rolloutGate(current);
  const { ticks, enrollments, outages, attempts, gate } = evidence(records, current);
  const rows = new Map(devices.map(row => [row.id, row]));
  const details = members.map(assignment => {
    const row = rows.get(assignment.device);
    const { dispatch, acceptedReport, ignoredReport, failure, samples } = attempts.get(row.id);
    const observedRevision = row.reportedPhase === 'enrollment' ? enrollments.get(row.id) : ticks[row.observedAt];
    // Partial downloads update the projection without a report_accepted effect.
    // An observation before dispatch belongs to enrollment or an earlier command.
    const downloading = row.reportedPhase === 'downloading' && observedRevision > dispatch.revision;
    const observation = state.devices.get(row.id).observed;
    const outage = outages.get(row.id);
    return {
      ...row, observedRevision, dispatch,
      outage: outage?.reconnectAt > tick ? outage : null,
      acceptedReport: downloading ? {
        revision: observedRevision, type: 'projected_download', tick: observation.at, device: row.id,
        correlation: dispatch.correlation, phase: observation.phase, version: observation.version,
        boot: observation.boot, sequence: observation.sequence, bank: observation.bank,
      } : acceptedReport,
      ignoredReport, failure, retryAt: assignment.retryAt, nextReport: nextReport(assignment),
      deadline: ['running', 'rollback_pending'].includes(row.state) ? assignment.deadline : null,
      rollbackBank: rollback ? assignment.command.fallbackBank : null,
      health: rollback ? null : {
        collected: assignment.consecutive, required: current.healthSamples,
        revisions: samples.slice(samples.length - assignment.consecutive),
      },
    };
  });
  const queued = rollback ? [] : current.waves.slice(rollout.wave).map((ids, i) => ({
    wave: rollout.wave + i + 1, devices: ids,
  }));
  return {
    tick, revision, rollout, gate: { ...gate, ...describeGate(current, blockers) },
    blockers: blockers.map(entry => entry.device), devices: details, queued,
  };
}

function deviceLine(row) {
  const { dispatch, acceptedReport, ignoredReport, health } = row;
  let phase = row.reportedPhase;
  if (acceptedReport) phase += acceptedReport.type === 'projected_download' ? ' accepted via replay' : ' accepted';
  const parts = [
    row.id + ' ' + row.state,
    'requested ' + row.requested + (row.rollbackBank ? ' bank ' + row.rollbackBank : '') +
      ' (attempt ' + row.attempt + ', dispatch r' + dispatch.revision + ')',
    'observed ' + row.reported + ' bank ' + row.reportedBank + ' (' + phase +
      ' at tick ' + row.observedAt + ', r' + row.observedRevision + ')',
  ];
  if (!acceptedReport) parts.push('no accepted report for this command');
  if (health) parts.push('health ' + health.collected + '/' + health.required);
  if (row.outage) parts.push(row.outage.type + ' r' + row.outage.revision + ', reconnect at tick ' + row.outage.reconnectAt);
  if (row.failure) parts.push(row.reason + ' r' + row.failure.revision);
  if (row.retryAt !== null) parts.push('retry eligible at tick ' + row.retryAt);
  if (row.nextReport) parts.push('need ' + row.nextReport + ' by tick ' + row.deadline);
  if (ignoredReport) parts.push('ignored ' + ignoredReport.reason + ' at tick ' + ignoredReport.tick + ' r' + ignoredReport.revision);
  return parts.join(' | ');
}

export function formatExplanation({ tick, revision, rollout, gate, blockers, devices, queued }) {
  const snapshot = 'tick ' + tick + ' | revision ' + revision;
  if (!rollout) return gate.message + ' | ' + snapshot;
  const references = ['wave opened r' + gate.waveRevision];
  if (gate.event !== 'wave_opened') references.push(gate.event + ' r' + gate.revision);
  const lines = [
    rollout.id + ' | ' + rollout.status + ' | wave ' + rollout.wave + '/' + rollout.totalWaves +
      (rollout.wave === 1 ? ' (canary)' : '') + ' | ' + snapshot,
    gate.message + ' (' + references.join(', ') + ')',
    'Blockers: ' + (blockers.join(', ') || 'none'),
    ...devices.map(deviceLine),
  ];
  for (const group of queued) lines.push('Queued wave ' + group.wave + ': ' + group.devices.join(', '));
  return lines.join('\n');
}
