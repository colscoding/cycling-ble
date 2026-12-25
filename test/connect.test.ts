import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { connectPower, connectHeartRate, connectCadence } from '../src/connect.js';
import { classifyBluetoothError } from '../src/errors.js';
import type { BluetoothAdapter, ConnectionStatus, SensorReading } from '../src/types.js';
import {
    FakeCharacteristic,
    createFakeBluetooth,
    powerPacket,
    powerCrankPacket,
    indoorBikePacket,
    heartRatePacket,
    cscPacket,
    cscFeature,
    captureReportedErrors,
    recordingLogger,
    waitFor,
} from './helpers/fake-bluetooth.js';

const CYCLING_POWER = 'cycling_power';
const CYCLING_POWER_MEASUREMENT = 'cycling_power_measurement';
const FITNESS_MACHINE = 'fitness_machine';
const INDOOR_BIKE_DATA = 'indoor_bike_data';
const HEART_RATE = 'heart_rate';
const HEART_RATE_MEASUREMENT = 'heart_rate_measurement';

function powerMeterSetup() {
    return createFakeBluetooth({
        deviceName: 'Stages LR',
        services: {
            [CYCLING_POWER]: { [CYCLING_POWER_MEASUREMENT]: new FakeCharacteristic(CYCLING_POWER_MEASUREMENT) },
        },
    });
}

function ftmsTrainerSetup() {
    return createFakeBluetooth({
        deviceName: 'Smart Trainer',
        services: {
            [FITNESS_MACHINE]: { [INDOOR_BIKE_DATA]: new FakeCharacteristic(INDOOR_BIKE_DATA) },
        },
    });
}

