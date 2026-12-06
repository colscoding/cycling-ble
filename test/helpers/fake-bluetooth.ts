/**
 * A minimal fake of the Web Bluetooth objects the connect layer touches.
 *
 * Only the surface `connect.ts` actually uses is implemented, and the fakes
 * are cast to the DOM types at the boundary. Casting is confined to this file
 * so production code stays honestly typed.
 */

import type { BluetoothAdapter } from '../../src/types.js';

type Listener = (event: Event) => void;

export class FakeCharacteristic {
    public notificationsStarted = false;
    public notificationsStopped = false;
    public value: DataView | undefined;
    /**
     * What readValue() resolves with. Unset, it rejects, as for a
     * characteristic that does not permit reads.
     */
    public readResult: DataView | undefined;
    public readonly uuid: string;
    private listeners: Listener[] = [];

    constructor(uuid: string) {
        this.uuid = uuid;
    }

    /** As in the Web Bluetooth spec, a read also fires characteristicvaluechanged. */
    async readValue(): Promise<DataView> {
        if (!this.readResult) throw new DOMException('GATT operation not permitted.', 'NotSupportedError');
        this.emit(this.readResult);
        return this.readResult;
    }

    async startNotifications(): Promise<FakeCharacteristic> {
        this.notificationsStarted = true;
        return this;
    }

    async stopNotifications(): Promise<FakeCharacteristic> {
        this.notificationsStopped = true;
        return this;
    }

    addEventListener(_type: string, listener: Listener): void {
        this.listeners.push(listener);
    }

    removeEventListener(_type: string, listener: Listener): void {
        this.listeners = this.listeners.filter((l) => l !== listener);
    }

    /** Deliver a notification exactly as the browser would. */
    emit(value: DataView | undefined): void {
        this.value = value;
        const event = { target: this } as unknown as Event;
        for (const listener of [...this.listeners]) listener(event);
    }

    get listenerCount(): number {
        return this.listeners.length;
    }
}

export class FakeService {
    public readonly uuid: string;
    private readonly characteristics: Map<string, FakeCharacteristic>;

    constructor(uuid: string, characteristics: Map<string, FakeCharacteristic>) {
        this.uuid = uuid;
        this.characteristics = characteristics;
    }

    async getCharacteristic(uuid: string): Promise<FakeCharacteristic> {
        const found = this.characteristics.get(uuid);
        if (!found) throw new DOMException(`Characteristic ${uuid} not found`, 'NotFoundError');
        return found;
    }
}

export class FakeGattServer {
    public connected = false;
    public disconnectCalls = 0;
    private readonly services: Map<string, FakeService>;
    private readonly onDisconnected: () => void;

    constructor(services: Map<string, FakeService>, onDisconnected: () => void) {
        this.services = services;
        this.onDisconnected = onDisconnected;
    }

    async connect(): Promise<FakeGattServer> {
        this.connected = true;
        return this;
    }

    /**
     * As in the Web Bluetooth spec, disconnecting a connected server fires
     * gattserverdisconnected at the device — even when the page asked for it.
     * Code that closes its own link has to expect its own handler to run.
     */
    disconnect(): void {
        this.disconnectCalls++;
        if (!this.connected) return;
        this.connected = false;
        this.onDisconnected();
    }

    async getPrimaryService(uuid: string): Promise<FakeService> {
        const found = this.services.get(uuid);
        if (!found) throw new DOMException(`Service ${uuid} not found`, 'NotFoundError');
        return found;
    }
}

export class FakeDevice {
    public readonly id: string;
    public readonly name: string | undefined;
    public readonly services: Map<string, FakeService>;
    public readonly gatt: FakeGattServer;
    private listeners = new Map<string, Listener[]>();

    constructor(id: string, name: string | undefined, services: Map<string, FakeService>) {
        this.id = id;
        this.name = name;
        this.services = services;
        this.gatt = new FakeGattServer(services, () => this.fireDisconnected());
    }

    addEventListener(type: string, listener: Listener): void {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
    }

    removeEventListener(type: string, listener: Listener): void {
        const list = this.listeners.get(type) ?? [];
        this.listeners.set(
            type,
            list.filter((l) => l !== listener)
        );
    }

    /** How many listeners are registered for an event type. */
    listenerCountFor(type: string): number {
        return (this.listeners.get(type) ?? []).length;
    }

    /** Simulate the link dropping: the sensor went out of range, or powered off. */
    dropConnection(): void {
        this.gatt.connected = false;
        this.fireDisconnected();
    }

    private fireDisconnected(): void {
        for (const listener of [...(this.listeners.get('gattserverdisconnected') ?? [])]) {
            listener({} as Event);
        }
    }
}

export interface FakeBluetoothSetup {
    /** service uuid -> characteristic uuid -> characteristic */
    services: Record<string, Record<string, FakeCharacteristic>>;
    deviceId?: string;
    deviceName?: string | undefined;
    /** Whether getDevices() returns the device, for the previousDeviceId path. */
    permitted?: boolean;
    /** Make requestDevice reject, simulating a cancelled chooser. */
    rejectRequest?: Error;
}

