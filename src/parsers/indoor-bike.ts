/**
 * Fitness Machine Service (0x1826) — Indoor Bike Data (0x2AD2).
 *
 * Many smart trainers and spin bikes report power and cadence only here, not
 * through the Cycling Power Service. This decodes notifications; the package
 * never writes to the FTMS control point, so there is no resistance or ERG
 * control.
 */

import { MAX_CADENCE_RPM } from './limits.js';
import { requireLength } from './length.js';

/**
 * Bit 0 is "More Data" and is the one inverted flag in the field: when it is
 * CLEAR, Instantaneous Speed is present.
 */
const FLAG_MORE_DATA = 1 << 0;
const FLAG_AVG_SPEED = 1 << 1;
const FLAG_INST_CADENCE = 1 << 2;
const FLAG_AVG_CADENCE = 1 << 3;
const FLAG_TOTAL_DISTANCE = 1 << 4;
/**
 * This parser assumes a 2-byte Resistance Level. The 2026-09-09 GATT
 * Specification Supplement, section 3.139, defines uint8 instead. A packet
 * using that 1-byte layout may fail length validation or shift the power
 * field by one byte. This parser's layout is unconfirmed against hardware.
 * See https://www.bluetooth.com/specifications/gss/.
 */
const FLAG_RESISTANCE = 1 << 5;
const FLAG_INST_POWER = 1 << 6;
const FLAG_AVG_POWER = 1 << 7;
const FLAG_ENERGY = 1 << 8;
const FLAG_HEART_RATE = 1 << 9;
const FLAG_METABOLIC_EQUIVALENT = 1 << 10;
const FLAG_ELAPSED_TIME = 1 << 11;
const FLAG_REMAINING_TIME = 1 << 12;

/** Instantaneous cadence is a uint16 carrying 0.5 rpm per unit. */
const CADENCE_RESOLUTION = 2;

/** Decoded Indoor Bike Data. A field is null when the packet omits it. */
export interface IndoorBikeParseResult {
    /** Instantaneous power in watts. */
    powerW: number | null;
    /** Instantaneous cadence in whole rpm. Also null at 300 rpm or more, as implausible. */
    cadenceRpm: number | null;
}

/**
 * Decode an Indoor Bike Data notification.
 *
 * The uint16 flags field declares which optional fields follow, in a fixed
 * order. Fields we do not use still have to be walked past to find the ones we
 * do, so every skip below is load-bearing. The walk only records where the two
 * decoded fields sit: nothing is read until the whole length is checked.
 *
 * @throws {RangeError} When the flags announce a field the packet is too short
 * to hold.
 */
export function parseIndoorBikeData(value: DataView): IndoorBikeParseResult {
    requireLength(value, 2); // the flags, which every other length depends on
    const flags = value.getUint16(0, true);
    let offset = 2;

    let cadenceOffset: number | null = null;
    let powerOffset: number | null = null;

    if (!(flags & FLAG_MORE_DATA)) offset += 2; // instantaneous speed
    if (flags & FLAG_AVG_SPEED) offset += 2;

    if (flags & FLAG_INST_CADENCE) {
        cadenceOffset = offset;
        offset += 2;
    }

    if (flags & FLAG_AVG_CADENCE) offset += 2;
    if (flags & FLAG_TOTAL_DISTANCE) offset += 3; // uint24
    if (flags & FLAG_RESISTANCE) offset += 2;

    if (flags & FLAG_INST_POWER) {
        powerOffset = offset;
        offset += 2;
    }

    if (flags & FLAG_AVG_POWER) offset += 2;
    if (flags & FLAG_ENERGY) offset += 5; // total (uint16), per hour (uint16), per minute (uint8)
    if (flags & FLAG_HEART_RATE) offset += 1;
    if (flags & FLAG_METABOLIC_EQUIVALENT) offset += 1;
    if (flags & FLAG_ELAPSED_TIME) offset += 2;
    if (flags & FLAG_REMAINING_TIME) offset += 2;
    requireLength(value, offset);

    let cadenceRpm: number | null = null;
    if (cadenceOffset !== null) {
        // Unsigned, so only the ceiling needs checking.
        const raw = Math.round(value.getUint16(cadenceOffset, true) / CADENCE_RESOLUTION);
        cadenceRpm = raw < MAX_CADENCE_RPM ? raw : null;
    }
    const powerW = powerOffset === null ? null : value.getInt16(powerOffset, true);

    return { powerW, cadenceRpm };
}