describe('connectPower', () => {
    it('uses the Cycling Power Service when the device exposes it', async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth });

        const readings: SensorReading[] = [];
        conn.addListener((r) => readings.push(r));
        fake.characteristic(CYCLING_POWER, CYCLING_POWER_MEASUREMENT).emit(powerPacket(250));

        assert.equal(readings.length, 1);
        assert.equal(readings[0]!.power, 250);
        assert.equal(readings[0]!.cadence, undefined);
        assert.ok(readings[0]!.timestamp > 0);
    });

    it('falls back to FTMS when the Cycling Power Service is absent', async () => {
        const fake = ftmsTrainerSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth });

        const readings: SensorReading[] = [];
        conn.addListener((r) => readings.push(r));
        fake.characteristic(FITNESS_MACHINE, INDOOR_BIKE_DATA).emit(indoorBikePacket(90, 245));

        assert.equal(readings.length, 1);
        assert.equal(readings[0]!.power, 245);
        assert.equal(readings[0]!.cadence, 90, 'cadence rides along in the same frame');
    });

    it('reads a trainer that exposes both services through Cycling Power alone', async () => {
        // Many smart trainers expose both. The fallback tests above cannot
        // tell which one wins, because each of their devices has only one.
        const cp = new FakeCharacteristic(CYCLING_POWER_MEASUREMENT);
        const ftms = new FakeCharacteristic(INDOOR_BIKE_DATA);
        const fake = createFakeBluetooth({
            services: {
                [CYCLING_POWER]: { [CYCLING_POWER_MEASUREMENT]: cp },
                [FITNESS_MACHINE]: { [INDOOR_BIKE_DATA]: ftms },
            },
        });
        const conn = await connectPower({ bluetooth: fake.bluetooth });
        try {
            const readings: SensorReading[] = [];
            conn.addListener((r) => readings.push(r));
            ftms.emit(indoorBikePacket(90, 300));
            cp.emit(powerPacket(250));

            assert.equal(ftms.notificationsStarted, false, 'FTMS is never subscribed');
            assert.equal(ftms.listenerCount, 0);
            assert.deepEqual(
                readings.map((r) => r.power),
                [250]
            );
        } finally {
            conn.disconnect();
        }
    });

    it("reports cadence from a power meter's crank data in the same frame as power", async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth });

        const readings: SensorReading[] = [];
        conn.addListener((r) => readings.push(r));
        const char = fake.characteristic(CYCLING_POWER, CYCLING_POWER_MEASUREMENT);
        char.emit(powerCrankPacket(240, 10, 1024));
        char.emit(powerCrankPacket(250, 11, 2048));

        assert.equal(readings.length, 2, 'power is reported from the first sample');
        assert.equal('cadence' in readings[0]!, false, 'cadence needs a second sample');
        assert.equal(readings[1]!.power, 250);
        assert.equal(readings[1]!.cadence, 60);
    });

    it("starts a power meter's cadence afresh after reconnecting", async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({
            bluetooth: fake.bluetooth,
            reconnect: { baseDelayMs: 5, maxAttempts: 2 },
        });

        const readings: SensorReading[] = [];
        conn.addListener((r) => readings.push(r));
        const char = fake.characteristic(CYCLING_POWER, CYCLING_POWER_MEASUREMENT);
        char.emit(powerCrankPacket(240, 10, 1024));
        char.emit(powerCrankPacket(250, 11, 2048));
        assert.equal(readings[1]!.cadence, 60, 'baseline: cadence flows before the drop');

        let reconnected = false;
        conn.onStatusChange((s) => (reconnected ||= s === 'connected'));
        fake.device.dropConnection();
        await waitFor(() => reconnected, 1000, "'connected'");

        // A plausible delta across the gap (9 revs in 10 s), so only a stale
        // parser, not the plausibility ceiling, could produce a cadence here.
        char.emit(powerCrankPacket(260, 20, 2048 + 10 * 1024));
        assert.equal(readings.length, 3);
        assert.equal('cadence' in readings[2]!, false, 'the first sample after reconnect has no cadence');
    });

    it('exposes the device name and id', async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth });
        assert.equal(conn.deviceName, 'Stages LR');
        assert.equal(conn.deviceId, 'fake-device-1');
    });

    it('falls back to a generic name when the device advertises none', async () => {
        const fake = createFakeBluetooth({
            deviceName: undefined,
            services: {
                [CYCLING_POWER]: { [CYCLING_POWER_MEASUREMENT]: new FakeCharacteristic(CYCLING_POWER_MEASUREMENT) },
            },
        });
        const conn = await connectPower({ bluetooth: fake.bluetooth });
        assert.equal(conn.deviceName, 'Power Sensor');
    });

    it('requests both candidate services so either device can be chosen', async () => {
        const fake = powerMeterSetup();
        await connectPower({ bluetooth: fake.bluetooth });
        const call = fake.requestDeviceCalls[0]!;
        assert.deepEqual(call.filters, [{ services: [CYCLING_POWER] }, { services: [FITNESS_MACHINE] }]);
        assert.deepEqual(call.optionalServices, [CYCLING_POWER, FITNESS_MACHINE]);
    });

    it('unsubscribes a listener', async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth });

        const readings: SensorReading[] = [];
        const unsubscribe = conn.addListener((r) => readings.push(r));
        const char = fake.characteristic(CYCLING_POWER, CYCLING_POWER_MEASUREMENT);

        char.emit(powerPacket(100));
        unsubscribe();
        char.emit(powerPacket(200));

        assert.equal(readings.length, 1, 'the second packet reaches nobody');
    });

    it('subscribes a function once however often it is added', async () => {
        // As with addEventListener: adding the same function again does not
        // double its deliveries, and either returned function removes it.
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth });
        const char = fake.characteristic(CYCLING_POWER, CYCLING_POWER_MEASUREMENT);
        const readings: SensorReading[] = [];
        const listener = (r: SensorReading): void => {
            readings.push(r);
        };

        const unsubscribeFirst = conn.addListener(listener);
        conn.addListener(listener);
        char.emit(powerPacket(100));
        unsubscribeFirst();
        char.emit(powerPacket(200));

        assert.deepEqual(
            readings.map((r) => r.power),
            [100]
        );
        conn.disconnect();
    });

    it('survives a malformed packet without calling listeners', async () => {
        const fake = powerMeterSetup();
        const warnings: unknown[] = [];
        const conn = await connectPower({
            bluetooth: fake.bluetooth,
            logger: { debug: () => {}, info: () => {}, warn: (m) => warnings.push(m), error: () => {} },
        });

        const readings: SensorReading[] = [];
        conn.addListener((r) => readings.push(r));

        // One byte is too short for getInt16 at offset 2; the parser throws.
        fake.characteristic(CYCLING_POWER, CYCLING_POWER_MEASUREMENT).emit(new DataView(new ArrayBuffer(1)));

        assert.equal(readings.length, 0);
        assert.equal(warnings.length, 1, 'the failure is logged, not swallowed silently');
    });

    it('is connected once connect resolves', async () => {
        const fake = powerMeterSetup();
        const statuses: string[] = [];
        const conn = await connectPower({ bluetooth: fake.bluetooth });
        conn.onStatusChange((s) => statuses.push(s));
        // The initial 'connected' fires before any listener can attach, so
        // assert on the connection being live instead.
        assert.equal(fake.device.gatt.connected, true);
        assert.equal(statuses.length, 0);
    });

    it('reconnects after an unexpected drop', async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({
            bluetooth: fake.bluetooth,
            reconnect: { baseDelayMs: 5, maxAttempts: 2 },
        });

        const statuses: string[] = [];
        conn.onStatusChange((s) => statuses.push(s));

        fake.device.dropConnection();
        await waitFor(() => statuses.includes('connected'), 1000, "'connected'");

        assert.ok(statuses.includes('disconnected'));
        assert.equal(fake.device.gatt.connected, true, 'reconnected');
    });

    it('does not reconnect after an explicit disconnect', async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({
            bluetooth: fake.bluetooth,
            reconnect: { baseDelayMs: 5 },
        });

        conn.disconnect();
        fake.device.dropConnection();
        await new Promise((resolve) => setTimeout(resolve, 60));

        assert.equal(fake.device.gatt.connected, false);
        assert.equal(fake.characteristic(CYCLING_POWER, CYCLING_POWER_MEASUREMENT).notificationsStopped, true);
    });

    it('does not resubscribe on reconnect, so one packet stays one reading', async () => {
        // Deliberately uses power rather than cadence. A stateful cadence
        // parser returns null on a duplicated packet (zero time delta), so it
        // would hide a double subscription; a power parser reports it.
        const fake = powerMeterSetup();
        const conn = await connectPower({
            bluetooth: fake.bluetooth,
            reconnect: { baseDelayMs: 5, maxAttempts: 2 },
        });
        const char = fake.characteristic(CYCLING_POWER, CYCLING_POWER_MEASUREMENT);
        assert.equal(char.listenerCount, 1);
        // 'connected' fires only once the characteristic is rebound; the link
        // alone coming back up would be too early to count listeners.
        let reconnected = false;
        conn.onStatusChange((s) => (reconnected ||= s === 'connected'));

        fake.device.dropConnection();
        await waitFor(() => reconnected, 1000, "'connected'");
        assert.equal(char.listenerCount, 1, 'reconnect must not stack a second listener');

        const readings: SensorReading[] = [];
        conn.addListener((r) => readings.push(r));
        char.emit(powerPacket(250));

        assert.equal(readings.length, 1, 'a doubled subscription would silently double the sample rate');
    });

    it('honours a disconnect that lands mid-reconnect', async () => {
        // A user tapping "disconnect" while the UI shows "reconnecting" is
        // ordinary. If the in-flight connect finishes afterwards it would
        // resurrect the connection and keep delivering readings.
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth, reconnect: { baseDelayMs: 1 } });
        const char = fake.characteristic(CYCLING_POWER, CYCLING_POWER_MEASUREMENT);

        const gatt = fake.device.gatt;
        const realConnect = gatt.connect.bind(gatt);
        let releaseConnect!: () => void;
        const connectGate = new Promise<void>((resolve) => {
            releaseConnect = resolve;
        });
        let connectStarted = false;
        gatt.connect = async () => {
            connectStarted = true;
            await connectGate;
            return realConnect();
        };

        try {
            gatt.connected = false;
            fake.device.dropConnection();
            await waitFor(() => connectStarted, 1000, 'reconnect connect() to start');
            conn.disconnect();
            releaseConnect();
            await new Promise<void>((resolve) => setImmediate(resolve));

            assert.equal(gatt.connected, false, 'must not be left connected');
            assert.equal(char.listenerCount, 0, 'must not leave a listener attached');

            const readings: SensorReading[] = [];
            conn.addListener((r) => readings.push(r));
            char.emit(powerPacket(250));
            assert.equal(readings.length, 0, 'must not deliver readings after disconnect');
        } finally {
            conn.disconnect();
            releaseConnect();
        }
    });

    it('removes its characteristic listener on disconnect', async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth });
        const char = fake.characteristic(CYCLING_POWER, CYCLING_POWER_MEASUREMENT);
        assert.equal(char.listenerCount, 1);
        conn.disconnect();
        assert.equal(char.listenerCount, 0);
    });

    it('rejects when the device exposes none of the candidate services', async () => {
        const fake = createFakeBluetooth({ services: {} });
        await assert.rejects(() => connectPower({ bluetooth: fake.bluetooth }), /none of the expected BLE services/);
    });

    it('preserves an unexpected discovery failure unchanged', async () => {
        const char = new FakeCharacteristic(CYCLING_POWER_MEASUREMENT);
        const fake = createFakeBluetooth({ services: { [CYCLING_POWER]: { [CYCLING_POWER_MEASUREMENT]: char } } });
        const gatt = fake.device.gatt;
        const boom = new Error('GATT operation failed for unknown reason');
        gatt.getPrimaryService = async () => {
            throw boom;
        };

        await assert.rejects(
            () => connectPower({ bluetooth: fake.bluetooth }),
            (error: Error) => {
                assert.equal(error, boom, 'the real failure is not replaced by incompatibility');
                return true;
            }
        );
    });

    it('never reconnects when reconnect is false', async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth, reconnect: false });

        const statuses: string[] = [];
        conn.onStatusChange((s) => statuses.push(s));

        fake.device.gatt.connected = false;
        fake.device.dropConnection();
        await new Promise((resolve) => setTimeout(resolve, 60));

        assert.equal(fake.device.gatt.connected, false, 'stays down');
        assert.deepEqual(statuses, ['disconnected'], 'the drop is still reported so the caller can act on it');
    });

    it('leaves nothing attached when the initial connect fails', async () => {
        const fake = createFakeBluetooth({ services: {} });

        await assert.rejects(() => connectPower({ bluetooth: fake.bluetooth, reconnect: { baseDelayMs: 5 } }));

        assert.equal(
            fake.device.listenerCountFor('gattserverdisconnected'),
            0,
            'a surviving listener would reconnect a connection the caller never received'
        );

        fake.device.dropConnection();
        await new Promise((resolve) => setTimeout(resolve, 60));
        assert.equal(fake.device.gatt.connected, false, 'no orphaned reconnect loop');
    });

    it('rejects when no Bluetooth implementation is available', async () => {
        await assert.rejects(
            () => connectPower({ bluetooth: undefined as unknown as Bluetooth }),
            /Web Bluetooth is not available/
        );
    });

    it('reuses a permitted device when previousDeviceId matches', async () => {
        const fake = createFakeBluetooth({
            deviceId: 'saved-1',
            deviceName: 'Saved Meter',
            permitted: true,
            services: {
                [CYCLING_POWER]: { [CYCLING_POWER_MEASUREMENT]: new FakeCharacteristic(CYCLING_POWER_MEASUREMENT) },
            },
        });
        const conn = await connectPower({ bluetooth: fake.bluetooth, previousDeviceId: 'saved-1' });
        assert.equal(conn.deviceName, 'Saved Meter');
        assert.equal(fake.requestDeviceCalls.length, 0, 'no chooser prompt');
    });

    it('reuses the saved device, not the first one in the permitted list', async () => {
        // A rider with a heart-rate strap and a power meter has both permitted.
        const strap = createFakeBluetooth({
            deviceId: 'strap-1',
            deviceName: 'Strap',
            permitted: true,
            services: {
                [HEART_RATE]: { [HEART_RATE_MEASUREMENT]: new FakeCharacteristic(HEART_RATE_MEASUREMENT) },
            },
        });
        const meter = createFakeBluetooth({
            deviceId: 'saved-1',
            deviceName: 'Saved Meter',
            permitted: true,
            services: {
                [CYCLING_POWER]: { [CYCLING_POWER_MEASUREMENT]: new FakeCharacteristic(CYCLING_POWER_MEASUREMENT) },
            },
        });
        const bluetooth: BluetoothAdapter = {
            requestDevice: meter.bluetooth.requestDevice,
            getDevices: async () => [strap.device, meter.device],
        };

        const conn = await connectPower({ bluetooth, previousDeviceId: 'saved-1' });

        assert.equal(conn.deviceId, 'saved-1');
        assert.equal(conn.deviceName, 'Saved Meter');
    });

    it('rejects rather than prompting when a saved device is gone', async () => {
        const fake = createFakeBluetooth({
            deviceId: 'saved-1',
            permitted: false,
            services: {
                [CYCLING_POWER]: { [CYCLING_POWER_MEASUREMENT]: new FakeCharacteristic(CYCLING_POWER_MEASUREMENT) },
            },
        });
        await assert.rejects(
            () => connectPower({ bluetooth: fake.bluetooth, previousDeviceId: 'saved-1' }),
            /not found in the permitted device list/
        );
    });

    it('rejects for a gone saved device with an error classified as not-found', async () => {
        const fake = createFakeBluetooth({ deviceId: 'saved-1', permitted: false, services: {} });
        await assert.rejects(
            () => connectPower({ bluetooth: fake.bluetooth, previousDeviceId: 'saved-1' }),
            (error) => classifyBluetoothError(error).kind === 'not-found'
        );
    });
});

