# Changelog

All notable changes to this package are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.0] - 2026-12-26

### Changed

- Requires Node 24 or later. The package is no longer tested on Node 22.

## [0.3.1] - 2026-12-25

### Fixed

- Calling `disconnect()` on an already-dropped or `'failed'` connection no longer
  stops notifications or closes the GATT link of a replacement connection on the
  same device.
- Calling `disconnect()` while an automatic reconnect's setup is hung now cancels
  the `setupTimeoutMs` timer immediately instead of leaving it active until the
  timeout expires.
- Cadence tracking in `connectCadence` and `connectPower` now resets its crank
  event baseline when resuming after a pause of 60 seconds or more, preventing
  phantom high-RPM spikes caused by 64-second `uint16` crank-timer rollover.
- `classifyBluetoothError` now classifies Chrome's `NetworkError` GATT connection
  failures as `connection-failed`, recognises `No Services found` /
  `No Characteristics found` as `incompatible`, inspects `error.cause` for
  wrapped saved-device lookup failures, and no longer classifies `RangeError`
  (such as invalid `setupTimeoutMs`) as `timeout`.
- Passing an empty `previousDeviceId: ''` now runs the saved-device lookup (and
  rejects) instead of silently opening the device chooser.
- `cycling-ble/mock` now updates `linkUp` in delivery order during queued
  `simulateStatus()` transitions and guarantees `emit()` stamps `timestamp` with
  the current time even if `fields` contains a `timestamp` key.
- Truncated heart-rate RR intervals now throw the standard
  `"BLE packet requires N bytes, received M"` `RangeError` format used by every
  other parser.

## [0.3.0] - 2026-12-22

### Fixed

- A sensor whose link comes up but whose setup never finishes no longer leaves
  the connect promise pending forever, or an automatic reconnect stuck on
  `'reconnecting'`. Chrome on Android can hang this way when another app, such
  as a watch's own, already holds the link. After ten seconds the link is
  closed; a first connection rejects with `SetupTimeoutError`, and a reconnect
  reports `'failed'` without using its remaining attempts, because retrying
  hung every time.

### Added

- `setupTimeoutMs`, an option of every connect function, changes that limit.
  `Infinity` restores the old behaviour.
- `SetupTimeoutError` is exported. `classifyBluetoothError` reports it as
  `timeout`, with copy that says the sensor connected but sent no readings.

## [0.2.4] - 2026-12-11

### Changed

- Every parser rejects a short packet through its own length check, so the
  `RangeError` always reads "BLE packet requires N bytes, received M". A
  packet too short to hold its flags, and Indoor Bike Data cut off inside its
  cadence or power field, used to fail on the read past the end instead, with
  "Offset is outside the bounds of the DataView". Which packets are rejected,
  and the values decoded from the rest, are unchanged.

## [0.2.3] - 2026-12-07

### Fixed

- `classifyBluetoothError` gives its own copy to Chrome's rejection of a device
  chooser requested without a user gesture, such as a tap or click. The kind
  stays `permission-denied`, but the copy asks for a tap or click instead of
  suggesting a change to permission settings, since the same call made from a
  tap or click succeeds.

### Changed

- Editor hover documentation for `connectPower`, `connectHeartRate`, and
  `connectCadence` says when the device chooser opens and how the functions
  reject, and `connectCadence` warns that readings stop, rather than reach
  0 rpm, when pedalling stops. Every exported interface now has a description.
- The README tabulates what each `classifyBluetoothError` kind means and
  whether retrying can help, names the mock sensor types, and brings the
  release setup up to date with how releases are published.
- The README, and editor hover documentation where it applies, now say that
  subscribing the same function twice registers it once, and that reusing a
  saved device in a later session also needs Chrome's persistent Bluetooth
  permissions, which sit behind a flag of their own.
- `connectCadence` rejects a sensor whose CSC Feature declares wheel data but
  no crank data. The chooser offers such speed-only sensors too, and one used
  to connect and then never yield a reading. `classifyBluetoothError`
  classifies the rejection as `incompatible`, with copy that says the device
  measures speed, not cadence. A sensor that declares neither, or whose CSC
  Feature is missing or unreadable, connects as before.

### Added

- A pre-push hook, `.githooks/pre-push`, runs the full check on a clean export
  of every commit pushed to `main`. Enable it once per clone with
  `git config core.hooksPath .githooks`.

### Removed

