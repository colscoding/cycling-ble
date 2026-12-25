import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    initialCadenceState,
    parseCadenceMeasurement,
    parseHeartRateMeasurement,
    parseIndoorBikeData,
    parsePowerCadence,
    parsePowerMeasurement,
} from '../../src/parsers/index.js';

/**
 * Assert that `parse` rejects `view` through the parsers' own length check.
 * Reading past the end of a DataView throws a RangeError too, so the type alone
 * would pass a parser whose check is missing or counts too few bytes.
 */
function assertTooShort(parse: () => unknown, length: number, context: string): void {
    assert.throws(
        parse,
        (error: unknown) => {
            assert.ok(error instanceof RangeError, `${context}: a RangeError`);
            const match = /^BLE packet requires (\d+) bytes, received (\d+)$/.exec(error.message);
            assert.ok(match, `${context}: the length check, not "${error.message}"`);
            assert.equal(Number(match[2]), length, `${context}: reports the bytes received`);
            assert.ok(Number(match[1]) > length, `${context}: asks for more than it got`);
            return true;
        },
        context
    );
}

// Payload fragments follow the Bluetooth characteristic layouts. Generate every
// subset, then cut each complete packet at every byte boundary. No parser flag
// constants or length calculations are imported into the fixtures.
function checkSubsets(
    parse: (value: DataView) => unknown,
    header: number[],
    fields: readonly (readonly [bit: number, bytes: readonly number[]])[]
): void {
    for (let subset = 0; subset < 2 ** fields.length; subset++) {
        const bytes = [...header];
        for (const [index, [bit, payload]] of fields.entries()) {
            if (!(subset & (1 << index))) continue;
            bytes[bit >> 3]! ^= 1 << (bit % 8);
            bytes.push(...payload);
        }
        // A subview also checks that surrounding buffer bytes cannot conceal
        // a truncated notification.
        const buffer = Uint8Array.from([0xff, ...bytes, 0xff]).buffer;
        assert.doesNotThrow(() => parse(new DataView(buffer, 1, bytes.length)));
        for (let length = 0; length < bytes.length; length++) {
            assertTooShort(
                () => parse(new DataView(buffer, 1, length)),
                length,
                `subset ${subset}, truncated to ${length}/${bytes.length} bytes`
            );
        }
    }
}

describe('complete packet length validation', () => {
    it('validates all Indoor Bike Data field combinations, including speed-only and trailing fields', () => {
        checkSubsets(
            parseIndoorBikeData,
            [1, 0],
            [
                [0, [0x10, 0x27]], // inverted More Data: include speed when cleared
                [1, [0x20, 0x27]], // average speed
                [2, [180, 0]], // cadence
                [3, [170, 0]], // average cadence
                [4, [1, 2, 3]], // total distance
                [5, [10, 0]], // resistance, FTMS v1.0 width
                [6, [250, 0]], // power
                [7, [200, 0]], // average power
                [8, [1, 0, 2, 0, 3]], // total energy, energy/hour, energy/minute
                [9, [140]], // heart rate
                [10, [10]], // metabolic equivalent
                [11, [60, 0]], // elapsed time
                [12, [120, 0]], // remaining time
            ]
        );
    });

    it('validates every Cycling Power optional field, including packed angles, for both power and cadence parsers', () => {
        const fields = [
            [0, [100]], // pedal balance
            [2, [10, 0]], // accumulated torque
            [4, [1, 0, 0, 0, 0, 4]], // wheel data
            [5, [1, 0, 0, 4]], // crank data
            [6, [1, 0, 2, 0]], // extreme force
            [7, [3, 0, 4, 0]], // extreme torque
            [8, [0x12, 0x34, 0x56]], // two uint12 angles
            [9, [10, 0]], // top dead spot
            [10, [20, 0]], // bottom dead spot
            [11, [30, 0]], // accumulated energy
        ] as const;
        checkSubsets(parsePowerMeasurement, [0, 0, 250, 0], fields);
        checkSubsets((view) => parsePowerCadence(view, initialCadenceState), [0, 0, 250, 0], fields);
        // Reference/source/offset-compensation bits do not add payload fields.
        assert.equal(parsePowerMeasurement(new DataView(Uint8Array.from([0x0a, 0xf0, 250, 0]).buffer)), 250);
    });

    it('validates CSC packets even when only wheel data is present', () => {
        checkSubsets(
            (view) => parseCadenceMeasurement(view, initialCadenceState),
            [0],
            [
                [0, [1, 0, 0, 0, 0, 4]],
                [1, [1, 0, 0, 4]],
            ]
        );
    });

    for (const header of [
        [0, 72],
        [1, 0x2c, 1],
    ]) {
        it(`validates optional heart-rate fields in ${header.length === 2 ? 'uint8' : 'uint16'} format`, () => {
            checkSubsets(parseHeartRateMeasurement, header, [
                [3, [1, 0]], // energy expended
                [4, [0, 4]], // at least one RR interval
            ]);
        });
    }

    it('accepts multiple complete RR intervals but rejects a partial final interval with standard length copy', () => {
        const bytes = Uint8Array.from([0x18, 72, 1, 0, 0, 4, 0, 4, 0, 4]);
        assert.equal(parseHeartRateMeasurement(new DataView(bytes.buffer)), 72);
        assertTooShort(
            () => parseHeartRateMeasurement(new DataView(bytes.buffer, 0, bytes.length - 1)),
            bytes.length - 1,
            'partial trailing RR interval'
        );
    });

    it('decodes exact values from non-zero DataView byteOffset subviews and boundary values', () => {
        const padded = (bytes: number[]): DataView => {
            const buf = Uint8Array.from([0xde, 0xad, ...bytes, 0xbe, 0xef]).buffer;
            return new DataView(buf, 2, bytes.length);
        };
        assert.equal(parsePowerMeasurement(padded([0x00, 0x00, 0x00, 0x80])), -32768);
        assert.equal(parsePowerMeasurement(padded([0x00, 0x00, 0xff, 0x7f])), 32767);
        assert.equal(parseHeartRateMeasurement(padded([0x00, 0])), 0);
        assert.equal(parseHeartRateMeasurement(padded([0x01, 0x2c, 0x01])), 300);
        assert.deepEqual(parseIndoorBikeData(padded([0x45, 0x00, 0x00, 0x00, 0xfa, 0x00])), {
            powerW: 250,
            cadenceRpm: 0,
        });
    });
});