describe('connectHeartRate', () => {
    it('keeps a notification sent while notification setup is still completing', async () => {
        const char = new FakeCharacteristic(HEART_RATE_MEASUREMENT);
        const fake = createFakeBluetooth({ services: { [HEART_RATE]: { [HEART_RATE_MEASUREMENT]: char } } });
        char.startNotifications = async () => {
            char.emit(heartRatePacket(142));
            char.emit(heartRatePacket(145));
            return char;
        };
        const conn = await connectHeartRate({ bluetooth: fake.bluetooth });
        try {
            const readings: SensorReading[] = [];
            conn.addListener((reading) => readings.push(reading));
            assert.deepEqual(
                readings.map((reading) => reading.heartRate),
                [145]
            );
            char.emit(heartRatePacket(150));
            assert.deepEqual(
                readings.map((reading) => reading.heartRate),
                [145, 150]
            );
            const laterReadings: SensorReading[] = [];
            conn.addListener((reading) => laterReadings.push(reading));
            assert.deepEqual(laterReadings, [], 'the setup sample is delivered only once');
        } finally {
            conn.disconnect();
        }
    });

    it('receives the first notification from a new characteristic after reconnecting', async () => {
        const original = new FakeCharacteristic(HEART_RATE_MEASUREMENT);
        const fake = createFakeBluetooth({ services: { [HEART_RATE]: { [HEART_RATE_MEASUREMENT]: original } } });
        const conn = await connectHeartRate({ bluetooth: fake.bluetooth, reconnect: { baseDelayMs: 1 } });
        try {
            const readings: SensorReading[] = [];
            conn.addListener((reading) => readings.push(reading));
            const replacement = new FakeCharacteristic(HEART_RATE_MEASUREMENT);
            replacement.startNotifications = async () => {
                replacement.emit(heartRatePacket(155));
                return replacement;
            };
            const service = await fake.device.gatt.getPrimaryService(HEART_RATE);
            service.getCharacteristic = async () => replacement;
            let reconnected = false;
            conn.onStatusChange((status) => (reconnected ||= status === 'connected'));
            fake.device.dropConnection();
            await waitFor(() => reconnected);
            assert.deepEqual(
                readings.map((reading) => reading.heartRate),
                [155]
            );
            assert.equal(original.listenerCount, 0);
        } finally {
            conn.disconnect();
        }
    });

    it('discards setup samples when restoring notifications fails', async () => {
        const char = new FakeCharacteristic(HEART_RATE_MEASUREMENT);
        const fake = createFakeBluetooth({ services: { [HEART_RATE]: { [HEART_RATE_MEASUREMENT]: char } } });
        const conn = await connectHeartRate({
            bluetooth: fake.bluetooth,
            reconnect: { baseDelayMs: 1, maxAttempts: 1 },
        });
        try {
            const readings: SensorReading[] = [];
            conn.addListener((reading) => readings.push(reading));
            char.startNotifications = async () => {
                char.emit(heartRatePacket(155));
                throw new Error('Notification setup failed');
            };
            let failed = false;
            conn.onStatusChange((status) => (failed ||= status === 'failed'));
            fake.device.dropConnection();
            await waitFor(() => failed);
            assert.deepEqual(readings, []);
            assert.equal(char.listenerCount, 0);
        } finally {
            conn.disconnect();
        }
    });

    it('yields heartRate readings', async () => {
        const fake = createFakeBluetooth({
            deviceName: 'HRM-Pro',
            services: {
                [HEART_RATE]: { [HEART_RATE_MEASUREMENT]: new FakeCharacteristic(HEART_RATE_MEASUREMENT) },
            },
        });
        const conn = await connectHeartRate({ bluetooth: fake.bluetooth });

        const readings: SensorReading[] = [];
        conn.addListener((r) => readings.push(r));
        fake.characteristic(HEART_RATE, HEART_RATE_MEASUREMENT).emit(heartRatePacket(142));

        assert.equal(readings[0]!.heartRate, 142);
        assert.equal(readings[0]!.power, undefined);
    });
});

