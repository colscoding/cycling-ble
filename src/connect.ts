import type {
    BluetoothAdapter,
    ConnectOptions,
    ConnectionStatus,
    Logger,
    ReadingListener,
    SensorConnection,
    SensorReading,
    StatusListener,
} from './types.js';
import { createListeners, reportError } from './listeners.js';
import { isMissingGattAttribute, SetupTimeoutError } from './errors.js';
import { noopLogger } from './logger.js';
import { createReconnectionManager, MAX_TIMER_DELAY_MS } from './reconnection.js';
import {
    initialCadenceState,
    parseCadenceMeasurement,
    parseHeartRateMeasurement,
    parseIndoorBikeData,
    parsePowerCadence,
    parsePowerMeasurement,
    type CadenceState,
} from './parsers/index.js';

// Setup normally takes under a second. This leaves room for a slow sensor.
const DEFAULT_SETUP_TIMEOUT_MS = 10_000;

// Crank event time is a uint16 in 1/1024 s units, wrapping every 64 s.
// After a pause approaching a full wrap, the next crank event can alias to a
// small time delta and produce a phantom high-RPM spike.
const CADENCE_ROLLOVER_GUARD_MS = 60_000;

// A late completion from an abandoned connection must not close a newer
// connection using the same device's GATT server.
const latestGattAttempts = new WeakMap<BluetoothRemoteGATTServer, symbol>();

/** Metrics decoded from one notification, before a timestamp is attached. */
type ReadingFields = Omit<SensorReading, 'timestamp'>;

/**
 * Decodes one characteristic notification. Returns null to emit nothing —
 * a cadence sample with no usable delta, for instance.
 *
 * Parsers may be stateful, so a fresh one is created per connection and again
 * on every reconnect, which resets deltas that a gap would otherwise corrupt.
 */
type ValueParser = (value: DataView, now: number) => ReadingFields | null;

/** One GATT service/characteristic pair a sensor might speak. */
interface ServiceCandidate {
    serviceUuid: BluetoothServiceUUID;
    characteristicUuid: BluetoothCharacteristicUUID;
    createParser: () => ValueParser;
    /**
     * Rejects a device whose service is present but declares that it cannot
     * provide these readings. Runs on every connection, reconnects included.
     */
    verify?: (service: BluetoothRemoteGATTService, logger: Logger, abandoned: () => boolean) => Promise<void>;
}

interface SensorConfig {
    /** Probed in order; the first candidate with both service and characteristic wins. */
    candidates: ServiceCandidate[];
    defaultDeviceName: string;
    sensorName: string;
}

/**
 * Look up an already-permitted device, so reconnecting skips the chooser.
 *
 * Rejects rather than prompting in every failure case, and says which one:
 * a device that is gone, a browser that cannot look devices up at all, and a
 * lookup that failed need different responses from the caller.
 */
async function findPermittedDevice(bluetooth: BluetoothAdapter, deviceId: string): Promise<BluetoothDevice> {
    if (typeof bluetooth.getDevices !== 'function') {
        throw new Error(
            `Cannot reconnect to saved device ${deviceId} without a chooser: ` +
                'this browser does not support getDevices()'
        );
    }

    let devices: BluetoothDevice[];
    try {
        // The adapter is typed structurally, so the concrete Web Bluetooth
        // shapes are reasserted here, where the real typings are available.
        devices = (await bluetooth.getDevices()) as BluetoothDevice[];
    } catch (error) {
        throw new Error(`Could not look up saved device ${deviceId}`, { cause: error });
    }

    const device = devices.find((d) => d.id === deviceId);
    if (!device) {
        throw new Error(`Device ${deviceId} is not found in the permitted device list`);
    }
    return device;
}

/**
 * Settle as `setup` does, or reject with SetupTimeoutError once `limitMs` has
 * passed. Nothing can cancel `setup` itself, so `onTimeout` has to make sure
 * that a late finish does no harm, and `onCancel` lets `disconnect()` clear
 * the timer immediately.
 */
async function limitSetup(
    setup: Promise<void>,
    limitMs: number,
    onTimeout: () => void,
    onCancel: (cancel: () => void) => void
): Promise<void> {
    if (limitMs === Infinity) return setup;

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve, reject) => {
        timeoutId = setTimeout(() => {
            onTimeout();
            reject(new SetupTimeoutError(limitMs));
        }, limitMs);
        onCancel(() => {
            clearTimeout(timeoutId);
            resolve();
        });
    });
    try {
        await Promise.race([setup, limit]);
    } finally {
        clearTimeout(timeoutId);
    }
}

