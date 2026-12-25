import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createListeners } from '../src/listeners.js';

describe('createListeners snapshot semantics', () => {
    it('delivers to a snapshot taken at emit time when listeners subscribe or unsubscribe mid-delivery', () => {
        const listeners = createListeners<string>();
        const log: string[] = [];
        let removeSecond: () => void = () => {};
        const third = (v: string): void => {
            log.push(`third:${v}`);
        };
        listeners.add((v) => {
            log.push(`first:${v}`);
            removeSecond();
            listeners.add(third);
        });
        removeSecond = listeners.add((v) => {
            log.push(`second:${v}`);
        });

        listeners.emit('a');
        assert.deepEqual(log, ['first:a', 'second:a'], 'removed second still runs in snapshot; added third waits');

        log.length = 0;
        listeners.emit('b');
        assert.deepEqual(log, ['first:b', 'third:b'], 'next emit reflects removals and additions');
    });

    it('deduplicates identical functions and collects thrown errors without aborting delivery', () => {
        const listeners = createListeners<number>();
        const seen: number[] = [];
        const fn = (n: number): void => {
            seen.push(n);
        };
        const off1 = listeners.add(fn);
        listeners.add(fn);
        listeners.add(() => {
            throw new Error('boom');
        });

        const errors = listeners.emit(7);
        assert.deepEqual(seen, [7]);
        assert.equal(errors.length, 1);
        off1();
        listeners.emit(8);
        assert.deepEqual(seen, [7]);
    });
});