- The local release script and its `release`, `release:dry-run`, and
  `release:verify` commands. The Release workflow is the only way to publish,
  and `npm publish` in a clone now refuses with a pointer to it: a local
  release carries no provenance, so pnpm consumers with
  `trustPolicy: no-downgrade` would refuse it.

## [0.2.2] - 2026-11-23

### Fixed

- A link drop that occurs while delivering a reconnect's `'connected'` status
  (or flushing a setup reading) is no longer lost: once every subscriber has
  seen `'connected'`, the connection reports `'disconnected'` and retries as
  normal. Re-entrant disconnect events during `'disconnected'` delivery and
  drops during setup where a peer reopens the GATT link are handled safely too.
- Cancelling reconnection mid-attempt logs cancellation instead of falsely
  logging a successful reconnect or a reconnection failure.
- Mock sensors queue nested status changes triggered from status listeners so
  every listener receives transitions in order, matching real connections, and
  validate `intervalMs` against the supported timer range (`RangeError`).
- `classifyBluetoothError` classifies a `NotFoundError` mentioning
  `"No Bluetooth devices"` as `not-found` (retryable) instead of `unavailable`,
  recognises `NotAllowedError` as `permission-denied` and US `"canceled"`
  wording, and no longer throws on null-prototype or non-stringifiable values.
- Cadence delta rounding in `parseCadenceMeasurement` and `parsePowerCadence`
  multiplies before dividing so exact half-rpm deltas round consistently upward
  instead of losing half an rpm to intermediate floating-point rounding.
- The local release script normalises single-version `npm view ... versions`
  output before checking whether a version is already published.

## [0.2.1] - 2026-11-16

### Changed

- Documentation now clarifies browser and saved-device support, retry timing,
  reading delivery, mock behavior, development setup, and release prerequisites.
  Examples distinguish saved-device lookup from opening the chooser and use
  complete parser packets.
- Corrected the FTMS Resistance Level note: the parser assumes two bytes,
  while the current GATT Specification Supplement defines a one-byte field.
- Documented the existing reconnect-drop and nested mock-status limitations;
  this documentation update does not change runtime behavior.

### Added

- A GitHub Actions release workflow, started by hand with a choice of
  `patch`, `minor`, or `major`. It bumps the version and changelog, runs the
  full check, pushes the release commit and tag, and publishes to npm through
  trusted publishing with signed provenance, which local releases lack.

## [0.2.0] - 2026-10-27

### Fixed

- CommonJS code can `require()` the package and its subpaths on Node 22.12
  and later. Every entry point was exported only under the `"import"`
  condition, which `require()` does not match, so it failed with
  `ERR_PACKAGE_PATH_NOT_EXPORTED`. `cycling-ble/package.json` is exported too.
- `classifyBluetoothError` reports a cancelled chooser as "Pairing with the
  sensor was cancelled." The message used to open with the lowercase sensor
  label: "sensor pairing was cancelled."

### Changed

- Requires Node 22 or later. Node 20 reached end of life on 2026-04-30, and
  nothing has tested the package on it since 0.1.3.

### Added

- `connectPower` reports cadence from power meters that include crank
  revolution data in their measurements, in the same reading as power. As
  with `connectCadence`, cadence needs two crank samples, so the first
  reading after connecting or reconnecting carries power alone.
- `parsePowerCadence` in `cycling-ble/parsers` decodes that cadence on its
  own, threading the same `CadenceState` as `parseCadenceMeasurement`.
- Mock sensors have `simulateStatus(status)`. It reports a status to status
  listeners as a real connection would, and holds readings back until the
  simulated link is `connected` again, so a UI's `reconnecting` and `failed`
  states can be exercised without hardware.
- A hardware report issue form, linked from the README's "Tested on" list.

## [0.1.4] - 2026-10-21

### Fixed

- Calling `disconnect()` from a status listener as it receives `'reconnecting'`
  no longer leaves the backoff timer running. Reconnection was already
  cancelled, but the retry did not settle until its delay expired — up to
  `maxDelayMs` — and the pending timer held a Node process open that long.
- Direct releases allow time for npm's processing delay and retain a local
  receipt so registry verification can resume without republishing.

## [0.1.3] - 2026-10-05

### Fixed

- Notification listeners attach before enabling notifications. Sensors that
  send a sample before `startNotifications()` resolves no longer lose that
  sample: the newest setup reading reaches the first subscriber, or existing
  subscribers after a reconnect. Failed or cancelled setup discards it, and
  link drops detach the previous characteristic listener.