async function connectSensor(config: SensorConfig, options: ConnectOptions = {}): Promise<SensorConnection> {
    const {
        previousDeviceId,
        logger = noopLogger,
        reconnect,
        setupTimeoutMs = DEFAULT_SETUP_TIMEOUT_MS,
        bluetooth = globalThis.navigator?.bluetooth,
    } = options;

    if (!bluetooth) {
        throw new Error(
            'Web Bluetooth is not available. Use a Chromium-based browser over HTTPS or localhost, ' +
                'or pass a `bluetooth` implementation explicitly.'
        );
    }

    if (
        setupTimeoutMs !== Infinity &&
        (!Number.isInteger(setupTimeoutMs) || setupTimeoutMs < 1 || setupTimeoutMs > MAX_TIMER_DELAY_MS)
    ) {
        throw new RangeError(`setupTimeoutMs must be an integer between 1 and ${MAX_TIMER_DELAY_MS}, or Infinity`);
    }

    const readingListeners = createListeners<SensorReading>();
    const statusListeners = createListeners<ConnectionStatus>();

    let characteristic: BluetoothRemoteGATTCharacteristic | null = null;
    let attachedAttempt: symbol | null = null;
    let lastAttempt: symbol | null = null;
    let cancelSetup: (() => void) | null = null;
    let parseValue: ValueParser = () => null;
    let ready = false;
    let hasReadingListener = false;
    // Keep only the newest setup sample; never accumulate a stream while the
    // caller is awaiting the connection or has not attached its first listener.
    let pendingReading: SensorReading | null = null;

    const flushPendingReading = (): void => {
        if (!ready || !hasReadingListener || !pendingReading) return;
        const reading = pendingReading;
        pendingReading = null;
        readingListeners.emit(reading).forEach(reportError);
    };

    // Neither a notification nor a reconnect has a caller to hand a listener's
    // error back to. Reporting it instead of throwing also keeps the caller's
    // bugs out of the reconnection logic: a throw from a 'connected' listener
    // used to register as a failed attempt, and retried forever.
    const pendingStatuses: ConnectionStatus[] = [];
    let notifyingStatus = false;
    let deferredDisconnect = false;
    const notifyStatus = (status: ConnectionStatus): void => {
        // A listener can disconnect during delivery. Finish the current event
        // for every subscriber before delivering that nested transition, so
        // nobody sees 'connected' after the resulting 'disconnected'.
        pendingStatuses.push(status);
        if (notifyingStatus) return;

        notifyingStatus = true;
        try {
            let next: ConnectionStatus | undefined;
            while ((next = pendingStatuses.shift()) !== undefined) {
                statusListeners.emit(next).forEach(reportError);
            }
        } finally {
            notifyingStatus = false;
        }
        // A drop that fired during status delivery (for instance, a 'connected'
        // listener disconnecting another subscription on the same device) runs
        // once every subscriber has finished seeing the current status.
        if (deferredDisconnect) {
            deferredDisconnect = false;
            if (!reconnection.isManualDisconnect()) {
                void reconnection.handleDisconnect(connect);
            }
        }
    };

    const reconnection = createReconnectionManager({
        sensorName: config.sensorName,
        ...(reconnect === undefined ? {} : { options: reconnect }),
        logger,
        onStatusChange: notifyStatus,
        // A setup that hangs once hangs again: 52 reconnects in a row did, to a
        // watch whose own app held the link (Chrome 159, Android 17).
        isFinal: (error) => error instanceof SetupTimeoutError,
    });

    const serviceUuids = config.candidates.map((c) => c.serviceUuid);

    const device =
        previousDeviceId !== undefined
            ? await findPermittedDevice(bluetooth, previousDeviceId)
            : ((await bluetooth.requestDevice({
                  filters: config.candidates.map((c) => ({ services: [c.serviceUuid] })),
                  optionalServices: serviceUuids,
              })) as BluetoothDevice);

    const gatt = device.gatt;
    if (!gatt) {
        throw new Error('GATT server not available on the selected device');
    }

    const deviceName = device.name || config.defaultDeviceName;
    const handleValueChanged = (event: Event): void => {
        const target = event.target as BluetoothRemoteGATTCharacteristic;
        const value = target.value;
        if (!value) return;

        const now = Date.now();
        let fields: ReadingFields | null;
        try {
            fields = parseValue(value, now);
        } catch (error) {
            logger.warn(`Malformed BLE packet from ${deviceName} (${value.byteLength} bytes)`, error);
            return;
        }
        if (!fields) return;

        const reading: SensorReading = { timestamp: now, ...fields };
        if (!ready || !hasReadingListener) {
            pendingReading = reading;
            return;
        }
        readingListeners.emit(reading).forEach(reportError);
    };

    // Every path that ends or replaces a binding goes through here, so none
    // can leave a stale listener, characteristic reference, or setup sample behind.
    const detach = (): void => {
        ready = false;
        pendingReading = null;
        attachedAttempt = null;
        const current = characteristic;
        characteristic = null;
        current?.removeEventListener('characteristicvaluechanged', handleValueChanged);
    };

    const connect = async (): Promise<void> => {
        const attempt = Symbol();
        lastAttempt = attempt;
        latestGattAttempts.set(gatt, attempt);
        const closeAttempt = (): void => {
            if (latestGattAttempts.get(gatt) === attempt) gatt.disconnect();
        };
        let timedOut = false;
        // Asked after every step, since a step can finish long after the caller
        // disconnected or the setup limit gave up on it.
        const abandoned = (): boolean => {
            if (!timedOut && !reconnection.isManualDisconnect()) return false;
            closeAttempt();
            return true;
        };

        const setUp = async (server: BluetoothRemoteGATTServer): Promise<void> => {
            let selected: {
                characteristic: BluetoothRemoteGATTCharacteristic;
                createParser: () => ValueParser;
            } | null = null;
            let lastCandidateError: unknown;
            for (const candidate of config.candidates) {
                try {
                    const service = await server.getPrimaryService(candidate.serviceUuid);
                    if (abandoned()) return;
                    const char = await service.getCharacteristic(candidate.characteristicUuid);
                    if (abandoned()) return;
                    if (candidate.verify) {
                        await candidate.verify(service, logger, abandoned);
                        if (abandoned()) return;
                    }
                    selected = { characteristic: char, createParser: candidate.createParser };
                    break;
                } catch (error) {
                    if (abandoned()) return;
                    // Only absence permits fallback. Preserve permission and
                    // transport failures so callers can diagnose the real problem.
                    if (!isMissingGattAttribute(error)) throw error;
                    lastCandidateError = error;
                }
            }

            if (!selected) {
                throw new Error(`${config.sensorName} exposes none of the expected BLE services`, {
                    cause: lastCandidateError,
                });
            }

            // Drop the previous connection's listener before rebinding. A browser
            // may hand back the same characteristic object on reconnect, and
            // subscribing twice delivers every notification twice — which silently
            // doubles the recorded sample rate rather than failing visibly.
            detach();
            characteristic = selected.characteristic;
            parseValue = selected.createParser();
            // A sensor can notify before startNotifications() resolves. Listen
            // first, but hold delivery until setup is confirmed to have succeeded.
            characteristic.addEventListener('characteristicvaluechanged', handleValueChanged);
            attachedAttempt = attempt;

            await characteristic.startNotifications();
            if (abandoned()) return;
            if (!gatt.connected || attachedAttempt !== attempt) {
                throw new Error('GATT server disconnected during setup');
            }

            ready = true;
            reconnection.reset();
            notifyStatus('connected');
            flushPendingReading();
        };

        try {
            const server = await gatt.connect();
            if (abandoned()) return;
            await limitSetup(
                setUp(server),
                setupTimeoutMs,
                () => {
                    timedOut = true;
                },
                (cancel) => {
                    cancelSetup = cancel;
                }
            );
        } catch (error) {
            detach();
            // Setup can fail after opening the link. Only close our own attempt;
            // an older, abandoned operation must not disconnect its replacement.
            closeAttempt();
            throw error;
        } finally {
            cancelSetup = null;
        }
    };

    let initialized = false;
    const handleGattDisconnect = (): void => {
        detach();
        if (initialized && !reconnection.isManualDisconnect()) {
            if (notifyingStatus) {
                deferredDisconnect = true;
            } else {
                void reconnection.handleDisconnect(connect);
            }
        }
    };
    device.addEventListener('gattserverdisconnected', handleGattDisconnect);

    try {
        await connect();
        if (!ready) throw new Error('GATT server disconnected during setup');
        initialized = true;
    } catch (error) {
        // The caller never receives a connection here, so nothing else can ever
        // clean this up. Left in place, the device listener would start a
        // reconnect loop on the next drop that no one holds a handle to.
        detach();
        device.removeEventListener('gattserverdisconnected', handleGattDisconnect);
        reconnection.markManualDisconnect();
        throw error;
    }

    const connection: SensorConnection = {
        deviceName,
        ...(device.id ? { deviceId: device.id } : {}),

        addListener(listener: ReadingListener): () => void {
            const unsubscribe = readingListeners.add(listener);
            hasReadingListener = true;
            flushPendingReading();
            return unsubscribe;
        },

        onStatusChange(listener: StatusListener): () => void {
            return statusListeners.add(listener);
        },

        disconnect(): void {
            // Teardown often runs twice (an unmount and an unload handler, say);
            // the second call must not announce a second 'disconnected'.
            if (reconnection.isManualDisconnect()) return;
            reconnection.markManualDisconnect();
            cancelSetup?.();
            cancelSetup = null;
            device.removeEventListener('gattserverdisconnected', handleGattDisconnect);
            const activeChar = characteristic;
            detach();
            activeChar?.stopNotifications().catch((e) => logger.debug('stopNotifications failed', e));
            // Do not close a replacement connection that already claimed this device's GATT server.
            if (latestGattAttempts.get(gatt) === lastAttempt) gatt.disconnect();
            // The mock reports this too. A caller rendering state purely from
            // onStatusChange must not be left showing "connected".
            notifyStatus('disconnected');
        },
    };

    return connection;
}

