import assert from 'node:assert/strict';
import test from 'node:test';

import { boundedWarmupSleep, remainingWarmupMs, warmupDeadlineReached } from '../src/limits.js';

test('warmupDeadlineReached only trips at or past the deadline', () => {
    assert.equal(warmupDeadlineReached(1_000, 1_000 + 149_999, 150_000), false);
    assert.equal(warmupDeadlineReached(1_000, 1_000 + 150_000, 150_000), true);
});

test('remainingWarmupMs never goes negative', () => {
    assert.equal(remainingWarmupMs(1_000, 1_000 + 30_000, 150_000), 120_000);
    assert.equal(remainingWarmupMs(1_000, 1_000 + 400_000, 150_000), 0);
});

test('boundedWarmupSleep never exceeds the cap, the remaining budget, or zero', () => {
    assert.equal(boundedWarmupSleep(60_000, 150_000), 10_000);
    assert.equal(boundedWarmupSleep(5_000, 2_000), 2_000);
    assert.equal(boundedWarmupSleep(undefined, 150_000), 3_000);
    assert.equal(boundedWarmupSleep(5_000, -100), 0);
});