describe('connectCadence', () => {
    const CSC = 'cycling_speed_and_cadence';
    const CSC_MEASUREMENT = 'csc_measurement';

    function cadenceSetup() {
        return createFakeBluetooth({
            deviceName: 'Cadence Pod',
            services: { [CSC]: { [CSC_MEASUREMENT]: new FakeCharacteristic(CSC_MEASUREMENT) } },
        });
    }

    it('emits nothing for the first notification, because RPM needs a delta', async () => {
        const fake = cadenceSetup();
        const conn = await connectCadence({ bluetooth: fake.bluetooth });

        const readings: SensorReading[] = [];
        conn.addListener((r) => readings.push(r));
        fake.characteristic(CSC, CSC_MEASUREMENT).emit(cscPacket(10, 1024));

        assert.equal(readings.length, 0, 'a lone cumulative sample yields no cadence');
    });

    it('emits cadence once two samples have arrived', async () => {
        const fake = cadenceSetup();
        const conn = await connectCadence({ bluetooth: fake.bluetooth });

        const readings: SensorReading[] = [];
        conn.addListener((r) => readings.push(r));
        const char = fake.characteristic(CSC, CSC_MEASUREMENT);
        char.emit(cscPacket(10, 1024));
        char.emit(cscPacket(11, 2048));

        assert.equal(readings.length, 1);
        assert.equal(readings[0]!.cadence, 60);
        assert.equal(readings[0]!.power, undefined);
    });

    it('starts from a clean parser after reconnecting', async () => {
        const fake = cadenceSetup();
        const conn = await connectCadence({
            bluetooth: fake.bluetooth,
            reconnect: { baseDelayMs: 5, maxAttempts: 2 },
        });

        const readings: SensorReading[] = [];
        conn.addListener((r) => readings.push(r));
        const char = fake.characteristic(CSC, CSC_MEASUREMENT);
        char.emit(cscPacket(10, 1024));
        char.emit(cscPacket(11, 2048));
        assert.equal(readings.length, 1, 'baseline: cadence flows before the drop');

        // Wait for 'connected', which follows the fresh parser being installed.
        let reconnected = false;
        conn.onStatusChange((s) => (reconnected ||= s === 'connected'));
        fake.device.dropConnection();
        await waitFor(() => reconnected, 1000, "'connected'");

        // Crank counters kept running while disconnected. A parser carrying
        // stale state would compute a delta across the gap from this single
        // sample. The values are chosen so that stale delta is plausible —
        // 9 revs in 10 s is 54 rpm — because an implausible one would be
        // rejected by the 300 rpm ceiling anyway and hide a stale parser.
        char.emit(cscPacket(20, 2048 + 10 * 1024));
        assert.equal(readings.length, 1, 'the first sample after reconnect yields nothing');
    });

    describe('reading the CSC Feature', () => {
        const CSC_FEATURE = 'csc_feature';

        function sensorWithFeature(feature: DataView | 'unreadable' | 'missing') {
            const chars: Record<string, FakeCharacteristic> = {
                [CSC_MEASUREMENT]: new FakeCharacteristic(CSC_MEASUREMENT),
            };
            if (feature !== 'missing') {
                const char = new FakeCharacteristic(CSC_FEATURE);
                if (feature !== 'unreadable') char.readResult = feature;
                chars[CSC_FEATURE] = char;
            }
            return createFakeBluetooth({ services: { [CSC]: chars } });
        }

        // A speed-only sensor speaks the same service, so the chooser offers
        // it. Connected, it would never yield a reading.
        for (const [bits, declares] of [
            [0b001, 'wheel data only'],
            [0b101, 'wheel data and multiple locations, but no crank data'],
        ] as const) {
            it(`rejects a sensor that declares ${declares}, as speed-only`, async () => {
                const fake = sensorWithFeature(cscFeature(bits));
                await assert.rejects(
                    () => connectCadence({ bluetooth: fake.bluetooth }),
                    (error) => {
                        const info = classifyBluetoothError(error, { sensorLabel: 'cadence sensor' });
                        assert.equal(info.kind, 'incompatible');
                        assert.match(info.message, /speed/);
                        return true;
                    }
                );
                assert.equal(fake.characteristic(CSC, CSC_MEASUREMENT).notificationsStarted, false);
                assert.equal(fake.device.gatt.connected, false, 'the link is closed again');
                assert.equal(fake.device.listenerCountFor('gattserverdisconnected'), 0);
            });
        }

        // Only a definite speed-only declaration rejects. Turning away a sensor
        // that works would leave its rider nothing to try; letting through one
        // that does not only keeps the old behaviour.
        for (const [declares, feature] of [
            ['crank data', cscFeature(0b010)],
            ['wheel and crank data', cscFeature(0b011)],
            ['neither, against the spec', cscFeature(0b000)],
            ['nothing, in an empty value', new DataView(new ArrayBuffer(0))],
            ['nothing readable', 'unreadable'],
            ['nothing, lacking the characteristic', 'missing'],
        ] as const) {
            it(`yields cadence from a sensor that declares ${declares}`, async () => {
                const fake = sensorWithFeature(feature);
                const conn = await connectCadence({ bluetooth: fake.bluetooth });
                try {
                    const readings: SensorReading[] = [];
                    conn.addListener((r) => readings.push(r));
                    const char = fake.characteristic(CSC, CSC_MEASUREMENT);
                    char.emit(cscPacket(10, 1024));
                    char.emit(cscPacket(11, 2048));
                    assert.deepEqual(
                        readings.map((r) => r.cadence),
                        [60]
                    );
                } finally {
                    conn.disconnect();
                }
            });
        }
    });
});

describe('every connect function', () => {
    const cases = [
        {
            name: 'connectPower',
            fn: connectPower,
            services: [CYCLING_POWER, FITNESS_MACHINE],
            fallback: 'Power Sensor',
        },
        { name: 'connectHeartRate', fn: connectHeartRate, services: [HEART_RATE], fallback: 'Heart Rate Monitor' },
        {
            name: 'connectCadence',
            fn: connectCadence,
            services: ['cycling_speed_and_cadence'],
            fallback: 'Cadence Sensor',
        },
    ];

    for (const { name, fn, services, fallback } of cases) {
        it(`${name} asks the chooser only for its own services`, async () => {
            const fake = createFakeBluetooth({ services: {} });
            await assert.rejects(() => fn({ bluetooth: fake.bluetooth }));
            const call = fake.requestDeviceCalls[0]!;
            assert.deepEqual(
                call.filters,
                services.map((s) => ({ services: [s] }))
            );
            assert.deepEqual(call.optionalServices, services);
        });

        it(`${name} rejects with an error classified as incompatible when no service matches`, async () => {
            const fake = createFakeBluetooth({ deviceName: undefined, services: {} });
            await assert.rejects(
                () => fn({ bluetooth: fake.bluetooth }),
                (error) => classifyBluetoothError(error).kind === 'incompatible'
            );
        });

        it(`${name} names an anonymous device "${fallback}"`, async () => {
            const [serviceUuid] = services;
            const characteristicUuid = {
                [CYCLING_POWER]: CYCLING_POWER_MEASUREMENT,
                [HEART_RATE]: HEART_RATE_MEASUREMENT,
                cycling_speed_and_cadence: 'csc_measurement',
            }[serviceUuid!]!;
            const fake = createFakeBluetooth({
                deviceName: undefined,
                services: { [serviceUuid!]: { [characteristicUuid]: new FakeCharacteristic(characteristicUuid) } },
            });
            const conn = await fn({ bluetooth: fake.bluetooth });
            assert.equal(conn.deviceName, fallback);
            conn.disconnect();
        });
    }
});

