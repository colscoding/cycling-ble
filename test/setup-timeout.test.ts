import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { connectCadence, connectPower } from '../src/connect.js';
import { SetupTimeoutError } from '../src/errors.js';
import type { ConnectionStatus, SensorConnection, SensorReading } from '../src/types.js';
import { createFakeBluetooth, cscFeature, FakeCharacteristic, powerPacket, waitFor } from './helpers/fake-bluetooth.js';

/** Longer than any fake setup takes, short enough to wait for. */
const SHORT_LIMIT_MS = 20;

function setup() {
    const char = new FakeCharacteristic('cycling_power_measurement');
    const fake = createFakeBluetooth({ services: { cycling_power: { cycling_power_measurement: char } } });
    return { ...fake, char, gatt: fake.device.gatt };
}

function gate() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { promise, release: () => release() };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Follows a promise without waiting for it, so a test can say it is still pending. */
function follow(promise: Promise<SensorConnection>) {
    const state: { connection?: SensorConnection; error?: unknown; settled: boolean } = { settled: false };
    promise.then(
        (connection) => Object.assign(state, { connection, settled: true }),
        (error: unknown) => Object.assign(state, { error, settled: true })
    );
    return state;
}

const STAGES = ['service', 'characteristic', 'notifications'] as const;

describe('a setup that never finishes', () => {
    it('is given ten seconds from when the link came up, then closed and rejected', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const fake = setup();
        fake.char.startNotifications = () => new Promise(() => {});
        const attempt = follow(connectPower({ bluetooth: fake.bluetooth }));
        await flush();

        t.mock.timers.tick(9_999);
        await flush();
        assert.equal(attempt.settled, false, 'still waiting just before the limit');
        assert.equal(fake.gatt.connected, true);

        t.mock.timers.tick(1);
        await flush();
        assert.ok(attempt.error instanceof SetupTimeoutError);
        assert.equal(fake.gatt.connected, false, 'the sensor is free for another app');
        assert.equal(fake.char.listenerCount, 0);
        assert.equal(fake.device.listenerCountFor('gattserverdisconnected'), 0);
    });

    for (const stage of STAGES) {
        it(`is given up on when the ${stage} step hangs`, async () => {
            const fake = setup();
            const service = await fake.gatt.getPrimaryService('cycling_power');
            if (stage === 'service') fake.gatt.getPrimaryService = () => new Promise(() => {});
            if (stage === 'characteristic') service.getCharacteristic = () => new Promise(() => {});
            if (stage === 'notifications') fake.char.startNotifications = () => new Promise(() => {});

            await assert.rejects(
                connectPower({ bluetooth: fake.bluetooth, setupTimeoutMs: SHORT_LIMIT_MS }),
                SetupTimeoutError
            );
            assert.equal(fake.gatt.connected, false);
        });
    }

    it('does not go on subscribing when closing the link ends a hanging CSC Feature read', async () => {
        // connectCadence carries on without the CSC Feature when reading it
        // fails, and closing the link is one way to make that read fail.
        const measurement = new FakeCharacteristic('csc_measurement');
        const feature = new FakeCharacteristic('csc_feature');
        const fake = createFakeBluetooth({
            services: { cycling_speed_and_cadence: { csc_measurement: measurement, csc_feature: feature } },
        });
        const linkClosed = gate();
        fake.device.addEventListener('gattserverdisconnected', () => linkClosed.release());
        feature.readValue = async () => {
            await linkClosed.promise;
            return cscFeature(0b010);
        };

        await assert.rejects(
            connectCadence({ bluetooth: fake.bluetooth, setupTimeoutMs: SHORT_LIMIT_MS }),
            SetupTimeoutError
        );
        await flush();
        assert.equal(measurement.notificationsStarted, false);
        assert.equal(measurement.listenerCount, 0);
    });
});