export interface FakeBluetooth {
    bluetooth: BluetoothAdapter;
    device: FakeDevice;
    requestDeviceCalls: { filters?: unknown; optionalServices?: unknown }[];
    characteristic(serviceUuid: string, characteristicUuid: string): FakeCharacteristic;
}

/** Build a fake `Bluetooth` plus the device it hands out. */
export function createFakeBluetooth(setup: FakeBluetoothSetup): FakeBluetooth {
    const serviceMap = new Map<string, FakeService>();
    for (const [serviceUuid, chars] of Object.entries(setup.services)) {
        const charMap = new Map<string, FakeCharacteristic>(Object.entries(chars));
        serviceMap.set(serviceUuid, new FakeService(serviceUuid, charMap));
    }

    const device = new FakeDevice(setup.deviceId ?? 'fake-device-1', setup.deviceName, serviceMap);
    const requestDeviceCalls: { filters?: unknown; optionalServices?: unknown }[] = [];

    const bluetooth = {
        async requestDevice(options: { filters?: unknown; optionalServices?: unknown }) {
            requestDeviceCalls.push(options);
            if (setup.rejectRequest) throw setup.rejectRequest;
            return device;
        },
        async getDevices() {
            return setup.permitted ? [device] : [];
        },
    } satisfies BluetoothAdapter;

    return {
        bluetooth,
        device,
        requestDeviceCalls,
        characteristic(serviceUuid: string, characteristicUuid: string): FakeCharacteristic {
            const service = setup.services[serviceUuid];
            if (!service) throw new Error(`test setup has no service ${serviceUuid}`);
            const char = service[characteristicUuid];
            if (!char) throw new Error(`test setup has no characteristic ${characteristicUuid}`);
            return char;
        },
    };
}

/**
 * Resolve once `predicate` holds, polling every few milliseconds; reject after
 * `timeoutMs`. Prefer this over a fixed sleep: it finishes as soon as the
 * condition is met, and a slow CI machine gets the whole timeout, not a guess.
 */
export async function waitFor(predicate: () => boolean, timeoutMs = 1000, what = 'condition'): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 2));
    }
}

/**
 * Install a `globalThis.reportError` that records what it is given, as a
 * browser's would report it. Node has no reportError of its own, so call
 * `restore()` to put it back to absent.
 */
export function captureReportedErrors(): { errors: unknown[]; restore: () => void } {
    const target = globalThis as { reportError?: (error: unknown) => void };
    const previous = target.reportError;
    const errors: unknown[] = [];
    target.reportError = (error) => errors.push(error);
    return {
        errors,
        restore: () => {
            if (previous === undefined) delete target.reportError;
            else target.reportError = previous;
        },
    };
}

/** A logger that records every call, by level. */
export function recordingLogger(): {
    logger: { debug: Log; info: Log; warn: Log; error: Log };
    calls: Record<'debug' | 'info' | 'warn' | 'error', string[]>;
} {
    const calls = { debug: [] as string[], info: [] as string[], warn: [] as string[], error: [] as string[] };
    return {
        calls,
        logger: {
            debug: (m) => calls.debug.push(m),
            info: (m) => calls.info.push(m),
            warn: (m) => calls.warn.push(m),
            error: (m) => calls.error.push(m),
        },
    };
}

type Log = (message: string, ...args: unknown[]) => void;

/** A Cycling Power Measurement payload carrying the given watts. */
export function powerPacket(watts: number): DataView {
    const v = new DataView(new ArrayBuffer(4));
    v.setInt16(2, watts, true);
    return v;
}

/** A Cycling Power Measurement payload carrying watts and crank revolution data. */
export function powerCrankPacket(watts: number, revs: number, timeUnits: number): DataView {
    const v = new DataView(new ArrayBuffer(8));
    v.setUint16(0, 0x0020, true);
    v.setInt16(2, watts, true);
    v.setUint16(4, revs, true);
    v.setUint16(6, timeUnits, true);
    return v;
}

/** An FTMS Indoor Bike Data payload with instantaneous cadence and power. */
export function indoorBikePacket(rpm: number, watts: number): DataView {
    const v = new DataView(new ArrayBuffer(6));
    v.setUint16(0, (1 << 0) | (1 << 2) | (1 << 6), true);
    v.setUint16(2, rpm * 2, true);
    v.setInt16(4, watts, true);
    return v;
}

/** A CSC Measurement payload with crank revolution data only. */
export function cscPacket(revs: number, timeUnits: number): DataView {
    const v = new DataView(new ArrayBuffer(5));
    v.setUint8(0, 0x02);
    v.setUint16(1, revs, true);
    v.setUint16(3, timeUnits, true);
    return v;
}

/** A CSC Feature value. Bit 0: wheel data; bit 1: crank data; bit 2: multiple locations. */
export function cscFeature(bits: number): DataView {
    const v = new DataView(new ArrayBuffer(2));
    v.setUint16(0, bits, true);
    return v;
}

/** A Heart Rate Measurement payload in uint8 format. */
export function heartRatePacket(bpm: number): DataView {
    const v = new DataView(new ArrayBuffer(2));
    v.setUint8(0, 0x00);
    v.setUint8(1, bpm);
    return v;
}