### Changed

- Removed GitHub Actions workflows. Checks and npm releases now run locally.

### Added

- A reusable direct-release script validates committed source, checks package
  contents, loads the npm token from `.env`, and verifies the published artifact.
  `release:dry-run` performs the checks without publishing.

## [0.1.2] - 2026-09-20

### Fixed

- Status listeners receive nested lifecycle transitions in order. If a listener
  disconnects during `connected` or `reconnecting`, every subscriber now
  receives the resulting `disconnected` last, including when that listener
  subsequently throws.
- Service discovery preserves permission and transport failures instead of
  reporting an incompatible sensor. Error classification prioritizes specific
  permission, timeout, and missing-attribute errors over generic GATT wording.
- All parsers reject truncated declared fields, including optional fields that
  are not exposed as readings and incomplete heart-rate RR intervals.
- Cancelling reconnect setup stops further GATT operations after each awaited
  step. Late completions cannot close a newer connection to the same device,
  and initial setup cannot start an overlapping automatic reconnect.
- Invalid reconnection options reject with `RangeError` before device selection
  or lookup. Unlimited retries keep backoff arithmetic finite.
- Published packages include the TypeScript sources referenced by JavaScript
  and declaration source maps.

### Added

- A packed-package check validates public imports, declarations without ambient
  Bluetooth types, and source-map targets in an isolated consumer. CI also runs
  it on the minimum supported runtime, Node 20.0.0.

## [0.1.1] - 2026-09-15

### Fixed

- A listener that throws no longer keeps other listeners from receiving a
  reading or status change, and can no longer disturb reconnection. A status
  listener throwing on `'connected'` used to make reconnection retry without
  limit, and one throwing on `'disconnected'` stopped reconnection from
  starting. On a real connection the error now goes to `reportError`, or is
  rethrown on a later tick where that does not exist. A mock sensor notifies
  every listener, then rethrows the first error from `emit()` or
  `disconnect()`.
- A reconnect attempt that fails part-way closes the Bluetooth link. The link
  used to stay open after `'failed'`, which kept other apps and devices from
  connecting to the sensor.
- A second call to `disconnect()` no longer reports `'disconnected'` again.
- `classifyBluetoothError` matches wording regardless of capitalisation (so
  "Failed to connect" is a connection failure), classifies a saved device that
  is no longer permitted as `not-found`, and reads `name` and `message` from
  error-like objects that are not `Error` instances.
- Connecting with `previousDeviceId` now rejects with a message that says
  which of three things went wrong: the device is gone, the browser does not
  support `getDevices()`, or the lookup failed. A failed lookup carries the
  original error as `cause`. All three used to say the device was not found
  in the permitted device list.
- `classifyBluetoothError` reports a browser with no `getDevices()` as
  `unavailable` with `canRetry: false`. It used to fall through to `unknown`
  with `canRetry: true`, advising a retry that cannot ever succeed. A
  saved-device lookup that merely failed stays retryable.
- `initialCadenceState` is frozen. It is a single object shared by every
  caller, so a consumer writing to it used to move the starting point for
  every other consumer in the process.
- Cadence documentation no longer claims a `0 rpm` reading is impossible. A
  sensor that advances its crank event time without reporting a new
  revolution yields a real `0`, and always did.

### Changed

- `CadenceState`'s fields are `readonly`. The parser never mutated the state it
  was handed, and callers thread the returned state through instead; code that
  wrote to a `CadenceState` in place will now fail to compile.

### Added

- The `BluetoothAdapter` type is exported from the root entry point.
- README sections on reconnection options, the order of status changes,
  cadence when pedalling stops, and known limitations.

## [0.1.0] - 2026-09-10

First release.

[Unreleased]: https://github.com/colscoding/cycling-ble/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/colscoding/cycling-ble/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/colscoding/cycling-ble/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/colscoding/cycling-ble/compare/v0.2.4...v0.3.0
[0.2.4]: https://github.com/colscoding/cycling-ble/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/colscoding/cycling-ble/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/colscoding/cycling-ble/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/colscoding/cycling-ble/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/colscoding/cycling-ble/compare/v0.1.4...v0.2.0
[0.1.4]: https://github.com/colscoding/cycling-ble/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/colscoding/cycling-ble/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/colscoding/cycling-ble/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/colscoding/cycling-ble/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/colscoding/cycling-ble/releases/tag/v0.1.0