describe('what the setup limit leaves alone', () => {
    it('does not count the time it takes to bring the link up', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const fake = setup();
        const linkUp = gate();
        const connect = fake.gatt.connect.bind(fake.gatt);
        fake.gatt.connect = async () => {
            await linkUp.promise;
            return connect();
        };
        const attempt = follow(connectPower({ bluetooth: fake.bluetooth }));
        await flush();

        t.mock.timers.tick(60_000);
        await flush();
        assert.equal(attempt.settled, false);

        linkUp.release();
        await flush();
        assert.ok(attempt.connection, 'connects once the link is up');
        attempt.connection.disconnect();
    });

    it('does not end a connection that was set up in time', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const fake = setup();
        const conn = await connectPower({ bluetooth: fake.bluetooth });
        const statuses: ConnectionStatus[] = [];
        conn.onStatusChange((status) => statuses.push(status));

        t.mock.timers.tick(60_000);
        await flush();
        assert.deepEqual(statuses, []);
        assert.equal(fake.gatt.connected, true);
        conn.disconnect();
    });

    it('waits for as long as it takes when the limit is Infinity', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const fake = setup();
        const held = gate();
        const start = fake.char.startNotifications.bind(fake.char);
        fake.char.startNotifications = async () => {
            await held.promise;
            return start();
        };
        const attempt = follow(connectPower({ bluetooth: fake.bluetooth, setupTimeoutMs: Infinity }));
        await flush();

        t.mock.timers.tick(2 ** 31 - 1);
        await flush();
        assert.equal(attempt.settled, false);

        held.release();
        await flush();
        assert.ok(attempt.connection);
        attempt.connection.disconnect();
    });

    it('passes on a setup failure that comes before the limit', async () => {
        const fake = setup();
        const failure = new DOMException('GATT Server is disconnected.', 'NetworkError');
        fake.char.startNotifications = async () => {
            throw failure;
        };
        await assert.rejects(connectPower({ bluetooth: fake.bluetooth }), (error) => error === failure);
    });
});

describe('the setupTimeoutMs option', () => {
    for (const value of [NaN, 0, -1, -Infinity, 1.5, 2 ** 31]) {
        it(`rejects ${value} before opening the chooser`, async () => {
            const fake = setup();
            await assert.rejects(connectPower({ bluetooth: fake.bluetooth, setupTimeoutMs: value }), {
                name: 'RangeError',
                message: /setupTimeoutMs/,
            });
            assert.equal(fake.requestDeviceCalls.length, 0);
        });
    }

    it('accepts the longest delay a timer supports', async () => {
        const fake = setup();
        const conn = await connectPower({ bluetooth: fake.bluetooth, setupTimeoutMs: 2 ** 31 - 1 });
        conn.disconnect();
    });
});