describe('connection setup edge cases', () => {
    for (const previousDeviceId of [undefined, 'saved-device']) {
        it(`rejects invalid retry options before ${previousDeviceId ? 'saved-device lookup' : 'the chooser'}`, async () => {
            const fake = powerMeterSetup();
            let lookups = 0;
            const bluetooth: BluetoothAdapter = {
                requestDevice: fake.bluetooth.requestDevice,
                getDevices: async () => {
                    lookups++;
                    return [fake.device];
                },
            };
            for (const reconnect of [{ maxAttempts: NaN }, { baseDelayMs: Infinity }, { maxDelayMs: -1 }]) {
                await assert.rejects(
                    () =>
                        connectPower({
                            bluetooth,
                            ...(previousDeviceId === undefined ? {} : { previousDeviceId }),
                            reconnect,
                        }),
                    RangeError
                );
            }
            assert.equal(fake.requestDeviceCalls.length, 0);
            assert.equal(lookups, 0);
            assert.equal(fake.device.gatt.connected, false);
        });
    }

    for (const stage of ['service', 'characteristic'] as const) {
        for (const [name, kind] of [
            ['SecurityError', 'permission-denied'],
            ['NetworkError', 'timeout'],
        ] as const) {
            it(`preserves ${name} during ${stage} discovery without trying FTMS`, async () => {
                const fake = powerMeterSetup();
                const failure = new DOMException('GATT operation failed', name);
                const gatt = fake.device.gatt;
                const getService = gatt.getPrimaryService.bind(gatt);
                const probed: string[] = [];
                gatt.getPrimaryService = async (uuid) => {
                    probed.push(uuid);
                    if (stage === 'service') throw failure;
                    const service = await getService(uuid);
                    service.getCharacteristic = async () => {
                        throw failure;
                    };
                    return service;
                };
                await assert.rejects(
                    () => connectPower({ bluetooth: fake.bluetooth }),
                    (error) => {
                        assert.equal(error, failure);
                        assert.equal(classifyBluetoothError(error).kind, kind);
                        return true;
                    }
                );
                assert.deepEqual(probed, [CYCLING_POWER]);
                assert.equal(gatt.connected, false);
                assert.equal(fake.device.listenerCountFor('gattserverdisconnected'), 0);
            });
        }
    }

    it('falls back when the preferred service lacks its measurement characteristic', async () => {
        const fake = createFakeBluetooth({
            services: {
                [CYCLING_POWER]: {},
                [FITNESS_MACHINE]: { [INDOOR_BIKE_DATA]: new FakeCharacteristic(INDOOR_BIKE_DATA) },
            },
        });
        const conn = await connectPower({ bluetooth: fake.bluetooth });
        try {
            assert.equal(fake.characteristic(FITNESS_MACHINE, INDOOR_BIKE_DATA).notificationsStarted, true);
        } finally {
            conn.disconnect();
        }
    });

    it('retains the absent-service cause when no candidates match', async () => {
        const fake = createFakeBluetooth({ services: {} });
        await assert.rejects(
            () => connectPower({ bluetooth: fake.bluetooth }),
            (error: Error) => {
                assert.equal((error.cause as DOMException).name, 'NotFoundError');
                assert.equal(classifyBluetoothError(error).kind, 'incompatible');
                return true;
            }
        );
    });

    it('propagates a cancelled chooser unchanged and attaches nothing', async () => {
        const cancelled = new Error('User cancelled the requestDevice() chooser.');
        cancelled.name = 'NotFoundError';
        const fake = createFakeBluetooth({ services: {}, rejectRequest: cancelled });

        await assert.rejects(
            () => connectPower({ bluetooth: fake.bluetooth }),
            (error) => error === cancelled
        );
        assert.equal(classifyBluetoothError(cancelled).kind, 'cancelled');
        assert.equal(fake.device.listenerCountFor('gattserverdisconnected'), 0);
    });

    it('throws an error classified as unavailable when there is no Bluetooth', async () => {
        await assert.rejects(
            () => connectPower({ bluetooth: undefined as unknown as BluetoothAdapter }),
            (error) => classifyBluetoothError(error).kind === 'unavailable'
        );
    });

    it('rejects when the chosen device has no GATT server', async () => {
        const fake = powerMeterSetup();
        Object.defineProperty(fake.device, 'gatt', { value: undefined });
        await assert.rejects(() => connectPower({ bluetooth: fake.bluetooth }), /GATT server not available/);
    });

    it('omits deviceId when the platform exposes none', async () => {
        const fake = createFakeBluetooth({
            deviceId: '',
            services: {
                [CYCLING_POWER]: { [CYCLING_POWER_MEASUREMENT]: new FakeCharacteristic(CYCLING_POWER_MEASUREMENT) },
            },
        });
        const conn = await connectPower({ bluetooth: fake.bluetooth });
        assert.equal('deviceId' in conn, false, 'an omitted key, not an empty string');
    });

    it('rejects without prompting when getDevices() is unavailable, and says that is why', async () => {
        // "Not in the permitted list" would send someone looking for a
        // permission problem that does not exist.
        const fake = powerMeterSetup();
        const bluetooth: BluetoothAdapter = { requestDevice: fake.bluetooth.requestDevice };

        await assert.rejects(
            () => connectPower({ bluetooth, previousDeviceId: 'fake-device-1' }),
            (error: Error) => {
                assert.match(error.message, /does not support getDevices\(\)/);
                assert.doesNotMatch(error.message, /permitted device list/);
                return true;
            }
        );
        assert.equal(fake.requestDeviceCalls.length, 0, 'no chooser prompt');
    });

    it('rejects with the lookup failure as the cause when getDevices() fails', async () => {
        const fake = powerMeterSetup();
        const boom = new Error('permissions backend unavailable');
        const bluetooth: BluetoothAdapter = {
            requestDevice: fake.bluetooth.requestDevice,
            getDevices: async () => {
                throw boom;
            },
        };

        await assert.rejects(
            () => connectPower({ bluetooth, previousDeviceId: 'fake-device-1' }),
            (error: Error) => {
                assert.match(error.message, /could not look up saved device fake-device-1/i);
                assert.equal(error.cause, boom, 'the real failure travels with the error');
                return true;
            }
        );
        assert.equal(fake.requestDeviceCalls.length, 0, 'no chooser prompt');
    });
});