/**
 * Track stateful crank cadence across notifications, resetting the baseline
 * when a new crank event arrives after a long pause where the uint16 1/1024 s
 * event timer may have wrapped around 64 s.
 */
function createCadenceTracker(
    parse: (value: DataView, state: CadenceState) => { rpm: number | null; state: CadenceState }
): (value: DataView, now: number) => number | null {
    let state: CadenceState = initialCadenceState;
    let lastEventAt: number | null = null;
    return (value, now) => {
        const result = parse(value, state);
        const advanced = result.state.lastCrankTime !== state.lastCrankTime;
        const staleGap = advanced && lastEventAt !== null && now - lastEventAt >= CADENCE_ROLLOVER_GUARD_MS;
        if (advanced) lastEventAt = now;
        state = result.state;
        return staleGap ? null : result.rpm;
    };
}

/**
 * Cycling Power Measurement: instantaneous power, plus cadence when the meter
 * includes crank data. Cadence is a delta, so each connection starts fresh.
 */
const cyclingPowerParser = (): ValueParser => {
    const trackCadence = createCadenceTracker(parsePowerCadence);
    return (value, now) => {
        const power = parsePowerMeasurement(value);
        const rpm = trackCadence(value, now);
        return { power, ...(rpm === null ? {} : { cadence: rpm }) };
    };
};

