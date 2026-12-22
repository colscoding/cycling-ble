import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createReconnectionManager, type ReconnectionManager } from '../src/reconnection.js';
import type { ConnectionStatus } from '../src/types.js';
import { recordingLogger } from './helpers/fake-bluetooth.js';

describe('createReconnectionManager', () => {
    let manager: ReconnectionManager;
    let statuses: ConnectionStatus[];

    beforeEach(() => {
        statuses = [];
    });

    afterEach(async () => {
        manager?.markManualDisconnect();
        await new Promise((resolve) => setTimeout(resolve, 30));
    });

    function make(options: { maxAttempts?: number; baseDelayMs?: number } | false = {}): ReconnectionManager {
        manager = createReconnectionManager({
            sensorName: 'Test Sensor',
            options: options === false ? false : { maxAttempts: 3, baseDelayMs: 5, ...options },
            onStatusChange: (s) => statuses.push(s),
        });
        return manager;
    }

    for (const [option, invalidValues] of [
        ['maxAttempts', [NaN, -1, -Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]],
        ['baseDelayMs', [NaN, -1, Infinity, -Infinity, 1.5, 2 ** 31]],
        ['maxDelayMs', [NaN, -1, Infinity, -Infinity, 1.5, 2 ** 31]],
    ] as const) {
        it(`rejects invalid ${option} values`, () => {
            for (const value of invalidValues) {
                assert.throws(() => createReconnectionManager({ sensorName: 'Test', options: { [option]: value } }), {
                    name: 'RangeError',
                    message: new RegExp(option),
                });
            }
        });
    }

    it('accepts zero attempts and fails without calling the transport', async () => {
        const m = make({ maxAttempts: 0 });
        let calls = 0;
        await m.handleDisconnect(async () => {
            calls++;
        });
        assert.equal(calls, 0);
        assert.deepEqual(statuses, ['disconnected', 'failed']);
    });

    it('accepts the largest supported attempt count and timer delays', async () => {
        const { logger, calls } = recordingLogger();
        manager = createReconnectionManager({
            sensorName: 'Test',
            options: { maxAttempts: Number.MAX_SAFE_INTEGER, baseDelayMs: 2147483647, maxDelayMs: 2147483647 },
            logger,
        });
        const pending = manager.handleDisconnect(async () => {});
        manager.markManualDisconnect();
        await pending;
        assert.match(calls.info[0]!, /in 2147483647ms/);
    });

    it('keeps unlimited zero-delay retries finite and cancellable beyond exponent overflow', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const { logger, calls } = recordingLogger();
        manager = createReconnectionManager({
            sensorName: 'Test',
            options: { maxAttempts: Infinity, baseDelayMs: 0, maxDelayMs: 0 },
            logger,
            onStatusChange: (status) => statuses.push(status),
        });
        let attempts = 0;
        const pending = manager.handleDisconnect(async () => {
            attempts++;
            throw new Error('offline');
        });
        try {
            for (let i = 0; i < 1030; i++) {
                t.mock.timers.tick(0);
                await new Promise<void>((resolve) => setImmediate(resolve));
            }
            manager.markManualDisconnect();
            await pending;
            assert.equal(attempts, 1030);
            assert.equal(statuses.includes('failed'), false);
            assert.ok(
                calls.info
                    .filter((message) => message.includes('attempt'))
                    .every((message) => message.endsWith('in 0ms'))
            );
        } finally {
            manager.markManualDisconnect();
            t.mock.timers.reset();
        }
    });

    it('reports the drop, then reconnects through the caller-supplied connect fn', async () => {
        const m = make();
        let calls = 0;
        await m.handleDisconnect(async () => {
            calls++;
        });
        assert.equal(calls, 1);
        assert.deepEqual(statuses, ['disconnected', 'reconnecting']);
    });

    it('retries with backoff and gives up after maxAttempts', async () => {
        const m = make({ maxAttempts: 2 });
        let calls = 0;
        await m.handleDisconnect(async () => {
            calls++;
            throw new Error('nope');
        });
        // handleDisconnect resolves only once the cycle has ended.
        assert.equal(calls, 2, 'stops after two attempts');
        assert.ok(statuses.includes('failed'), 'reports failure');
    });

    it('gives up at the first error that isFinal picks out, with attempts to spare', async () => {
        const final = new Error('no use');
        manager = createReconnectionManager({
            sensorName: 'Test Sensor',
            options: { maxAttempts: Infinity, baseDelayMs: 0 },
            onStatusChange: (s) => statuses.push(s),
            isFinal: (error) => error === final,
        });
        let calls = 0;
        await manager.handleDisconnect(async () => {
            throw ++calls === 1 ? new Error('try again') : final;
        });
        assert.equal(calls, 2);
        assert.deepEqual(statuses, ['disconnected', 'reconnecting', 'reconnecting', 'failed']);

        await manager.handleDisconnect(async () => {
            calls++;
        });
        assert.equal(calls, 2, 'a later drop does not reopen it');
    });

    it('neither reconnects nor reports a drop after a manual disconnect', async () => {
        const m = make();
        m.markManualDisconnect();
        let calls = 0;
        await m.handleDisconnect(async () => {
            calls++;
        });
        assert.equal(calls, 0);
        assert.deepEqual(statuses, []);
        assert.equal(m.isManualDisconnect(), true);
    });

    it('announces no reconnect when a disconnected listener disconnects', async () => {
        // Bailing out late would still skip the reconnect, but only after
        // announcing 'reconnecting' to every listener first.
        manager = createReconnectionManager({
            sensorName: 'Test Sensor',
            options: { baseDelayMs: 5 },
            onStatusChange: (status) => {
                statuses.push(status);
                if (status === 'disconnected') manager.markManualDisconnect();
            },
        });
        let calls = 0;
        await manager.handleDisconnect(async () => {
            calls++;
        });
        assert.equal(calls, 0);
        assert.deepEqual(statuses, ['disconnected'], 'a reconnect that will not happen must not be announced');
    });

    it('markManualDisconnect stops a pending retry', async () => {
        const m = make({ baseDelayMs: 200 });
        let calls = 0;
        const pending = m.handleDisconnect(async () => {
            calls++;
        });
        m.markManualDisconnect();
        await pending;
        assert.equal(calls, 0, 'the connect fn never runs after cancellation');
    });

    it('settles immediately when a reconnecting listener cancels the retry', async () => {
        manager = createReconnectionManager({
            sensorName: 'Test Sensor',
            options: { baseDelayMs: 2147483647, maxDelayMs: 2147483647 },
            onStatusChange: (status) => {
                statuses.push(status);
                if (status === 'reconnecting') manager.markManualDisconnect();
            },
        });
        let calls = 0;
        let settled = false;
        const pending = manager.handleDisconnect(async () => {
            calls++;
        });
        void pending.then(() => {
            settled = true;
        });

        try {
            await new Promise<void>((resolve) => setImmediate(resolve));
            assert.equal(settled, true, 'cancellation must not wait for the backoff timer');
            assert.equal(calls, 0);
            assert.deepEqual(statuses, ['disconnected', 'reconnecting']);
        } finally {
            manager.markManualDisconnect();
            await pending;
        }
    });

    it('logs cancellation rather than success when cancelled while an attempt resolves', async () => {
        const { logger, calls } = recordingLogger();
        manager = createReconnectionManager({
            sensorName: 'Test Sensor',
            options: { maxAttempts: 3, baseDelayMs: 1 },
            logger,
            onStatusChange: (status) => statuses.push(status),
        });
        await manager.handleDisconnect(async () => {
            manager.markManualDisconnect();
        });
        assert.ok(calls.info.some((message) => message.includes('reconnection cancelled')));
        assert.equal(
            calls.info.some((message) => message.includes('reconnected')),
            false
        );
    });

    it('stops retrying and logs cancellation when cancelled while a failing attempt is in flight', async () => {
        const { logger, calls } = recordingLogger();
        manager = createReconnectionManager({
            sensorName: 'Test Sensor',
            options: { maxAttempts: 5, baseDelayMs: 1 },
            logger,
            onStatusChange: (status) => statuses.push(status),
        });
        let callsCount = 0;
        await manager.handleDisconnect(async () => {
            callsCount++;
            manager.markManualDisconnect();
            throw new Error('failed after the caller gave up');
        });
        assert.equal(callsCount, 1, 'no further attempt once cancelled');
        assert.deepEqual(statuses, ['disconnected', 'reconnecting'], 'and no failure announced for a cancelled cycle');
        assert.ok(calls.info.some((message) => message.includes('reconnection cancelled')));
        assert.equal(calls.error.length, 0);
    });

    it('ignores a re-entrant handleDisconnect triggered during disconnected status delivery', async () => {
        let calls = 0;
        const connectFn = async (): Promise<void> => {
            calls++;
        };
        manager = createReconnectionManager({
            sensorName: 'Test Sensor',
            options: { maxAttempts: 3, baseDelayMs: 5 },
            onStatusChange: (status) => {
                statuses.push(status);
                if (status === 'disconnected') void manager.handleDisconnect(connectFn);
            },
        });
        await manager.handleDisconnect(connectFn);
        assert.equal(calls, 1);
        assert.deepEqual(statuses, ['disconnected', 'reconnecting']);
    });

    it('remains usable if a disconnected status callback throws synchronously', async () => {
        let shouldThrow = true;
        manager = createReconnectionManager({
            sensorName: 'Test Sensor',
            options: { maxAttempts: 2, baseDelayMs: 1 },
            onStatusChange: (status) => {
                statuses.push(status);
                if (status === 'disconnected' && shouldThrow) {
                    shouldThrow = false;
                    throw new Error('callback bug');
                }
            },
        });
        assert.throws(() => void manager.handleDisconnect(async () => {}), /callback bug/);
        let calls = 0;
        await manager.handleDisconnect(async () => {
            calls++;
        });
        assert.equal(calls, 1);
        assert.deepEqual(statuses, ['disconnected', 'disconnected', 'reconnecting']);
    });

    it('resolves rather than rejects when a status callback throws mid-cycle', async () => {
        // connect.ts starts each cycle with `void handleDisconnect(...)`, so a
        // rejection here would surface as an unhandled one. The error is logged
        // instead, and the manager stays usable for the next drop.
        const { logger, calls } = recordingLogger();
        let thrown = false;
        manager = createReconnectionManager({
            sensorName: 'Test Sensor',
            options: { maxAttempts: 3, baseDelayMs: 1 },
            logger,
            onStatusChange: (status) => {
                if (status === 'reconnecting' && !thrown) {
                    thrown = true;
                    throw new Error('callback bug');
                }
            },
        });

        await manager.handleDisconnect(async () => {});
        assert.ok(calls.error.some((message) => message.includes('reconnect failed')));

        let reconnected = false;
        await manager.handleDisconnect(async () => {
            reconnected = true;
        });
        assert.equal(reconnected, true, 'a later drop starts a fresh cycle');
    });

    it('keeps a replacement cycle intact when reset() and a new drop happen during connectFn', async () => {
        let calls = 0;
        let nestedCycle: Promise<void> | undefined;
        manager = createReconnectionManager({
            sensorName: 'Test Sensor',
            options: { maxAttempts: 1, baseDelayMs: 2 },
            onStatusChange: (status) => statuses.push(status),
        });
        const connectFn = async (): Promise<void> => {
            calls++;
            if (calls === 1) {
                manager.reset();
                nestedCycle = manager.handleDisconnect(connectFn);
            }
        };
        await manager.handleDisconnect(connectFn);
        await nestedCycle;
        assert.equal(calls, 2);
        assert.deepEqual(statuses, ['disconnected', 'reconnecting', 'disconnected', 'reconnecting']);
    });

    // connect() calls reset() when an attempt succeeds, and the link can drop
    // again while 'connected' is still being delivered. The replaced cycle then
    // finishes while its replacement is already under way.

    it('leaves the replacement cycle its own attempt budget when the replaced attempt succeeds late', async () => {
        manager = createReconnectionManager({
            sensorName: 'Test Sensor',
            options: { maxAttempts: 2, baseDelayMs: 2 },
            onStatusChange: (status) => statuses.push(status),
        });
        let replacementCalls = 0;
        let replacement: Promise<void> | undefined;

        await manager.handleDisconnect(async () => {
            manager.reset();
            replacement = manager.handleDisconnect(async () => {
                replacementCalls++;
                throw new Error('still out of range');
            });
        });
        await replacement;

        assert.equal(replacementCalls, 2, 'maxAttempts attempts, not a refilled budget');
        assert.deepEqual(statuses, [
            'disconnected',
            'reconnecting',
            'disconnected',
            'reconnecting',
            'reconnecting',
            'failed',
        ]);
    });

    it('still ignores a repeated drop report for the replacement cycle after the replaced one ends', async () => {
        manager = createReconnectionManager({
            sensorName: 'Test Sensor',
            options: { maxAttempts: 2, baseDelayMs: 2 },
            onStatusChange: (status) => statuses.push(status),
        });
        let release = (): void => {};
        const replacementAttempt = new Promise<void>((resolve) => {
            release = resolve;
        });
        let replacement: Promise<void> | undefined;
        let duplicateCalls = 0;

        await manager.handleDisconnect(async () => {
            manager.reset();
            replacement = manager.handleDisconnect(() => replacementAttempt);
        });
        // The browser reports the replacement's drop a second time.
        await manager.handleDisconnect(async () => {
            duplicateCalls++;
        });

        assert.equal(duplicateCalls, 0, 'no second chain racing the replacement');
        assert.deepEqual(statuses, ['disconnected', 'reconnecting', 'disconnected', 'reconnecting']);
        release();
        await replacement;
    });

    it('reset clears the manual flag', async () => {
        const m = make();
        m.markManualDisconnect();
        m.reset();
        assert.equal(m.isManualDisconnect(), false);
        let calls = 0;
        await m.handleDisconnect(async () => {
            calls++;
        });
        assert.equal(calls, 1);
    });

    it('runs one backoff cycle even when the drop is reported repeatedly', async () => {
        // A browser can report the same drop more than once. Each event used to
        // start its own chain, and they raced.
        const m = make({ baseDelayMs: 10 });
        let calls = 0;
        const connectFn = async (): Promise<void> => {
            calls++;
            await new Promise((resolve) => setTimeout(resolve, 20));
        };

        const cycle = m.handleDisconnect(connectFn);
        await m.handleDisconnect(connectFn);
        await m.handleDisconnect(connectFn);
        await cycle;

        assert.equal(calls, 1, 'one reconnect, not one per event');
        assert.deepEqual(statuses, ['disconnected', 'reconnecting'], 'and one round of status events');
    });

    it('doubles the delay each attempt and caps it at maxDelayMs', async () => {
        const { logger, calls } = recordingLogger();
        manager = createReconnectionManager({
            sensorName: 'Test Sensor',
            options: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 4 },
            logger,
            onStatusChange: (s) => statuses.push(s),
        });
        await manager.handleDisconnect(async () => {
            throw new Error('still down');
        });

        const delays = calls.info.map((m) => /in (\d+)ms/.exec(m)?.[1]).filter((d) => d !== undefined);
        assert.deepEqual(delays, ['1', '2', '4', '4', '4']);
        assert.equal(calls.error.filter((m) => m.includes('reconnection failed')).length, 5);
        assert.deepEqual(
            statuses.filter((s) => s === 'failed'),
            ['failed'],
            'failure is reported exactly once'
        );
    });

    it('defaults to 5 attempts starting at 1000 ms', async () => {
        // The README and the ReconnectOptions docs both state these numbers.
        const { logger, calls } = recordingLogger();
        manager = createReconnectionManager({ sensorName: 'Test Sensor', logger });
        const pending = manager.handleDisconnect(async () => {});
        manager.markManualDisconnect();
        await pending;
        assert.match(calls.info[0]!, /attempt 1\/5 in 1000ms/);
    });

    it('caps the default backoff at 10 s', async () => {
        const { logger, calls } = recordingLogger();
        manager = createReconnectionManager({
            sensorName: 'Test Sensor',
            options: { baseDelayMs: 60_000 },
            logger,
        });
        const pending = manager.handleDisconnect(async () => {});
        manager.markManualDisconnect();
        await pending;
        assert.match(calls.info[0]!, /in 10000ms/);
    });

    it('a successful attempt restores the full attempt budget', async () => {
        const m = make({ maxAttempts: 1 });
        await m.handleDisconnect(async () => {});
        await m.handleDisconnect(async () => {});
        assert.equal(statuses.includes('failed'), false);
    });

    it('ignores a drop reported after it has given up', async () => {
        // 'failed' is final. Closing a half-open link can itself fire another
        // disconnect event, and that must not start the announcements again.
        const m = make({ maxAttempts: 1 });
        await m.handleDisconnect(async () => {
            throw new Error('still down');
        });
        assert.deepEqual(statuses, ['disconnected', 'reconnecting', 'failed']);

        let calls = 0;
        await m.handleDisconnect(async () => {
            calls++;
        });

        assert.equal(calls, 0);
        assert.deepEqual(statuses, ['disconnected', 'reconnecting', 'failed'], 'no second disconnected/failed');
    });

    it('reset() after giving up allows reconnection again', async () => {
        const m = make({ maxAttempts: 1 });
        await m.handleDisconnect(async () => {
            throw new Error('still down');
        });
        m.reset();

        let calls = 0;
        await m.handleDisconnect(async () => {
            calls++;
        });
        assert.equal(calls, 1);
    });

    it('never reconnects when reconnection is disabled and ignores duplicate drops', async () => {
        const m = make(false);
        let calls = 0;
        await m.handleDisconnect(async () => {
            calls++;
        });
        await m.handleDisconnect(async () => {
            calls++;
        });
        assert.equal(calls, 0);
        assert.deepEqual(statuses, ['disconnected'], 'still reports the disconnect once');
    });
});