describe('notifications', () => {
    for (const [name, connect, service, characteristic, malformed] of [
        ['power', connectPower, CYCLING_POWER, CYCLING_POWER_MEASUREMENT, [0x20, 0, 250, 0]],
        ['FTMS', connectPower, FITNESS_MACHINE, INDOOR_BIKE_DATA, [0xc1, 0, 200, 0]],
        ['heart rate', connectHeartRate, HEART_RATE, HEART_RATE_MEASUREMENT, [8, 72]],
        ['cadence', connectCadence, 'cycling_speed_and_cadence', 'csc_measurement', [1]],
    ] as const) {
        it(`warns and drops ${name} packets with truncated unused fields`, async () => {
            const char = new FakeCharacteristic(characteristic);
            const fake = createFakeBluetooth({ services: { [service]: { [characteristic]: char } } });
            const { logger, calls } = recordingLogger();
            const conn = await connect({ bluetooth: fake.bluetooth, logger });
            try {
                const readings: SensorReading[] = [];
                conn.addListener((reading) => readings.push(reading));
                char.emit(new DataView(Uint8Array.from(malformed).buffer));
                assert.deepEqual(readings, []);
                assert.equal(calls.warn.length, 1);
                assert.match(calls.warn[0]!, /Malformed BLE packet/);
            } finally {
                conn.disconnect();
            }
        });
    }

    it('ignores a notification that carries no value', async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth });
        const readings: SensorReading[] = [];
        conn.addListener((r) => readings.push(r));

        fake.characteristic(CYCLING_POWER, CYCLING_POWER_MEASUREMENT).emit(undefined);
        assert.equal(readings.length, 0);
    });

    it('delivers each reading to every listener', async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth });
        const a: SensorReading[] = [];
        const b: SensorReading[] = [];
        conn.addListener((r) => a.push(r));
        conn.addListener((r) => b.push(r));

        fake.characteristic(CYCLING_POWER, CYCLING_POWER_MEASUREMENT).emit(powerPacket(180));
        assert.equal(a.length, 1);
        assert.equal(b[0], a[0], 'the same frame object, not a copy per listener');
    });

    it('emits nothing for an FTMS packet with neither power nor cadence', async () => {
        const fake = ftmsTrainerSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth });
        const readings: SensorReading[] = [];
        conn.addListener((r) => readings.push(r));

        const speedOnly = new DataView(new ArrayBuffer(4)); // flags 0: instantaneous speed only
        speedOnly.setUint16(2, 3000, true);
        fake.characteristic(FITNESS_MACHINE, INDOOR_BIKE_DATA).emit(speedOnly);
        assert.equal(readings.length, 0, 'an empty frame is not a reading');
    });

    it('omits the cadence key when an FTMS packet carries only power', async () => {
        const fake = ftmsTrainerSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth });
        const readings: SensorReading[] = [];
        conn.addListener((r) => readings.push(r));

        const powerOnly = new DataView(new ArrayBuffer(4));
        powerOnly.setUint16(0, (1 << 0) | (1 << 6), true);
        powerOnly.setInt16(2, 199, true);
        fake.characteristic(FITNESS_MACHINE, INDOOR_BIKE_DATA).emit(powerOnly);

        assert.equal(readings[0]!.power, 199);
        assert.equal('cadence' in readings[0]!, false);
    });

    it('omits the power key when an FTMS packet carries only cadence', async () => {
        const fake = ftmsTrainerSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth });
        const readings: SensorReading[] = [];
        conn.addListener((r) => readings.push(r));

        const cadenceOnly = new DataView(new ArrayBuffer(4));
        cadenceOnly.setUint16(0, (1 << 0) | (1 << 2), true);
        cadenceOnly.setUint16(2, 160, true);
        fake.characteristic(FITNESS_MACHINE, INDOOR_BIKE_DATA).emit(cadenceOnly);

        assert.equal(readings[0]!.cadence, 80);
        assert.equal('power' in readings[0]!, false);
    });
});

