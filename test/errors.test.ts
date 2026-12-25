import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { classifyBluetoothError, SetupTimeoutError, type BluetoothErrorKind } from '../src/errors.js';

function named(name: string, message: string): Error {
    const e = new Error(message);
    e.name = name;
    return e;
}

/** What connectCadence throws for a sensor that declares wheel data but no crank data. */
const SPEED_ONLY =
    "The sensor's CSC Feature declares wheel revolution data but no crank revolution data: " +
    'it measures speed, not cadence';

/** What Chrome rejects requestDevice() with, as a SecurityError, outside a tap or click. */
const NO_GESTURE = 'Must be handling a user gesture to show a permission request.';

describe('classifyBluetoothError', () => {
    for (const [name, message, kind] of [
        ['SecurityError', 'GATT permission denied', 'permission-denied'],
        ['NetworkError', 'GATT connection timed out', 'timeout'],
        ['NotFoundError', 'Service not found', 'incompatible'],
        ['NotFoundError', 'Characteristic not found', 'incompatible'],
        ['NotFoundError', 'No Services matching UUID 0x180D in Bluetooth device', 'incompatible'],
        ['NotFoundError', 'No Characteristics matching UUID 0x2A37', 'incompatible'],
        ['NotFoundError', 'No Services found in device.', 'incompatible'],
        ['NotFoundError', 'No Characteristics found in service.', 'incompatible'],
        ['NetworkError', 'Connection Error: Connection attempt failed.', 'connection-failed'],
        ['NetworkError', 'Connection failed for unknown reason.', 'connection-failed'],
        ['NetworkError', 'Unknown error when connecting to the device.', 'connection-failed'],
        ['NetworkError', 'GATT Server is disconnected. Cannot retrieve services.', 'connection-failed'],
    ]) {
        it(`prioritizes specific errors: ${message}`, () => {
            assert.equal(classifyBluetoothError(named(name!, message!)).kind, kind);
        });
    }

    it('recognises a cancelled chooser', () => {
        const info = classifyBluetoothError(new Error('User cancelled the requestDevice() chooser.'));
        assert.equal(info.kind, 'cancelled');
        assert.equal(info.canRetry, true);
        assert.deepEqual(info.suggestions, []);
        assert.equal(classifyBluetoothError(new Error('User canceled the requestDevice() chooser.')).kind, 'cancelled');
        assert.equal(classifyBluetoothError(new Error('Dialog canceled')).kind, 'cancelled');
        assert.equal(classifyBluetoothError(new Error('Chooser canceled')).kind, 'cancelled');
    });

    it('recognises an unavailable adapter', () => {
        const info = classifyBluetoothError(new Error('Bluetooth adapter not available'));
        assert.equal(info.kind, 'unavailable');
        assert.equal(info.canRetry, false);
        assert.ok(info.suggestions.length > 0);
    });

    it('recognises no devices found', () => {
        const info = classifyBluetoothError(named('NotFoundError', 'No devices found'));
        assert.equal(info.kind, 'not-found');
        assert.equal(info.canRetry, true);
    });

    it('recognises a GATT failure', () => {
        const info = classifyBluetoothError(new Error('GATT operation failed'));
        assert.equal(info.kind, 'connection-failed');
    });

    it('recognises a permission denial', () => {
        const info = classifyBluetoothError(named('SecurityError', 'permission denied'));
        assert.equal(info.kind, 'permission-denied');
    });

    it('recognises a timeout', () => {
        const info = classifyBluetoothError(named('NetworkError', 'connection timeout'));
        assert.equal(info.kind, 'timeout');
    });

    it('says a sensor whose setup timed out was reached, unlike other timeouts', () => {
        const info = classifyBluetoothError(new SetupTimeoutError(10_000), { sensorLabel: 'power meter' });
        assert.equal(info.kind, 'timeout');
        assert.equal(info.canRetry, true);
        assert.match(info.message, /the power meter connected/i);
        assert.ok(info.suggestions.length > 0);
        assert.deepEqual(
            info.suggestions.filter((tip) => /range|closer|interference/i.test(tip)),
            [],
            'moving closer cannot help a sensor that was reached'
        );
    });

    it('recognises a setup timeout by name, as after crossing a worker boundary', () => {
        const { name, message } = new SetupTimeoutError(10_000);
        assert.match(classifyBluetoothError({ name, message }).message, /connected/);
    });

    it('recognises an incompatible sensor', () => {
        const info = classifyBluetoothError(new Error('Service heart_rate not found'));
        assert.equal(info.kind, 'incompatible');
    });

    it('falls back to unknown', () => {
        const info = classifyBluetoothError(new Error('something else entirely'));
        assert.equal(info.kind, 'unknown');
        assert.equal(info.canRetry, true);
    });

    it('handles a non-Error value', () => {
        const info = classifyBluetoothError('a string');
        assert.equal(info.kind, 'unknown');
        assert.ok(info.message.length > 0);
    });

    it('uses the sensor label in its message', () => {
        const info = classifyBluetoothError(new Error('No devices found'), { sensorLabel: 'power meter' });
        assert.match(info.message, /power meter/);
    });

    it('defaults the label to "sensor"', () => {
        const info = classifyBluetoothError(new Error('No devices found'));
        assert.match(info.message, /sensor/);
    });

    it('classifies the connect layer own incompatible-device error', () => {
        const info = classifyBluetoothError(new Error('Power sensor exposes none of the expected BLE services'));
        assert.equal(info.kind, 'incompatible');
    });

    it('says why the connect layer rejects a speed-only sensor', () => {
        // The device does speak the standard service, so the general advice
        // about standard profiles and firmware would send someone the wrong way.
        const info = classifyBluetoothError(new Error(SPEED_ONLY), { sensorLabel: 'cadence sensor' });
        assert.equal(info.kind, 'incompatible');
        assert.equal(info.canRetry, true, 'choosing another sensor can work');
        assert.match(info.message, /speed/);
        assert.doesNotMatch(info.suggestions.join(' '), /firmware|standard/i);
    });

    describe('SecurityError, which Chrome also uses for a chooser requested without a tap or click', () => {
        it('asks for a tap or click rather than a change of settings', () => {
            // No setting is wrong: the same call made from a tap or click succeeds.
            const info = classifyBluetoothError(named('SecurityError', NO_GESTURE));
            assert.equal(info.kind, 'permission-denied', 'callers branching on kind need no new case');
            assert.equal(info.canRetry, true, 'a "Try again" button is itself a click');
            assert.match(info.message, /tap or click/);
            assert.doesNotMatch(info.suggestions.join(' '), /settings/i);
        });

        it('keeps the advice about settings when access was refused', () => {
            const info = classifyBluetoothError(named('SecurityError', 'permission denied'));
            assert.equal(info.kind, 'permission-denied');
            assert.match(info.suggestions.join(' '), /settings/);
        });
    });

    describe('NotFoundError, which browsers use for three different situations', () => {
        // The branch order in errors.ts exists for these cases. Reordering the
        // branches would break one of them, and these tests say which.
        it("is a cancelled chooser when the message mentions cancelling (Chrome's wording)", () => {
            const info = classifyBluetoothError(named('NotFoundError', 'User cancelled the requestDevice() chooser.'));
            assert.equal(info.kind, 'cancelled');
        });

        it('is a cancelled chooser for other cancel wordings too', () => {
            const info = classifyBluetoothError(named('NotFoundError', 'Request was cancel-ed by the user'));
            assert.equal(info.kind, 'cancelled');
        });

        it('is unavailable Bluetooth when the message mentions Bluetooth', () => {
            const info = classifyBluetoothError(named('NotFoundError', 'Bluetooth is turned off'));
            assert.equal(info.kind, 'unavailable');
        });

        it('is not-found when the message reports no Bluetooth devices', () => {
            const info = classifyBluetoothError(named('NotFoundError', 'No Bluetooth devices found'));
            assert.equal(info.kind, 'not-found');
            assert.equal(info.canRetry, true);
        });

        it('is nothing found otherwise', () => {
            const info = classifyBluetoothError(named('NotFoundError', 'Nothing matched the filters'));
            assert.equal(info.kind, 'not-found');
        });
    });

    it('recognises the connect layer own no-Bluetooth error', () => {
        const info = classifyBluetoothError(new Error('Web Bluetooth is not available. Use a Chromium-based browser'));
        assert.equal(info.kind, 'unavailable');
        assert.equal(info.canRetry, false);
    });

    describe('matching wording regardless of capitalisation', () => {
        // Browsers capitalise these messages however they like, and a message
        // usually starts a sentence: "Failed to connect", not "failed to connect".
        it('recognises "Failed to connect" as a connection failure', () => {
            assert.equal(classifyBluetoothError(new Error('Failed to connect to device')).kind, 'connection-failed');
        });

        it('recognises "Connection attempt failed." as a connection failure', () => {
            assert.equal(classifyBluetoothError(new Error('Connection attempt failed.')).kind, 'connection-failed');
        });

        it('recognises "Timeout" and "timed out" as a timeout', () => {
            assert.equal(classifyBluetoothError(new Error('Operation Timeout')).kind, 'timeout');
            assert.equal(classifyBluetoothError(new Error('The operation timed out')).kind, 'timeout');
        });

        it('recognises "Permission denied" as a permission denial', () => {
            assert.equal(
                classifyBluetoothError(named('NotAllowedError', 'Permission denied')).kind,
                'permission-denied'
            );
        });
    });

    it('recognises a saved device that is no longer permitted as not found', () => {
        // The message connectPower throws for a stale previousDeviceId.
        const info = classifyBluetoothError(new Error('Device abc is not found in the permitted device list'));
        assert.equal(info.kind, 'not-found');
    });

    it('recognises a browser without getDevices() as unavailable and not retryable', () => {
        // The message connectPower throws when previousDeviceId is given but
        // the browser cannot look devices up. Retrying is pointless — the
        // browser will not grow the method — so the caller must fall back to
        // a chooser rather than try the same call again.
        const info = classifyBluetoothError(
            new Error(
                'Cannot reconnect to saved device abc without a chooser: ' +
                    'this browser does not support getDevices()'
            )
        );
        assert.equal(info.kind, 'unavailable');
        assert.equal(info.canRetry, false);
    });

    it('keeps a saved-device lookup that failed retryable', () => {
        // The third saved-device case, and the reason the branch above cannot
        // simply match on "saved device": a lookup that threw may well succeed
        // next time, so this one stays retryable.
        const info = classifyBluetoothError(new Error('Could not look up saved device abc'));
        assert.equal(info.canRetry, true);
    });

    it('inspects error.cause when a wrapper message is generic, without looping on cyclic causes', () => {
        const perm = new Error('Could not look up saved device abc', {
            cause: named('SecurityError', 'Access to the feature "bluetooth" is disallowed by permissions policy.'),
        });
        assert.equal(classifyBluetoothError(perm).kind, 'permission-denied');

        const unavailable = new Error('Could not look up saved device abc', {
            cause: named('NotFoundError', 'Bluetooth adapter not available.'),
        });
        assert.equal(classifyBluetoothError(unavailable).kind, 'unavailable');
        assert.equal(classifyBluetoothError(unavailable).canRetry, false);

        const cyclic: Error & { cause?: unknown } = new Error('generic wrapper');
        cyclic.cause = cyclic;
        assert.equal(classifyBluetoothError(cyclic).kind, 'unknown');
    });

    it('does not misclassify a setupTimeoutMs RangeError as a Bluetooth timeout', () => {
        const err = new RangeError('setupTimeoutMs must be an integer between 1 and 2147483647, or Infinity');
        assert.equal(classifyBluetoothError(err).kind, 'unknown');
    });

    it('reads name and message from an error-like object that is not an Error', () => {
        // Errors crossing a realm, a worker, or a serialisation boundary lose
        // their prototype but keep their fields.
        const info = classifyBluetoothError({
            name: 'NotFoundError',
            message: 'User cancelled the requestDevice() chooser.',
        });
        assert.equal(info.kind, 'cancelled');
    });

    it('treats null, null-prototype, and non-stringifiable objects safely', () => {
        assert.equal(classifyBluetoothError(null).kind, 'unknown');
        // What a catch receives from Promise.reject() with no reason.
        assert.equal(classifyBluetoothError(undefined).kind, 'unknown');
        assert.equal(classifyBluetoothError({ code: 42 }).kind, 'unknown');
        assert.equal(classifyBluetoothError({ name: 7, message: ['GATT'] }).kind, 'unknown');
        assert.equal(classifyBluetoothError(Object.create(null)).kind, 'unknown');
        assert.equal(
            classifyBluetoothError(Object.assign(Object.create(null), { name: 'NotFoundError' })).kind,
            'not-found'
        );
        assert.equal(
            classifyBluetoothError({
                toString() {
                    throw new Error('unconvertible');
                },
            }).kind,
            'unknown'
        );
    });

    it('classifies by name alone when the message is unhelpful', () => {
        assert.equal(classifyBluetoothError(named('SecurityError', '')).kind, 'permission-denied');
        assert.equal(
            classifyBluetoothError(named('NotAllowedError', 'Web Bluetooth API globally disabled.')).kind,
            'permission-denied'
        );
        assert.equal(classifyBluetoothError(named('NetworkError', '')).kind, 'timeout');
    });

    describe('what each kind needs, beyond a word in the message', () => {
        it('takes only the chooser being dismissed as the rider cancelling', () => {
            // A cancelled kind is never shown, so anything else cancelled must not pass for it.
            assert.notEqual(classifyBluetoothError(named('AbortError', 'The request was cancelled')).kind, 'cancelled');
            assert.notEqual(
                classifyBluetoothError(named('NetworkError', 'GATT operation cancelled')).kind,
                'cancelled'
            );
        });

        it('reads a SecurityError from the message when the error lost its name', () => {
            const info = classifyBluetoothError(
                new Error('SecurityError: Origin is not allowed to access any service.')
            );
            assert.equal(info.kind, 'permission-denied');
        });

        it('says Bluetooth is unavailable for a NotFoundError, not for any message naming Bluetooth', () => {
            // Unavailable tells the rider retrying cannot help.
            const info = classifyBluetoothError(new Error('Bluetooth Device is no longer in range.'));
            assert.notEqual(info.kind, 'unavailable');
            assert.equal(info.canRetry, true);
        });

        it('needs both "connect" and "fail" for a connection failure', () => {
            assert.notEqual(classifyBluetoothError(new Error('Device disconnected')).kind, 'connection-failed');
            assert.notEqual(
                classifyBluetoothError(new Error('Failed to read characteristic')).kind,
                'connection-failed'
            );
        });
    });

    it('returns renderable copy for every kind', () => {
        const samples = [
            new Error('User cancelled the requestDevice() chooser.'),
            new Error('Bluetooth adapter not available'),
            new Error('No devices found'),
            new Error('GATT operation failed'),
            named('SecurityError', 'permission denied'),
            named('SecurityError', NO_GESTURE),
            new SetupTimeoutError(10_000),
            named('NetworkError', 'timeout'),
            new Error('Service heart_rate not found'),
            new Error(SPEED_ONLY),
            new Error('something else'),
        ];
        const kinds = new Set<string>();
        for (const error of samples) {
            const info = classifyBluetoothError(error);
            kinds.add(info.kind);
            assert.ok(info.title.length > 0, `${info.kind} has a title`);
            // The default label is lowercase, so a message may not open with it.
            assert.match(info.message, /^[A-Z].*\.$/, `${info.kind} message is a sentence`);
            assert.equal(info.suggestions.length === 0, info.kind === 'cancelled', `${info.kind} suggestions`);
        }
        assert.equal(kinds.size, 8, 'the samples cover every kind');
    });

    it('says whether retrying can help, as the README table gives it for each kind', () => {
        const readmeCanRetry: Record<BluetoothErrorKind, boolean> = {
            cancelled: true,
            unavailable: false,
            'not-found': true,
            'connection-failed': true,
            'permission-denied': true,
            timeout: true,
            incompatible: true,
            unknown: true,
        };
        // One error per branch: permission-denied, timeout and incompatible have two each.
        const samples = [
            new Error('User cancelled the requestDevice() chooser.'),
            named('SecurityError', NO_GESTURE),
            named('SecurityError', 'permission denied'),
            new SetupTimeoutError(10_000),
            named('NetworkError', 'timeout'),
            new Error(SPEED_ONLY),
            new Error('Service heart_rate not found'),
            new Error('Bluetooth adapter not available'),
            new Error('No devices found'),
            new Error('GATT operation failed'),
            new Error('something else'),
        ];
        const titles = new Set<string>();
        for (const error of samples) {
            const info = classifyBluetoothError(error);
            titles.add(info.title);
            assert.equal(info.canRetry, readmeCanRetry[info.kind], `${info.kind} (${info.title})`);
        }
        assert.equal(titles.size, samples.length, 'each sample reaches a different branch');
    });
});