/**
 * FTMS Indoor Bike Data: power and cadence arrive together, so both go into
 * the same frame rather than one of them leaving by a side channel.
 */
const indoorBikeParser = (): ValueParser => (value) => {
    const { powerW, cadenceRpm } = parseIndoorBikeData(value);
    if (powerW === null && cadenceRpm === null) return null;
    return {
        ...(powerW === null ? {} : { power: powerW }),
        ...(cadenceRpm === null ? {} : { cadence: cadenceRpm }),
    };
};

const heartRateParser = (): ValueParser => (value) => ({ heartRate: parseHeartRateMeasurement(value) });

/** CSC cadence is stateful: RPM is a delta, so each connection starts fresh. */
const cscCadenceParser = (): ValueParser => {
    const trackCadence = createCadenceTracker(parseCadenceMeasurement);
    return (value, now) => {
        const rpm = trackCadence(value, now);
        return rpm === null ? null : { cadence: rpm };
    };
};

/** CSC Feature bits 0 and 1: wheel and crank revolution data supported. */
const CSC_FEATURE_WHEEL_DATA = 0x01;
const CSC_FEATURE_CRANK_DATA = 0x02;

/**
 * Reject a sensor whose CSC Feature declares wheel data but no crank data. A
 * speed-only sensor speaks the same service, so the chooser offers it, but it
 * can never yield cadence.
 *
 * Anything less definite passes: a CSC Feature that is missing, unreadable,
 * or declares neither. The spec makes it mandatory, but turning away a sensor
 * that works would leave its rider nothing to try.
 */