describe('connection lifecycle', () => {
    it('reports disconnected, reconnecting, then connected across a drop', async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth, reconnect: { baseDelayMs: 2 } });
        const statuses: ConnectionStatus[] = [];
        conn.onStatusChange((s) => statuses.push(s));

        fake.device.dropConnection();
        await waitFor(() => statuses.includes('connected'), 1000, "'connected'");

        assert.deepEqual(statuses, ['disconnected', 'reconnecting', 'connected']);
        conn.disconnect();
    });

    for (const disconnectOn of ['connected', 'reconnecting'] as const) {
        for (const throws of [false, true]) {
            it(`keeps statuses ordered when a listener disconnects on ${disconnectOn}${throws ? ' and throws' : ''}`, async () => {
                const reported = captureReportedErrors();
                const fake = powerMeterSetup();
                const conn = await connectPower({ bluetooth: fake.bluetooth, reconnect: { baseDelayMs: 2 } });
                const first: ConnectionStatus[] = [];
                const second: ConnectionStatus[] = [];
                const boom = new Error('ui bug after disconnect');
                const expected: ConnectionStatus[] =
                    disconnectOn === 'connected'
                        ? ['disconnected', 'reconnecting', 'connected', 'disconnected']
                        : ['disconnected', 'reconnecting', 'disconnected'];

                try {
                    conn.onStatusChange((status) => {
                        first.push(status);
                        if (status === disconnectOn) {
                            conn.disconnect();
                            if (throws) throw boom;
                        }
                    });
                    conn.onStatusChange((status) => second.push(status));

                    fake.device.dropConnection();
                    await waitFor(() => second.length === expected.length, 1000, 'all status events');

                    assert.deepEqual(first, expected, 'the initiating listener receives transitions in order');
                    assert.deepEqual(second, expected, 'later listeners finish with the same disconnected status');
                    assert.equal(fake.device.gatt.connected, false);
                    assert.equal(fake.device.listenerCountFor('gattserverdisconnected'), 0);
                    assert.equal(fake.characteristic(CYCLING_POWER, CYCLING_POWER_MEASUREMENT).listenerCount, 0);
                    assert.deepEqual(reported.errors, throws ? [boom] : []);
                } finally {
                    conn.disconnect();
                    reported.restore();
                }
            });
        }
    }

    it('recovers when a connected listener drops a shared device during reconnect', async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth, reconnect: { baseDelayMs: 2, maxAttempts: 2 } });
        const char = fake.characteristic(CYCLING_POWER, CYCLING_POWER_MEASUREMENT);
        const first: ConnectionStatus[] = [];
        const second: ConnectionStatus[] = [];
        let droppedOnce = false;
        try {
            conn.onStatusChange((status) => {
                first.push(status);
                if (status === 'connected' && !droppedOnce) {
                    droppedOnce = true;
                    fake.device.dropConnection();
                }
            });
            conn.onStatusChange((status) => second.push(status));

            fake.device.dropConnection();
            await waitFor(
                () => second.filter((status) => status === 'connected').length === 2,
                1000,
                'second reconnect'
            );

            const expected: ConnectionStatus[] = [
                'disconnected',
                'reconnecting',
                'connected',
                'disconnected',
                'reconnecting',
                'connected',
            ];
            assert.deepEqual(first, expected);
            assert.deepEqual(second, expected);
            assert.equal(fake.device.gatt.connected, true);
            assert.equal(char.listenerCount, 1);

            const readings: SensorReading[] = [];
            conn.addListener((reading) => readings.push(reading));
            char.emit(powerPacket(275));
            assert.deepEqual(
                readings.map((reading) => reading.power),
                [275]
            );
        } finally {
            conn.disconnect();
        }
    });

    it('announces no reconnect when a connected listener drops the link and a disconnected listener disconnects', async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth, reconnect: { baseDelayMs: 2, maxAttempts: 2 } });
        const statuses: ConnectionStatus[] = [];
        let sawConnected = false;
        try {
            conn.onStatusChange((status) => {
                statuses.push(status);
                if (status === 'connected') {
                    sawConnected = true;
                    fake.device.dropConnection();
                } else if (status === 'disconnected' && sawConnected) {
                    conn.disconnect();
                }
            });

            fake.device.dropConnection();
            await waitFor(() => statuses.length === 5, 1000, 'deferred disconnect teardown');
            await new Promise((resolve) => setTimeout(resolve, 20));

            assert.deepEqual(statuses, ['disconnected', 'reconnecting', 'connected', 'disconnected', 'disconnected']);
            assert.equal(fake.device.gatt.connected, false);
        } finally {
            conn.disconnect();
        }
    });

    it('does not reconnect when a connected listener drops the link and a later connected listener disconnects', async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth, reconnect: { baseDelayMs: 2, maxAttempts: 2 } });
        const first: ConnectionStatus[] = [];
        const second: ConnectionStatus[] = [];
        try {
            conn.onStatusChange((status) => {
                first.push(status);
                if (status === 'connected') fake.device.dropConnection();
            });
            conn.onStatusChange((status) => {
                second.push(status);
                if (status === 'connected') conn.disconnect();
            });

            fake.device.dropConnection();
            await waitFor(() => second.length === 4, 1000, 'manual disconnect during connected');
            await new Promise((resolve) => setTimeout(resolve, 20));

            const expected: ConnectionStatus[] = ['disconnected', 'reconnecting', 'connected', 'disconnected'];
            assert.deepEqual(first, expected);
            assert.deepEqual(second, expected);
            assert.equal(fake.device.gatt.connected, false);
        } finally {
            conn.disconnect();
        }
    });

    it('recovers when a setup-reading listener drops the link immediately after reconnect', async () => {
        const char = new FakeCharacteristic(HEART_RATE_MEASUREMENT);
        const fake = createFakeBluetooth({ services: { [HEART_RATE]: { [HEART_RATE_MEASUREMENT]: char } } });
        const conn = await connectHeartRate({
            bluetooth: fake.bluetooth,
            reconnect: { baseDelayMs: 2, maxAttempts: 2 },
        });
        try {
            const statuses: ConnectionStatus[] = [];
            conn.onStatusChange((status) => statuses.push(status));
            let droppedOnce = false;
            conn.addListener(() => {
                if (!droppedOnce) {
                    droppedOnce = true;
                    fake.device.dropConnection();
                }
            });
            const start = char.startNotifications.bind(char);
            let reconnects = 0;
            char.startNotifications = async () => {
                if (++reconnects === 1) char.emit(heartRatePacket(152));
                return start();
            };

            fake.device.dropConnection();
            await waitFor(
                () => statuses.filter((status) => status === 'connected').length === 2,
                1000,
                'reconnect after setup reading drop'
            );

            assert.equal(fake.device.gatt.connected, true);
            assert.equal(char.listenerCount, 1);
        } finally {
            conn.disconnect();
        }
    });

    it('recovers when a microtask queued by a connected listener drops the link', async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth, reconnect: { baseDelayMs: 2, maxAttempts: 2 } });
        const statuses: ConnectionStatus[] = [];
        let droppedOnce = false;
        try {
            conn.onStatusChange((status) => {
                statuses.push(status);
                if (status === 'connected' && !droppedOnce) {
                    droppedOnce = true;
                    queueMicrotask(() => fake.device.dropConnection());
                }
            });

            fake.device.dropConnection();
            await waitFor(
                () => statuses.filter((status) => status === 'connected').length === 2,
                1000,
                'reconnect after microtask drop'
            );
            assert.equal(fake.device.gatt.connected, true);
        } finally {
            conn.disconnect();
        }
    });

    it('reports failed once reconnection gives up', async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth, reconnect: { baseDelayMs: 2, maxAttempts: 2 } });
        const statuses: ConnectionStatus[] = [];
        conn.onStatusChange((s) => statuses.push(s));

        fake.device.gatt.getPrimaryService = async () => {
            throw new Error('GATT operation failed');
        };
        fake.device.dropConnection();
        await waitFor(() => statuses.includes('failed'), 1000, "'failed'");

        assert.deepEqual(statuses, ['disconnected', 'reconnecting', 'reconnecting', 'failed']);
        conn.disconnect();
    });

    it('closes the link when a reconnect attempt fails part-way', async () => {
        // gatt.connect() can succeed and service discovery still fail. Left
        // open, that link ties the sensor to this browser after 'failed', so
        // no other app or device can connect to it.
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth, reconnect: { baseDelayMs: 2, maxAttempts: 2 } });
        const statuses: ConnectionStatus[] = [];
        conn.onStatusChange((s) => statuses.push(s));

        fake.device.gatt.getPrimaryService = async () => {
            throw new Error('GATT operation failed');
        };
        fake.device.dropConnection();
        await waitFor(() => statuses.includes('failed'), 1000, "'failed'");

        assert.equal(fake.device.gatt.connected, false, 'no half-open link after giving up');
        assert.deepEqual(
            statuses,
            ['disconnected', 'reconnecting', 'reconnecting', 'failed'],
            'closing its own link is not mistaken for another drop'
        );
        conn.disconnect();
    });

    it('gives a later drop a full set of attempts after a successful reconnect', async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth, reconnect: { baseDelayMs: 2, maxAttempts: 1 } });
        const statuses: ConnectionStatus[] = [];
        conn.onStatusChange((s) => statuses.push(s));

        fake.device.dropConnection();
        await waitFor(() => statuses.filter((s) => s === 'connected').length === 1, 1000, 'first reconnect');
        fake.device.dropConnection();
        await waitFor(() => statuses.filter((s) => s === 'connected').length === 2, 1000, 'second reconnect');

        assert.equal(statuses.includes('failed'), false, 'the single attempt was not used up by the first drop');
        conn.disconnect();
    });

    it('reports disconnected when the caller disconnects', async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth });
        const statuses: ConnectionStatus[] = [];
        conn.onStatusChange((s) => statuses.push(s));

        conn.disconnect();
        assert.deepEqual(statuses, ['disconnected']);
        assert.equal(fake.device.listenerCountFor('gattserverdisconnected'), 0);
    });

    it('treats a second disconnect() as a no-op', async () => {
        // Teardown code often runs twice — a component unmount plus a page
        // unload handler. The second call must not announce another drop.
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth });
        const char = fake.characteristic(CYCLING_POWER, CYCLING_POWER_MEASUREMENT);
        let stopCalls = 0;
        char.stopNotifications = async () => {
            stopCalls++;
            return char;
        };
        const statuses: ConnectionStatus[] = [];
        conn.onStatusChange((s) => statuses.push(s));

        conn.disconnect();
        conn.disconnect();

        assert.deepEqual(statuses, ['disconnected']);
        assert.equal(stopCalls, 1);
        assert.equal(fake.device.gatt.disconnectCalls, 1);
    });

    it('stops notifying a status listener once unsubscribed', async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth });
        const statuses: ConnectionStatus[] = [];
        const off = conn.onStatusChange((s) => statuses.push(s));

        off();
        conn.disconnect();
        assert.deepEqual(statuses, []);
    });

    it('logs rather than throws when stopNotifications() fails during disconnect', async () => {
        const fake = powerMeterSetup();
        const { logger, calls } = recordingLogger();
        const conn = await connectPower({ bluetooth: fake.bluetooth, logger });
        fake.characteristic(CYCLING_POWER, CYCLING_POWER_MEASUREMENT).stopNotifications = async () => {
            throw new Error('GATT Server is disconnected');
        };

        assert.doesNotThrow(() => conn.disconnect());
        await waitFor(() => calls.debug.some((m) => m.includes('stopNotifications failed')), 1000, 'debug log');
    });
});