describe('an automatic reconnect whose setup never finishes', () => {
    /** A connection whose sensor drops, comes back, and then hangs in setup until released. */
    async function stuckReconnect(stage: (typeof STAGES)[number] = 'notifications') {
        const fake = setup();
        const conn = await connectPower({
            bluetooth: fake.bluetooth,
            reconnect: { baseDelayMs: 1, maxAttempts: Infinity },
            setupTimeoutMs: SHORT_LIMIT_MS,
        });
        const statuses: ConnectionStatus[] = [];
        conn.onStatusChange((status) => statuses.push(status));
        const held = gate();
        let calls = 0;
        const hangOnce = async <T>(name: string, action: () => Promise<T>): Promise<T> => {
            if (name === stage && ++calls === 1) await held.promise;
            return action();
        };
        const service = await fake.gatt.getPrimaryService('cycling_power');
        const getService = fake.gatt.getPrimaryService.bind(fake.gatt);
        const getCharacteristic = service.getCharacteristic.bind(service);
        const start = fake.char.startNotifications.bind(fake.char);
        fake.gatt.getPrimaryService = (uuid) => hangOnce('service', () => getService(uuid));
        service.getCharacteristic = (uuid) => hangOnce('characteristic', () => getCharacteristic(uuid));
        fake.char.startNotifications = () => hangOnce('notifications', start);
        fake.device.dropConnection();
        await waitFor(() => calls === 1, 1000, `the reconnect to reach the ${stage} step`);
        return { fake, conn, statuses, held };
    }

    it('fails at once, because another attempt would hang too', async () => {
        const { fake, conn, statuses } = await stuckReconnect();
        await waitFor(() => statuses.includes('failed'), 1000, "'failed'");
        await pause(SHORT_LIMIT_MS);

        assert.deepEqual(statuses, ['disconnected', 'reconnecting', 'failed']);
        assert.equal(fake.gatt.connected, false);
        assert.equal(fake.char.listenerCount, 0);
        conn.disconnect();
    });

    for (const stage of STAGES) {
        it(`stays failed, and leaves a replacement alone, when a hung ${stage} step finishes after all`, async () => {
            const { fake, conn, statuses, held } = await stuckReconnect(stage);
            const oldReadings: SensorReading[] = [];
            conn.addListener((reading) => oldReadings.push(reading));
            await waitFor(() => statuses.includes('failed'), 1000, "'failed'");

            const replacement = await connectPower({ bluetooth: fake.bluetooth });
            const readings: SensorReading[] = [];
            replacement.addListener((reading) => readings.push(reading));
            held.release();
            await flush();
            fake.char.emit(powerPacket(250));

            assert.deepEqual(statuses, ['disconnected', 'reconnecting', 'failed']);
            assert.equal(fake.gatt.connected, true, 'the late finish does not close the newer link');
            assert.deepEqual(
                readings.map((reading) => reading.power),
                [250]
            );
            assert.deepEqual(oldReadings, []);
            replacement.disconnect();
        });
    }

    it('does not report failed to a caller who disconnected while it hung', async () => {
        const { conn, statuses } = await stuckReconnect();
        conn.disconnect();
        await pause(SHORT_LIMIT_MS * 2);

        assert.deepEqual(statuses, ['disconnected', 'reconnecting', 'disconnected']);
    });

    it('clears the setupTimeoutMs timer immediately when disconnect() runs during a hung reconnect', async () => {
        const fake = setup();
        // Long enough to fail the test if left running and distinguishable in active timers.
        const conn = await connectPower({
            bluetooth: fake.bluetooth,
            reconnect: { baseDelayMs: 1, maxAttempts: 1 },
            setupTimeoutMs: 60_000,
        });
        const held = gate();
        let reached = false;
        const start = fake.char.startNotifications.bind(fake.char);
        fake.char.startNotifications = async () => {
            reached = true;
            await held.promise;
            return start();
        };

        const activeBefore = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
        fake.device.dropConnection();
        await waitFor(() => reached, 1000, 'reconnect to hang on startNotifications');
        const activeDuring = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
        assert.ok(activeDuring > activeBefore, 'setupTimeoutMs timer is active while hung');

        conn.disconnect();
        await flush();
        const activeAfter = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
        assert.equal(activeAfter, activeBefore, 'disconnect() clears the setupTimeoutMs timer immediately');
    });

    it('handles a hung GATT step rejecting after setupTimeoutMs closes the link', async () => {
        const fake = setup();
        const held = gate();
        fake.char.startNotifications = async () => {
            await held.promise;
            throw new DOMException('GATT Server is disconnected.', 'NetworkError');
        };
        await assert.rejects(
            connectPower({ bluetooth: fake.bluetooth, setupTimeoutMs: SHORT_LIMIT_MS }),
            SetupTimeoutError
        );
        held.release();
        await flush();
        assert.equal(fake.gatt.connected, false);
    });

    it('does not issue CSC feature readValue if setupTimeoutMs expires during getCharacteristic', async () => {
        const measurement = new FakeCharacteristic('csc_measurement');
        const featureChar = new FakeCharacteristic('csc_feature');
        const fake = createFakeBluetooth({
            services: {
                cycling_speed_and_cadence: { csc_measurement: measurement, csc_feature: featureChar },
            },
        });
        const service = await fake.device.gatt.getPrimaryService('cycling_speed_and_cadence');
        let readCalls = 0;
        featureChar.readValue = async () => {
            readCalls++;
            return cscFeature(0b010);
        };
        const origGetChar = service.getCharacteristic.bind(service);
        const held = gate();
        service.getCharacteristic = async (uuid: string) => {
            if (uuid === 'csc_feature') await held.promise;
            return origGetChar(uuid);
        };

        await assert.rejects(
            connectCadence({ bluetooth: fake.bluetooth, setupTimeoutMs: SHORT_LIMIT_MS }),
            SetupTimeoutError
        );
        held.release();
        await flush();
        assert.equal(readCalls, 0);
    });
});
