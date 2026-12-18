# Bootrill

Bootrill runs a firmware rollout against a local simulated fleet. It shows which devices received a command, which image each device actually reports running, and why a rollout did or did not advance. The journal persists the evidence across CLI invocations.

## Run a canary

Use Node.js 24 or later on macOS or Linux. The CLI has no external dependencies.

```sh
git clone https://github.com/orivstelq/bootrill.git
cd bootrill
node bin/bootrill.js demo canary --workspace ./canary-run
node bin/bootrill.js tick --workspace ./canary-run --steps 16
node bin/bootrill.js history --workspace ./canary-run --limit 20
```

Use a new workspace path with an existing parent. The demo registers five synthetic devices and schedules two failed boot attempts on the canary. The rollout suspends in wave one and leaves the other four devices untouched. The canary retains its original firmware.

```text
bench-rollout | suspended | wave 1/3 | tick 16
DEVICE    WAVE  REQUESTED  REPORTED  BANK  STATE   ATTEMPT  LAST REPORT
bench-01  1     2.0.0      1.0.0     A     failed  2        12
bench-02  2     —          1.0.0     A     queued  0        0
bench-03  2     —          1.0.0     A     queued  0        0
bench-04  3     —          1.0.0     A     queued  0        0
bench-05  3     —          1.0.0     A     queued  0        0
```

The two scripted faults have been consumed. Run `resume` to re-arm the failed canary, then `tick --steps 24` to finish the rollout. Add `--workspace ./canary-run` to each command. Run `rollback` followed by another tick to see each device confirm its retained bank. The `healthy` demo exercises interrupted download and stale report handling.

## Explain a rollout gate

`explain` verifies and replays the same journal as `status`. It reads a single snapshot without advancing the clock or writing to the workspace. To inspect both attempts in a fresh simulation, run the following from the repository root.

```sh
run=$(mktemp -d)
node bin/bootrill.js demo canary --workspace "$run"
node bin/bootrill.js explain --workspace "$run"
node bin/bootrill.js tick --steps 5 --workspace "$run"
node bin/bootrill.js explain --workspace "$run" --json
node bin/bootrill.js tick --steps 11 --workspace "$run"
node bin/bootrill.js explain --workspace "$run"
node bin/bootrill.js history --limit 20 --workspace "$run"
```

At tick 0, only `bench-01` blocks the wave. Revision 9 requested `2.0.0`, and the only observation is its enrollment on `1.0.0`. At tick 5, revision 14 records a failed boot and schedules a retry for tick 7. At tick 16 the journal ends at revision 25, but the second failure and suspension occurred at revision 21 (tick 12). Look for that revision in `history`. The four queued devices have received no commands.

In JSON, `gate.kind` describes the controller decision and `blockers` lists device IDs. A paused wave can have no device blockers and still require `resume`. During rollback, the gate covers all dispatched waves until each device confirms its retained image. Cancelled devices drop out of the queue.

Each entry in `devices` separates the current `dispatch`, the latest `acceptedReport` and the latest `ignoredReport` seen during that command. An earlier observation remains visible when the new command has no accepted report. Partial downloads appear as `projected_download` because replay updates the observation without a separate `report_accepted` effect. The `health.revisions` array identifies the consecutive samples counted by the controller. Revision numbers refer to journal records, while ticks measure simulated time.

## Bring your own simulation fixture

Prepare a local binary image, provision a signing key, and publish a signed manifest. These commands use the default `.bootrill` state directory.

```sh
printf 'synthetic board test bytes\n' > fixture.bin
node bin/bootrill.js keygen --private-key signing.pem --public-key trust.pem
node bin/bootrill.js sign --private-key signing.pem --artifact fixture.bin \
  --hardware lab-v1 --version 2.1.0 --sequence 5 --output release.json

node bin/bootrill.js init --public-key trust.pem
node bin/bootrill.js enroll unit-a --hardware lab-v1 --version 2.0.0
node bin/bootrill.js enroll unit-b --hardware lab-v1 --version 2.0.0
node bin/bootrill.js release lab-2.1 --manifest release.json --artifact fixture.bin
node bin/bootrill.js start lab-rollout --release lab-2.1 \
  --canary 1 --wave-size 1 --health-samples 2
node bin/bootrill.js tick --steps 16
node bin/bootrill.js status --json
```

Before any tick, `faults unit-a --file examples/recovery.json` can load a synthetic fault plan. `pause` stops dispatch while allowing in-flight reports. `resume` rechecks the same canary or wave gate before dispatching to a later cohort. `history --json` exports hash-linked lifecycle records for programmatic inspection.

Release IDs can be retried with the same signed manifest and image. A workspace stores up to 256 MiB of artifact data and shares storage for identical images. If a process stops during registration, stop all release writers in that workspace, then run `recover-release --offline` before retrying. Recovery reconciles only the interrupted registration's staging and preserves every image referenced by the verified journal.

## Verify

```sh
npm ci --ignore-scripts
npm test
npm pack --dry-run
```

Tests use repository-generated bytes and disposable local workspaces. They cover signature and byte verification, canary suspension, pause and resume, A/B rollback, reconnection, report fencing, journal replay, and concurrent commits. See the [architecture](docs/architecture.md), [integration contract](docs/contract.md), and [security boundaries](SECURITY.md).

The fleet, banks, download timing and health probes are simulated. Bootrill sends no network requests and cannot flash or discover devices. There is no hosted component. The test claims are about the simulator and local filesystem journal.

[MIT license](LICENSE)