describe('listeners that throw', () => {
    // Listener code belongs to the caller, and UI code throws. A browser keeps
    // dispatching an event to its other listeners when one throws, and reports
    // the error; a connection has to behave the same, and must never let the
    // caller's bug reach its own reconnection logic.

    it('still delivers a reading to the other listeners, and reports the error', async () => {
        const reported = captureReportedErrors();
        try {
            const fake = powerMeterSetup();
            const conn = await connectPower({ bluetooth: fake.bluetooth });
            const boom = new Error('ui bug');
            const readings: SensorReading[] = [];
            conn.addListener(() => {
                throw boom;
            });
            conn.addListener((r) => readings.push(r));

            assert.doesNotThrow(() =>
                fake.characteristic(CYCLING_POWER, CYCLING_POWER_MEASUREMENT).emit(powerPacket(200))
            );
            assert.equal(readings.length, 1, 'the second listener is not starved');
            assert.deepEqual(reported.errors, [boom]);
        } finally {
            reported.restore();
        }
    });

    it("does not restart reconnection when a listener throws on 'connected'", async () => {
        // The throw used to count as a failed attempt after the attempt counter
        // had already been reset, so maxAttempts never ran out.
        const reported = captureReportedErrors();
        const fake = powerMeterSetup();
        const conn = await connectPower({
            bluetooth: fake.bluetooth,
            reconnect: { baseDelayMs: 2, maxAttempts: 3 },
        });
        try {
            const gatt = fake.device.gatt;
            const realConnect = gatt.connect.bind(gatt);
            let connectCalls = 0;
            gatt.connect = async () => {
                connectCalls++;
                return realConnect();
            };
            const statuses: ConnectionStatus[] = [];
            conn.onStatusChange((s) => {
                if (s === 'connected') throw new Error('ui bug');
            });
            conn.onStatusChange((s) => statuses.push(s));

            fake.device.dropConnection();
            await waitFor(() => statuses.includes('connected'), 1000, "'connected'");
            await new Promise((resolve) => setTimeout(resolve, 50));

            assert.equal(connectCalls, 1, 'one reconnect, not a loop');
            assert.deepEqual(statuses, ['disconnected', 'reconnecting', 'connected']);
            assert.equal(reported.errors.length, 1);
        } finally {
            // Unconditionally: if the loop is back, it must not outlive the test.
            conn.disconnect();
            reported.restore();
        }
    });

    it("still reconnects when a listener throws on 'disconnected'", async () => {
        const reported = captureReportedErrors();
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth, reconnect: { baseDelayMs: 2 } });
        try {
            conn.onStatusChange((s) => {
                if (s === 'disconnected') throw new Error('ui bug');
            });

            assert.doesNotThrow(() => fake.device.dropConnection());
            await waitFor(() => fake.device.gatt.connected, 1000, 'reconnect');
            assert.equal(reported.errors.length, 1);
        } finally {
            conn.disconnect();
            reported.restore();
        }
    });

    it('rethrows on a later tick where there is no reportError, so the error is never lost', async () => {
        const fake = powerMeterSetup();
        const conn = await connectPower({ bluetooth: fake.bluetooth });
        const readings: SensorReading[] = [];
        conn.addListener(() => {
            throw new Error('ui bug');
        });
        conn.addListener((r) => readings.push(r));

        // Capture the scheduled callback instead of letting it run: thrown for
        // real, it would be an uncaught exception in the test process.
        const target = globalThis as { reportError?: (error: unknown) => void };
        const previousReportError = target.reportError;
        delete target.reportError;
        const scheduled: (() => void)[] = [];
        const realSetTimeout = globalThis.setTimeout;
        globalThis.setTimeout = ((callback: () => void) => {
            scheduled.push(callback);
            return 0;
        }) as unknown as typeof setTimeout;
        try {
            fake.characteristic(CYCLING_POWER, CYCLING_POWER_MEASUREMENT).emit(powerPacket(200));
        } finally {
            globalThis.setTimeout = realSetTimeout;
            if (previousReportError !== undefined) target.reportError = previousReportError;
        }

        assert.equal(readings.length, 1, 'delivery finishes first');
        assert.equal(scheduled.length, 1);
        assert.throws(() => scheduled[0]!(), /ui bug/);
    });
});

describe('audit regressions: shared device teardown, empty previousDeviceId, and cadence rollover', () => {
    it('does not tear down a replacement connection when disconnecting an older dropped handle', async () => {
        const fake = powerMeterSetup();
        const conn1 = await connectPower({ bluetooth: fake.bluetooth, reconnect: false });
        const statuses1: ConnectionStatus[] = [];
        conn1.onStatusChange((s) => statuses1.push(s));

        fake.device.dropConnection();
        assert.deepEqual(statuses1, ['disconnected']);

        const conn2 = await connectPower({ bluetooth: fake.bluetooth });
        const readings2: SensorReading[] = [];
        const statuses2: ConnectionStatus[] = [];
        conn2.addListener((r) => readings2.push(r));
        conn2.onStatusChange((s) => statuses2.push(s));

        const char = fake.characteristic(CYCLING_POWER, CYCLING_POWER_MEASUREMENT);
        char.notificationsStopped = false;
        // Disconnecting the stale dropped handle must leave the active replacement untouched.
        conn1.disconnect();

        assert.equal(fake.device.gatt.connected, true);
        assert.equal(char.notificationsStopped, false);
        assert.deepEqual(statuses2, []);
        char.emit(powerPacket(275));
        assert.deepEqual(
            readings2.map((r) => r.power),
            [275]
        );
        conn2.disconnect();
    });

    it('runs saved-device lookup instead of opening the chooser when previousDeviceId is empty', async () => {
        const fake = powerMeterSetup();
        await assert.rejects(
            () => connectPower({ bluetooth: fake.bluetooth, previousDeviceId: '' }),
            /not found in the permitted device list/
        );
        assert.equal(fake.requestDeviceCalls.length, 0);
    });

    it('resets crank cadence baseline after a 64-second pause instead of emitting a rollover spike', async () => {
        const char = new FakeCharacteristic('csc_measurement');
        const fake = createFakeBluetooth({
            services: {
                cycling_speed_and_cadence: { csc_measurement: char },
            },
        });
        const conn = await connectCadence({ bluetooth: fake.bluetooth });
        const readings: SensorReading[] = [];
        conn.addListener((r) => readings.push(r));

        const cscCrank = (revs: number, eventTime: number): DataView => {
            const view = new DataView(new ArrayBuffer(5));
            view.setUint8(0, 0x02);
            view.setUint16(1, revs & 0xffff, true);
            view.setUint16(3, eventTime & 0xffff, true);
            return view;
        };

        const realNow = Date.now;
        let now = 1_000_000;
        Date.now = () => now;
        try {
            // Normal pedalling: 60 rpm (1 rev in 1024 ticks = 1 s).
            char.emit(cscCrank(100, 1000));
            now += 1000;
            char.emit(cscCrank(101, 2024));
            assert.deepEqual(
                readings.map((r) => r.cadence),
                [60]
            );

            // Pause for 64.25 s while sensor repeats the last crank event at t+30 s and t+61 s.
            now += 30_000;
            char.emit(cscCrank(101, 2024));
            now += 31_000;
            char.emit(cscCrank(101, 2024));
            now += 3_250; // total 64.25 s since last real crank event

            // First pedal stroke after wraparound: raw uint16 delta would be 256 ticks (0.25 s -> 240 rpm).
            char.emit(cscCrank(102, (2024 + 65792) & 0xffff));
            assert.deepEqual(
                readings.map((r) => r.cadence),
                [60],
                'no phantom 240 rpm spike after 64.25 s pause'
            );

            // Second stroke 0.75 s (768 ticks) later yields genuine 80 rpm from the fresh baseline.
            now += 750;
            char.emit(cscCrank(103, (2024 + 65792 + 768) & 0xffff));
            assert.deepEqual(
                readings.map((r) => r.cadence),
                [60, 80]
            );
        } finally {
            Date.now = realNow;
            conn.disconnect();
        }
    });
});
