// Bounded warmup budgeting. Expedia blocks unpredictably, so retries are limited by
// wall-clock time as well as attempt count; otherwise a bad proxy run can outlast the
// platform's run window before it reports anything.
export const WARMUP_DEADLINE_MS = 150_000;
export const WARMUP_MAX_SLEEP_MS = 10_000;

export function warmupDeadlineReached(startedAt, now = Date.now(), deadlineMs = WARMUP_DEADLINE_MS) {
    return now - startedAt >= deadlineMs;
}

export function remainingWarmupMs(startedAt, now = Date.now(), deadlineMs = WARMUP_DEADLINE_MS) {
    return Math.max(0, deadlineMs - (now - startedAt));
}

export function boundedWarmupSleep(retryAfterMs, remainingMs, defaultMs = 3_000) {
    const requested = Number.isFinite(retryAfterMs) ? retryAfterMs : defaultMs;
    return Math.max(0, Math.min(requested, WARMUP_MAX_SLEEP_MS, Math.max(0, remainingMs)));
}