async function rejectSpeedOnlySensor(
    service: BluetoothRemoteGATTService,
    logger: Logger,
    abandoned: () => boolean
): Promise<void> {
    let features: DataView;
    try {
        const feature = await service.getCharacteristic('csc_feature');
        if (abandoned()) return;
        features = await feature.readValue();
    } catch (error) {
        logger.debug('Could not read the CSC Feature; assuming the sensor reports cadence', error);
        return;
    }
    // The field is a little-endian uint16, so both bits are in its first byte.
    const bits = features.byteLength > 0 ? features.getUint8(0) : 0;
    if ((bits & CSC_FEATURE_WHEEL_DATA) !== 0 && (bits & CSC_FEATURE_CRANK_DATA) === 0) {
        throw new Error(
            "The sensor's CSC Feature declares wheel revolution data but no crank revolution data: " +
                'it measures speed, not cadence'
        );
    }
}

/**
 * Connect to a power source: a Cycling Power meter, or an FTMS smart trainer.
 *
 * Cycling Power is preferred when its measurement characteristic is present;
 * a missing service or characteristic permits fallback to FTMS. Permission,
 * transport, and notification setup failures reject rather than fall back.
 * Either service can provide cadence alongside power when the device reports it.
 * A power meter's cadence is a delta between crank samples, so it needs two
 * of them after connecting or reconnecting.
 *
 * Opens the browser's device chooser, so call it from a user gesture such as a
 * click, unless `options.previousDeviceId` names a saved device. Rejects when
 * no connection is established, including a cancelled chooser; pass the error
 * to `classifyBluetoothError` for copy to show. Invalid `options.reconnect` or
 * `options.setupTimeoutMs` values reject with a `RangeError` before any device
 * is requested. Automatic reconnection applies only once the returned promise
 * has resolved.
 *
 * @example
 * const connection = await connectPower();
 * connection.addListener(({ power, cadence }) => {
 *     if (power !== undefined) console.log(`${power} W`);
 *     if (cadence !== undefined) console.log(`${cadence} rpm`);
 * });
 */
export function connectPower(options?: ConnectOptions): Promise<SensorConnection> {
    return connectSensor(
        {
            candidates: [
                {
                    serviceUuid: 'cycling_power',
                    characteristicUuid: 'cycling_power_measurement',
                    createParser: cyclingPowerParser,
                },
                {
                    serviceUuid: 'fitness_machine',
                    characteristicUuid: 'indoor_bike_data',
                    createParser: indoorBikeParser,
                },
            ],
            defaultDeviceName: 'Power Sensor',
            sensorName: 'Power sensor',
        },
        options
    );
}

/**
 * Connect to a heart rate monitor speaking the Heart Rate Service. Readings
 * carry `heartRate` in beats per minute.
 *
 * Chooser, rejection, and reconnection behave as for `connectPower`.
 */
export function connectHeartRate(options?: ConnectOptions): Promise<SensorConnection> {
    return connectSensor(
        {
            candidates: [
                {
                    serviceUuid: 'heart_rate',
                    characteristicUuid: 'heart_rate_measurement',
                    createParser: heartRateParser,
                },
            ],
            defaultDeviceName: 'Heart Rate Monitor',
            sensorName: 'Heart rate sensor',
        },
        options
    );
}

/**
 * Connect to a cadence sensor speaking Cycling Speed and Cadence. Readings
 * carry `cadence` in rpm.
 *
 * The sensor reports cumulative crank counters, so cadence is a delta and the
 * first notification after connecting or reconnecting yields no reading. When
 * pedalling stops, most sensors repeat their last crank event, which leaves no
 * delta: readings stop rather than arriving as 0 rpm. Treat cadence that has
 * not updated for a few seconds as zero.
 *
 * Speed-only sensors use the same service, so the chooser offers them too.
 * One whose CSC Feature declares wheel data but no crank data is rejected with
 * an error that `classifyBluetoothError` classifies as `incompatible`.
 *
 * Chooser, rejection, and reconnection behave as for `connectPower`.
 */
export function connectCadence(options?: ConnectOptions): Promise<SensorConnection> {
    return connectSensor(
        {
            candidates: [
                {
                    serviceUuid: 'cycling_speed_and_cadence',
                    characteristicUuid: 'csc_measurement',
                    createParser: cscCadenceParser,
                    verify: rejectSpeedOnlySensor,
                },
            ],
            defaultDeviceName: 'Cadence Sensor',
            sensorName: 'Cadence sensor',
        },
        options
    );
}
