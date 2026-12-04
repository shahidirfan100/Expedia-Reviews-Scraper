import { readFile } from 'node:fs/promises';

import { Actor, log } from 'apify';
import { Dataset } from 'crawlee';
import { Impit } from 'impit';
import { CookieJar } from 'tough-cookie';

import { boundedWarmupSleep, remainingWarmupMs, warmupDeadlineReached } from './limits.js';

await Actor.init();

const HOME_URL = 'https://www.expedia.com/';
const GRAPHQL_URL = 'https://www.expedia.com/graphql';
// Confirmed current Chrome/Firefox impersonation profiles, newest first. These are
// validated against the installed impit version at runtime so an impit upgrade that
// adds or removes a profile cannot crash the actor.
const WARMUP_PROFILE_CANDIDATES = [
    'chrome142',
    'chrome136',
    'chrome131',
    'chrome124',
    'firefox144',
    'firefox135',
    'firefox133',
];
const REVIEWS_DETAIL_PAGE_ID_FALLBACK = 'page.Hotel-Information,U,10';
const REVIEWS_DETAIL_CLIENT_INFO_FALLBACK = 'shopping-pwa,unknown,us-east-1';

const MAX_REVIEW_SESSION_ATTEMPTS = 2;
const PROPERTY_REVIEWS_MIN_PAGE_SIZE = 10;
const OVERLAY_REVIEWS_MIN_PAGE_SIZE = 10;
const PROPERTY_REVIEWS_MAX_PAGE_SIZE = 20;
const OVERLAY_REVIEWS_MAX_PAGE_SIZE = 20;
const RETRY_MIN_PROPERTY_PAGE_SIZE = 5;
const RETRY_MIN_OVERLAY_PAGE_SIZE = 5;
const GRAPHQL_MIN_DELAY_MS = 900;
const GRAPHQL_MAX_DELAY_MS = 1600;
const MAX_GRAPHQL_ATTEMPTS_PER_SESSION = 1;
const DIRECT_WARMUP_ATTEMPTS = 2;
const PROXY_WARMUP_ATTEMPTS = 12;
// Blocked Expedia sessions either recover within a couple of minutes or never will. The
// attempt count alone is not a bound: 12 attempts of two 20s requests plus backoffs can
// outlast the run window, so warmup is also bounded by wall-clock time.
const WARMUP_DEADLINE_MS = 150_000;
const WARMUP_ROTATION_DEADLINE_MS = 60_000;
const WARMUP_REQUEST_TIMEOUT_MS = 20_000;

const PROPERTY_REVIEWS_QUERY = {
    operationName: 'PropertyReviewsQuery',
    hash: '848467087c9145a17430ecaf8bad4094af86c99d886c7bcb5704bcd6b649fe20',
};

const OVERLAY_REVIEWS_QUERY = {
    operationName: 'PWAReviewsSortingAndFiltersRevampQuery',
    hash: 'f1b86f42982d43da0e9d6ff1b6714657a4277c0810f14e230b2e038a4c944ba2',
};

const REVIEW_SORT_OPTIONS = {
    most_relevant: {
        title: 'Most relevant',
        expectedLabel: 'Most relevant',
        fallbackValue: 'NEWEST_TO_OLDEST_BY_LANGUAGE',
    },
    most_recent: {
        title: 'Most recent',
        expectedLabel: 'Most recent',
        fallbackValue: 'NEWEST_TO_OLDEST',
    },
    highest_rating: {
        title: 'Highest rating',
        expectedLabel: 'Highest guest rating',
        fallbackValue: 'HIGHEST_TO_LOWEST_RATED',
    },
    lowest_rating: {
        title: 'Lowest rating',
        expectedLabel: 'Lowest guest rating',
        fallbackValue: 'LOWEST_TO_HIGHEST_RATED',
    },
};

const LEGACY_REVIEW_SORT_VALUE = 'NEWEST_TO_OLDEST_BY_RELEVANCY';

const MONTH_INDEX = {
    jan: '01',
    feb: '02',
    mar: '03',
    apr: '04',
    may: '05',
    jun: '06',
    jul: '07',
    aug: '08',
    sep: '09',
    oct: '10',
    nov: '11',
    dec: '12',
};

const impitInstances = new Map();
let activeSessionState;
let currentDuaId;
let sharedProxyUrl;
let resolvedWarmupProfiles;

function isProxyEnabled(proxyInput) {
    return Boolean(
        proxyInput?.useApifyProxy
        || (Array.isArray(proxyInput?.proxyUrls) && proxyInput.proxyUrls.length),
    );
}

async function rotateExpediaSession(proxyConfiguration, reason) {
    currentDuaId = crypto.randomUUID();
    activeSessionState = undefined;
    // A CookieJar is stateful. Discard the impit clients as well as the logical
    // session so a rate-limited/challenge identity cannot leak into the retry.
    impitInstances.clear();
    sharedProxyUrl = proxyConfiguration
        ? await proxyConfiguration.newUrl(`expedia_${crypto.randomUUID().replace(/-/g, '')}`)
        : undefined;

    if (reason) {
        log.debug('Rotated Expedia request session after a recoverable failure', {
            reason,
            usingProxy: Boolean(sharedProxyUrl),
        });
    }
}

function getWarmupProfiles() {
    if (resolvedWarmupProfiles) return resolvedWarmupProfiles;

    const supported = [];
    for (const browser of WARMUP_PROFILE_CANDIDATES) {
        try {
            // Constructing the profile validates that the installed impit build
            // supports it. An unsupported value is skipped instead of crashing.
            const probe = new Impit({ browser });
            void probe;
            supported.push({ name: browser, browser });
        } catch (error) {
            log.debug('Skipping impit browser profile unsupported by the installed impit version', {
                browser,
                message: error.message,
            });
        }
    }

    resolvedWarmupProfiles = supported.length
        ? supported
        : [{ name: 'chrome', browser: 'chrome' }];
    return resolvedWarmupProfiles;
}

function getWarmupProfile(attempt = 1) {
    const profiles = getWarmupProfiles();
    return profiles[(Math.max(1, attempt) - 1) % profiles.length];
}

function getImpit(proxyUrl, browser = 'chrome') {
    const key = `${browser}:${proxyUrl || '__direct__'}`;
    if (impitInstances.has(key)) return impitInstances.get(key);
    const cookieJar = new CookieJar();
    const impit = new Impit({
        browser,
        ignoreTlsErrors: true,
        cookieJar,
        ...(proxyUrl && { proxyUrl }),
    });
    const state = { impit, cookieJar };
    impitInstances.set(key, state);
    return state;
}

async function makeImpitRequest({ url, method = 'GET', headers, body, proxyUrl, timeout = 60_000, browser = 'chrome' }) {
    const { impit, cookieJar } = getImpit(proxyUrl, browser);
    const init = {
        method,
        headers,
        signal: AbortSignal.timeout(timeout),
    };
    if (body !== undefined) init.body = body;
    let response;
    try {
        response = await impit.fetch(url, init);
    } catch (error) {
        if (/proxy rejected the connect tunnel|590/i.test(error.message || '')) {
            error.statusCode = 590;
        }
        if (isTransientTransportError(error)) {
            error.statusCode = 590;
            error.isTransientTransport = true;
        }
        throw error;
    }

    let bodyText;
    try {
        bodyText = await response.text();
    } catch (error) {
        // A reset or timeout while reading the body is transient. Never misreport it
        // as a permanent empty/non-JSON response that would be treated as final.
        if (isTransientTransportError(error)) {
            error.statusCode = 590;
            error.isTransientTransport = true;
        }
        throw error;
    }

    const cookieHeader = await cookieJar.getCookieString(response.url || url);
    return {
        statusCode: response.status,
        headers: response.headers,
        body: bodyText,
        cookieHeader,
    };
}

async function getRuntimeInput() {
    const schemaFallbacks = await loadInputSchemaFallbacks();
    const actorInput = (await Actor.getInput()) || {};
    if (Object.keys(actorInput).length) return { ...schemaFallbacks, ...actorInput };

    if (Object.keys(schemaFallbacks).length) {
        log.info('Using input_schema.json defaults because Actor input was empty.');
        return schemaFallbacks;
    }

    return {};
}

function extractSchemaFallbacks(schema) {
    const properties = schema?.properties;
    if (!properties || typeof properties !== 'object') return {};
    const fallbackInput = {};
    for (const [key, config] of Object.entries(properties)) {
        if (!config || typeof config !== 'object') continue;
        // Only genuine runtime defaults are applied. A UI prefill is an example and
        // must never be merged into a run or it can hijack the caller's search mode.
        if (Object.hasOwn(config, 'default')) fallbackInput[key] = config.default;
    }
    return fallbackInput;
}

async function loadInputSchemaFallbacks() {
    try {
        const raw = await readFile(new URL('../.actor/input_schema.json', import.meta.url), 'utf8');
        return extractSchemaFallbacks(JSON.parse(raw));
    } catch (error) {
        log.debug('input_schema.json fallback unavailable', { message: error.message });
        return {};
    }
}

function buildBootstrapHeaders({ referer } = {}) {
    const headers = {
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
        'client-info': 'domain-redirect:true',
        'sec-fetch-site': referer ? 'same-origin' : 'none',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-user': '?1',
        'sec-fetch-dest': 'document',
    };
    if (referer) headers.referer = referer;
    return headers;
}

function getCookieValue(cookieHeader, name) {
    const target = cleanText(name);
    if (!cookieHeader || !target) return undefined;
    const parts = String(cookieHeader).split(';').map((part) => part.trim()).filter(Boolean);
    for (const part of parts) {
        const eqIndex = part.indexOf('=');
        if (eqIndex === -1) continue;
        if (part.slice(0, eqIndex) === target) return part.slice(eqIndex + 1);
    }
    return undefined;
}

function getHeaderValue(headers, name) {
    if (!headers) return undefined;
    if (typeof headers.get === 'function') return cleanText(headers.get(name));
    return cleanText(headers[name] || headers[name.toLowerCase()]);
}

function normalizeReviewsPageId(value) {
    const pageId = cleanText(value);
    if (pageId && pageId !== 'wildcard-challenge-handler' && /^page\./.test(pageId)) return pageId;
    return REVIEWS_DETAIL_PAGE_ID_FALLBACK;
}

function buildClientInfo(appInfo) {
    const raw = cleanText(appInfo);
    if (!raw || /captcha|challenge/i.test(raw)) return REVIEWS_DETAIL_CLIENT_INFO_FALLBACK;
    const parts = raw.split(',').map((part) => cleanText(part)).filter(Boolean);
    if (parts.length >= 3) return parts.slice(0, 3).join(',');
    if (parts.length >= 2) return `${parts[0]},${parts[1]},us-east-1`;
    return REVIEWS_DETAIL_CLIENT_INFO_FALLBACK;
}

function buildGraphqlHeaders({ referer, duaid, clientInfo, pageId, cookieHeader }) {
    const headers = {
        accept: 'application/json, text/plain, */*',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        'client-info': clientInfo,
        'device-user-agent-id': duaid,
        'x-page-id': pageId,
        'x-enable-apq': 'true',
        'x-shopping-product-line': 'lodging',
        origin: 'https://www.expedia.com',
        referer,
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin',
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
    };
    return headers;
}

function getRetryAfterMs(headers) {
    const retryAfter = getHeaderValue(headers, 'retry-after');
    if (!retryAfter) return undefined;

    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(120_000, seconds * 1000);

    const retryAt = Date.parse(retryAfter);
    if (Number.isFinite(retryAt)) return Math.min(120_000, Math.max(0, retryAt - Date.now()));

    return undefined;
}

function compactObject(value) {
    if (Array.isArray(value)) {
        const cleaned = value
            .map((item) => compactObject(item))
            .filter((item) => item !== undefined);
        return cleaned.length ? cleaned : undefined;
    }

    if (value && typeof value === 'object') {
        const output = {};
        for (const [key, nested] of Object.entries(value)) {
            const cleaned = compactObject(nested);
            if (cleaned !== undefined) output[key] = cleaned;
        }
        return Object.keys(output).length ? output : undefined;
    }

    if (value === null || value === undefined) return undefined;
    if (typeof value === 'string' && value.trim() === '') return undefined;
    return value;
}

function cleanText(value) {
    if (value === null || value === undefined) return undefined;
    const text = String(value).replace(/\s+/g, ' ').trim();
    return text || undefined;
}

function toSentenceCase(value) {
    const cleaned = cleanText(value);
    if (!cleaned) return undefined;

    return cleaned.charAt(0).toUpperCase() + cleaned.slice(1).toLowerCase();
}

function uniqueValues(values) {
    return [...new Set(values.filter(Boolean))];
}

function ci(obj, key) {
    if (!obj || typeof obj !== 'object') return undefined;
    if (key in obj) return obj[key];
    const lower = key.toLowerCase();
    for (const k of Object.keys(obj)) {
        if (k.toLowerCase() === lower) return obj[k];
    }
    return undefined;
}

function ciDeepGet(obj, path) {
    if (!obj || typeof obj !== 'object') return undefined;
    const keys = path.split('.');
    let current = obj;
    for (const key of keys) {
        if (current == null || typeof current !== 'object') return undefined;
        const found = ci(current, key);
        if (found === undefined) return undefined;
        current = found;
    }
    return current;
}

function safeJsonParse(value) {
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return value; }
}

function isExpectedBlockingError(error) {
    return Boolean(error?.isExpectedBlocking);
}

function getFailureKind(error, statusCode = error?.statusCode || error?.response?.statusCode) {
    if (statusCode === 429) return 'rate_limit';
    if (statusCode === 403) return 'forbidden';
    if (statusCode === 590 || isTransientTransportError(error)) return 'transport';
    return 'unknown';
}

function isTransientTransportError(error) {
    const message = [
        error?.message,
        error?.cause?.message,
        error?.toString?.(),
    ].filter(Boolean).join(' ');

    return /tls handshake eof|unexpected eof|connection reset|connection closed|failed to connect|proxy rejected the connect tunnel|timed out|timeout|hyper_util::client::legacy::error/i.test(message);
}

function isBlockingStatus(statusCode) {
    return statusCode === 429 || statusCode === 403 || statusCode === 590;
}

function isRetryableStatus(statusCode) {
    if (!statusCode) return true;
    if (isBlockingStatus(statusCode)) return true;
    return statusCode >= 500 && statusCode < 600;
}

function isChallengeResponse(headers) {
    return getHeaderValue(headers, 'x-page-id') === 'wildcard-challenge-handler';
}

function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

function randomDelay(minMs, maxMs) {
    return minMs + Math.floor(Math.random() * Math.max(1, maxMs - minMs));
}

function normalizeReviewSortInput(value) {
    const normalized = cleanText(value)?.toLowerCase().replace(/[\s-]+/g, '_');
    return REVIEW_SORT_OPTIONS[normalized] ? normalized : undefined;
}

function extractSortByOptions(propertyData) {
    const sortAndFilter = ciDeepGet(propertyData, 'propertyInfo.reviewInfo.sortAndFilter.sortAndFilter');
    let blocks = sortAndFilter;
    if (!Array.isArray(blocks)) {
        blocks = ciDeepGet(propertyData, 'propertyinfo.reviewinfo.sortandfilter.sortandfilter');
    }
    if (!Array.isArray(blocks)) return [];

    const sortByBlock = blocks.find((entry) => cleanText(ci(entry, 'name'))?.toLowerCase() === 'sortby');
    const options = Array.isArray(sortByBlock?.options) ? sortByBlock.options : [];
    return options
        .map((entry) => ({
            label: cleanText(ci(entry, 'label')),
            optionValue: cleanText(ci(entry, 'optionValue') || ci(entry, 'value')),
            isSelected: Boolean(ci(entry, 'isSelected') || ci(entry, 'selected')),
        }))
        .filter((entry) => entry.optionValue);
}

function resolveSortValueFromOptions(requestedSortKey, options) {
    const requested = REVIEW_SORT_OPTIONS[requestedSortKey];
    if (!requested) return undefined;

    const expectedLabel = requested.expectedLabel.toLowerCase();
    const exactMatch = options.find((entry) => entry.label?.toLowerCase() === expectedLabel)?.optionValue;
    if (exactMatch) return exactMatch;

    return requested.fallbackValue || LEGACY_REVIEW_SORT_VALUE;
}

function extractPropertyReviews(propertyData) {
    const reviewInfo = propertyData?.propertyInfo?.reviewInfo
        || ciDeepGet(propertyData, 'propertyInfo.reviewInfo');
    if (!reviewInfo || typeof reviewInfo !== 'object') return [];

    const reviewsVal = ci(reviewInfo, 'reviews');
    const candidates = [
        reviewsVal,
        ciDeepGet(reviewsVal, 'content.reviews'),
        ci(reviewsVal, 'details'),
        ci(reviewInfo, 'details'),
    ];

    for (const candidate of candidates) {
        if (Array.isArray(candidate)) return candidate;
    }

    return [];
}

function extractOverlayReviews(overlayData) {
    const reviewDetails = ciDeepGet(overlayData, 'productReviewDetails.reviews.details');
    if (Array.isArray(reviewDetails)) return reviewDetails;

    const reviewsContent = ciDeepGet(overlayData, 'productReviewDetails.reviews.content.reviews');
    if (Array.isArray(reviewsContent)) return reviewsContent;

    const directDetails = ciDeepGet(overlayData, 'productReviewDetails.details');
    if (Array.isArray(directDetails)) return directDetails;

    return [];
}

function normalizeSentimentLabel(value) {
    const cleaned = cleanText(value);
    if (!cleaned) return undefined;

    const lowerCased = cleaned.toLowerCase();
    return lowerCased.charAt(0).toUpperCase() + lowerCased.slice(1);
}

function normalizeUrlInput(input) {
    const normalizeString = (value) => {
        const cleaned = cleanText(value);
        if (!cleaned) return undefined;

        const extracted = cleaned.match(/https?:\/\/[^\s<>"']+/i)?.[0] || cleaned;
        const trimmed = extracted
            .replace(/^[\s"'`<[({]+/, '')
            .replace(/[\s"'`>\])}.,;!?]+$/, '');

        // Strip query params from hotel page URLs to avoid tracking/fingerprinting
        if (/\.Hotel-Information/i.test(trimmed)) {
            const qIndex = trimmed.indexOf('?');
            if (qIndex !== -1) return trimmed.slice(0, qIndex);
        }

        return trimmed;
    };

    if (typeof input === 'string') return normalizeString(input);
    if (Array.isArray(input)) {
        for (const value of input) {
            const normalized = normalizeUrlInput(value);
            if (normalized) return normalized;
        }
        return undefined;
    }

    if (input && typeof input === 'object') {
        const candidate = normalizeUrlInput(input.url)
            || normalizeUrlInput(input.href)
            || normalizeUrlInput(input.startUrl)
            || normalizeUrlInput(input.requests?.[0]?.url);
        if (candidate) return candidate;
    }

    return undefined;
}

function getUrlCandidates(url) {
    const normalized = normalizeUrlInput(url);
    if (!normalized) return [];

    const candidates = [normalized];
    let current = normalized;
    for (let index = 0; index < 2; index++) {
        try {
            const decoded = decodeURIComponent(current);
            if (!decoded || decoded === current) break;
            candidates.push(decoded);
            current = decoded;
        } catch {
            break;
        }
    }

    return uniqueValues(candidates);
}

function extractHotelIdFromUrl(url) {
    const candidates = getUrlCandidates(url);
    if (!candidates.length) return undefined;

    for (const candidate of candidates) {
        const pathMatch = candidate.match(/\.h(\d+)(?:\.|$|\?|#|\/)/i);
        if (pathMatch) return pathMatch[1];
    }

    const parameterNames = ['hotelId', 'hotelid', 'propertyId', 'propertyid', 'selectedHotelId', 'hotel-id', 'selected'];

    for (const candidate of candidates) {
        let parsedUrl;
        try {
            parsedUrl = new URL(candidate);
        } catch {
            continue;
        }

        for (const parameterName of parameterNames) {
            const value = cleanText(parsedUrl.searchParams.get(parameterName));
            const digits = value?.match(/^\d+$/)?.[0] || value?.match(/(\d{4,})/)?.[1];
            if (digits) return digits;
        }
    }

    for (const candidate of candidates) {
        const paramMatch = candidate.match(/[?&](?:hotelId|hotelid|propertyId|propertyid|selectedHotelId|hotel-id|selected)=([^&#]+)/i);
        const digits = paramMatch?.[1]?.match(/(\d{4,})/)?.[1];
        if (digits) return digits;
    }

    return undefined;
}

function normalizeHotelIdInput(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
        const normalizedNumber = Math.trunc(value);
        return normalizedNumber > 0 ? String(normalizedNumber) : undefined;
    }

    const cleaned = cleanText(value);
    if (!cleaned) return undefined;

    const direct = cleaned.match(/^\d+$/)?.[0];
    if (direct) return direct;

    const extracted = cleaned.match(/(?:^|[^\d])(\d{3,})(?:[^\d]|$)/)?.[1];
    return extracted || undefined;
}

function extractHotelNameFromUrl(url) {
    const candidates = getUrlCandidates(url);
    if (!candidates.length) return undefined;

    const extractFromCandidate = (candidate) => {
        const match = candidate.match(/\/([^/]+)\.h\d+(?:\.|$|\?|#|\/)/i);
        if (!match) return undefined;
        const slug = match[1];
        return cleanText(slug.replace(/^[^-]+-Hotels-/i, '').replace(/-/g, ' '));
    };

    for (const candidate of candidates) {
        const name = extractFromCandidate(candidate);
        if (name) return name;
    }

    return undefined;
}

function isPlaceholderHotelName(value) {
    const normalized = cleanText(value)?.toLowerCase().replace(/[\s-]+/g, ' ');
    return normalized === 'hotel information';
}

function decodeHtmlEntities(value) {
    const cleaned = cleanText(value);
    if (!cleaned) return undefined;

    return cleaned
        .replace(/&amp;/gi, '&')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/&apos;/gi, "'")
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>');
}

function normalizeHotelName(value) {
    let cleaned = decodeHtmlEntities(value);
    if (!cleaned) return undefined;

    cleaned = cleaned
        .replace(/\s+Reviews,\s*Deals.*$/i, '')
        .replace(/\s+Reviews?\s+and\s+Deals.*$/i, '')
        .replace(/\s+Deals,\s*Photos.*$/i, '')
        .replace(/\s*\|\s*Expedia.*$/i, '')
        .trim();

    return cleaned || undefined;
}

function buildCanonicalPropertyUrl(url, hotelId) {
    const rawUrl = normalizeUrlInput(url);
    if (!rawUrl) return undefined;
    if (!hotelId) return rawUrl;

    try {
        const parsedUrl = new URL(rawUrl);
        const normalizedPath = parsedUrl.pathname.match(new RegExp(`^(.*?\\.h${hotelId})(?:\\.|$|/)`, 'i'));

        if (normalizedPath) {
            return `${parsedUrl.origin}${normalizedPath[1]}.Hotel-Information`;
        }

        const pathSegments = parsedUrl.pathname.split('/').filter(Boolean);
        const lastSegment = pathSegments[pathSegments.length - 1] || '';
        if (lastSegment) {
            const slugWithoutQuery = lastSegment.replace(/[?#].*$/, '');
            const baseSlug = slugWithoutQuery.split('.h')[0];
            if (baseSlug) {
                const parentPath = pathSegments.slice(0, -1).join('/');
                const normalizedBase = baseSlug.toLowerCase() === 'hotel-information' ? 'Hotel-Information' : baseSlug;
                const prefix = parentPath ? `/${parentPath}` : '';
                return `${parsedUrl.origin}${prefix}/${normalizedBase}.h${hotelId}.Hotel-Information`;
            }
        }

        return `${parsedUrl.origin}/Hotel-Information.h${hotelId}.Hotel-Information`;
    } catch {
        return rawUrl;
    }
}

function buildFallbackPropertyUrl(hotelId) {
    return `https://www.expedia.com/Hotel-Information.h${hotelId}.Hotel-Information`;
}

function buildReviewDialogUrl(propertyUrl) {
    const normalized = normalizeUrlInput(propertyUrl);
    if (!normalized) return undefined;
    try {
        const url = new URL(normalized);
        url.searchParams.set('pwaDialog', 'product-reviews');
        return url.toString();
    } catch {
        return `${normalized}${normalized.includes('?') ? '&' : '?'}pwaDialog=product-reviews`;
    }
}

function buildWarmupPropertyUrl(url) {
    const normalized = normalizeUrlInput(url);
    if (!normalized) return undefined;
    try {
        const parsed = new URL(normalized);
        parsed.searchParams.delete('pwaDialog');
        return parsed.toString();
    } catch {
        return normalized.replace(/([?&])pwaDialog=product-reviews(&?)/i, (match, prefix, suffix) => {
            if (prefix === '?' && suffix) return '?';
            return '';
        }).replace(/[?&]$/, '');
    }
}

function formatDateIso(date) {
    const year = date.getUTCFullYear();
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    const day = String(date.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function normalizePublishedDate(text) {
    if (typeof text === 'number' && Number.isFinite(text)) {
        const asMillis = text > 10_000_000_000 ? text : text * 1000;
        const parsedNumeric = new Date(asMillis);
        if (!Number.isNaN(parsedNumeric.getTime())) return formatDateIso(parsedNumeric);
    }

    const cleaned = cleanText(text);
    if (!cleaned) return undefined;

    const parsed = new Date(`${cleaned} UTC`);
    if (!Number.isNaN(parsed.getTime())) {
        return formatDateIso(parsed);
    }

    return cleaned;
}

function normalizeStayDate(text) {
    const cleaned = cleanText(text);
    if (!cleaned) return undefined;

    const match = cleaned.match(/\bin\s+([A-Za-z]+)\s+(\d{4})$/i);
    if (!match) return cleaned;

    const month = MONTH_INDEX[match[1].slice(0, 3).toLowerCase()];
    if (!month) return cleaned;

    return `${match[2]}-${month}`;
}

function parseRating(value) {
    const cleaned = cleanText(value);
    if (!cleaned) return undefined;

    const match = cleaned.match(/(\d+(?:\.\d+)?)\s*\/\s*10|(\d+(?:\.\d+)?)\s*out of\s*10/i);
    if (!match) return undefined;

    const rating = Number(match[1] || match[2]);
    return Number.isFinite(rating) ? rating : undefined;
}

function extractTravelerIdentity(value) {
    const cleaned = cleanText(value);
    if (!cleaned) return {};

    const parts = cleaned.split(',').map((part) => cleanText(part)).filter(Boolean);
    if (parts.length >= 2) {
        return {
            traveler_name: parts[0],
            traveler_location: parts.slice(1).join(', '),
        };
    }

    return { traveler_name: cleaned };
}

function buildContext(duaid, deviceType = 'DESKTOP') {
    return {
        siteId: 1,
        locale: 'en_US',
        eapid: 0,
        tpid: 1,
        currency: 'USD',
        device: { type: deviceType },
        identity: {
            duaid,
            authState: 'ANONYMOUS',
        },
        privacyTrackingState: 'CAN_TRACK',
    };
}

function buildEgPlatformUrl(propertyId) {
    return `eg:///product_details?productId=${propertyId}&productLine=PRODUCT_LINE_LODGING`;
}

function buildPropertyReviewsPayload(propertyId, context, startIndex, size, sortBy) {
    const selections = [
        { id: 'popularMention', value: '' },
        { id: 'egPlatformUrl', value: buildEgPlatformUrl(propertyId) },
    ];
    if (sortBy) {
        selections.unshift({ id: 'sortBy', value: sortBy });
    }

    return {
        operationName: PROPERTY_REVIEWS_QUERY.operationName,
        variables: {
            context,
            propertyId,
            searchCriteria: {
                primary: {
                    dateRange: null,
                    rooms: [{ adults: 2 }],
                    destination: { regionId: '' },
                },
                secondary: {
                    booleans: [
                        { id: 'includeRecentReviews', value: false },
                        { id: 'includeRatingsOnlyReviews', value: true },
                        { id: 'overrideEmbargoForIndividualReviews', value: false },
                        { id: 'isReviewsSummary', value: true },
                        { id: 'isFilteredSummary', value: false },
                        { id: 'isDatelessPropertyReview', value: true },
                    ],
                    counts: [
                        { id: 'startIndex', value: startIndex },
                        { id: 'size', value: size },
                    ],
                    selections,
                },
            },
        },
        extensions: {
            persistedQuery: {
                version: 1,
                sha256Hash: PROPERTY_REVIEWS_QUERY.hash,
            },
        },
    };
}

function buildOverlayReviewsPayload(propertyId, context, pageIndex, size, sortBy) {
    const selections = [
        { id: 'egPlatformUrl', value: buildEgPlatformUrl(propertyId) },
        { id: 'searchTerm', value: '' },
        { id: 'travelerType', value: '' },
    ];
    if (sortBy) {
        selections.splice(1, 0, { id: 'sortBy', value: sortBy });
    }

    return {
        operationName: OVERLAY_REVIEWS_QUERY.operationName,
        variables: {
            productIdentifier: {
                id: propertyId,
                type: 'PROPERTY_ID',
                travelSearchCriteria: {
                    property: {
                        primary: {
                            dateRange: null,
                            rooms: [{ adults: 2 }],
                            destination: { regionId: '' },
                        },
                        secondary: {
                            counts: [
                                { id: 'pageIndex', value: pageIndex },
                                { id: 'size', value: size },
                            ],
                            selections,
                        },
                    },
                },
            },
            context,
        },
        extensions: {
            persistedQuery: {
                version: 1,
                sha256Hash: OVERLAY_REVIEWS_QUERY.hash,
            },
        },
    };
}

async function callGraphQLWithSizeFallback({
    referer,
    payloadBuilder,
    proxyConfiguration,
    requestedSize,
    minimumSize,
    operationLabel,
}) {
    const sizeSequence = uniqueValues([
        Math.max(minimumSize, requestedSize),
        Math.max(minimumSize, Math.ceil(requestedSize / 2)),
        minimumSize,
    ]);

    let lastError;
    for (let sessionAttempt = 1; sessionAttempt <= MAX_REVIEW_SESSION_ATTEMPTS; sessionAttempt++) {
        for (const size of sizeSequence) {
            try {
                const data = await callGraphQL({
                    referer,
                    buildPayload: () => payloadBuilder(size),
                    proxyConfiguration,
                });

                return { data, usedSize: size };
            } catch (error) {
                lastError = error;
                const statusCode = error.response?.statusCode || error.statusCode;
                if (!isRetryableStatus(statusCode) && !isTransientTransportError(error)) throw error;

                // A block or transport failure is an identity/IP problem, not a payload-size
                // problem. Do not burn through smaller pages on the same blocked identity.
                if (isBlockingStatus(statusCode) || isTransientTransportError(lastError)) break;

                if (size !== minimumSize) {
                    await sleep(randomDelay(3000, 7000));
                }
            }
        }

        const statusCode = lastError?.response?.statusCode || lastError?.statusCode;
        const shouldRotateSession = !lastError?.isGraphqlError
            && (isRetryableStatus(statusCode) || isTransientTransportError(lastError));
        if (sessionAttempt < MAX_REVIEW_SESSION_ATTEMPTS && shouldRotateSession) {
            if (lastError.retryAfterMs) {
                log.warning('Expedia asked for a request backoff before session rotation', {
                    operationLabel,
                    retryAfterMs: lastError.retryAfterMs,
                });
                await sleep(lastError.retryAfterMs);
            }
            // Throws an expected-blocking error when the warmup budget is exhausted, so a
            // blocked run fails instead of reporting success with an empty dataset.
            await ensureWarmExpediaSession({
                referer,
                proxyConfiguration,
                reason: `${operationLabel} returned ${statusCode || 'a transport error'}`,
                deadlineMs: WARMUP_ROTATION_DEADLINE_MS,
            });
            continue;
        }
        break;
    }

    throw lastError;
}

async function callGraphQL({ referer, payload, buildPayload, proxyConfiguration } = {}) {
    let lastError;

    for (let attempt = 1; attempt <= MAX_GRAPHQL_ATTEMPTS_PER_SESSION; attempt++) {
        const currentPayload = typeof buildPayload === 'function' ? buildPayload() : payload;
        if (!currentPayload) throw new Error('Failed to build Expedia data request payload');
        const opName = currentPayload.operationName;
        try {
            if (!activeSessionState) {
                activeSessionState = await ensureWarmExpediaSession({
                    referer,
                    proxyConfiguration,
                    reason: 'Data request needed a fresh Expedia session',
                });
            }

            const requestPayload = structuredClone(currentPayload);
            if (requestPayload?.variables?.context?.identity) {
                requestPayload.variables.context.identity.duaid = activeSessionState.duaid;
            }

            await sleep(randomDelay(GRAPHQL_MIN_DELAY_MS, GRAPHQL_MAX_DELAY_MS));
            const response = await makeImpitRequest({
                url: GRAPHQL_URL,
                method: 'POST',
                headers: buildGraphqlHeaders({
                    referer,
                    duaid: activeSessionState.duaid,
                    clientInfo: activeSessionState.clientInfo,
                    pageId: activeSessionState.pageId,
                    cookieHeader: activeSessionState.cookieHeader,
                }),
                body: JSON.stringify([requestPayload]),
                proxyUrl: activeSessionState.proxyUrl,
                timeout: 60_000,
                browser: activeSessionState.browser,
            });

            activeSessionState.cookieHeader = response.cookieHeader || activeSessionState.cookieHeader;

            // A challenge can arrive with a 200 status too, so detect it from the
            // session marker header before trusting the status code.
            if (isChallengeResponse(response.headers)) {
                const error = new Error('Expedia data request was served a wildcard challenge session');
                error.statusCode = response.statusCode >= 400 ? response.statusCode : 429;
                error.isChallenge = true;
                error.retryAfterMs = getRetryAfterMs(response.headers);
                throw error;
            }

            if (response.statusCode === 429) {
                const error = new Error('Expedia data request returned 429');
                error.statusCode = 429;
                error.retryAfterMs = getRetryAfterMs(response.headers);
                throw error;
            }

            if (response.statusCode < 200 || response.statusCode >= 300) {
                const responseHint = cleanText(response.body)?.slice(0, 180);
                const error = new Error(
                    `Expedia data request returned HTTP ${response.statusCode}${responseHint ? `: ${responseHint}` : ''}`,
                );
                error.statusCode = response.statusCode;
                throw error;
            }

            const body = safeJsonParse(response.body);
            if (typeof body === 'string') {
                const isHtml = body.trim().startsWith('<');
                const errorMsg = isHtml ? 'Expedia returned HTML instead of JSON (blocked/tracking)' : 'Expedia returned non-JSON response';
                const statusCode = response.statusCode || 403;
                const parseError = new Error(`${errorMsg} (status ${statusCode})`);
                parseError.statusCode = statusCode;
                throw parseError;
            }

            let result;
            if (Array.isArray(body)) {
                result = body[0];
            } else if (Array.isArray(body?.responses)) {
                result = body.responses[0];
            } else {
                result = body;
            }

            if (!result || typeof result !== 'object') {
                throw new Error('Unexpected Expedia data response shape');
            }

            const apiCode = Number(result.code);
            if (Number.isFinite(apiCode) && apiCode >= 400) {
                const reason = cleanText(result.message || result.error) || 'Expedia data request rejected';
                const apiError = new Error(`${reason} (code ${apiCode})`);
                apiError.statusCode = apiCode;
                throw apiError;
            }

            const gqlErrors = ci(result, 'errors');
            if (Array.isArray(gqlErrors) && gqlErrors.length) {
                const error = new Error(gqlErrors.map((entry) => entry.message).filter(Boolean).join('; '));
                error.isGraphqlError = true;
                throw error;
            }

            const data = ci(result, 'data');
            if (!data || typeof data !== 'object') {
                throw new Error('Unexpected Expedia data response shape');
            }

            await sleep(randomDelay(150, 350));
            return data;
        } catch (error) {
            lastError = error;
            const statusCode = error.response?.statusCode || error.statusCode;
            const isHtmlBlock = /HTML|blocked/i.test(error.message);
            const details = {
                operationName: opName,
                attempt,
                statusCode,
                message: error.message,
            };

            if (!error.isGraphqlError && (isRetryableStatus(statusCode) || isTransientTransportError(error))) {
                activeSessionState = undefined;
            }

            if (attempt < MAX_GRAPHQL_ATTEMPTS_PER_SESSION && !isHtmlBlock) {
                log.warning('Expedia data request failed; retrying with the same session', details);
                let baseDelayMs = 1000;
                if (statusCode === 429) {
                    baseDelayMs = error.retryAfterMs || 15000;
                }
                else if (statusCode >= 500) baseDelayMs = 2000;
                const jitterMs = randomDelay(2000, 7000);
                const delayMs = Math.min(45000, baseDelayMs * 2 ** (attempt - 1) + jitterMs);
                await sleep(delayMs);
            }
        }
    }

    throw lastError;
}

function collectPhotoUrls(...sources) {
    const urls = [];

    for (const source of sources) {
        if (!source) continue;

        const directPhotos = Array.isArray(source.photos) ? source.photos : [];
        for (const photo of directPhotos) {
            const url = cleanText(photo?.url || photo?.media?.url);
            if (url) urls.push(url);
        }

        const mediaItems = Array.isArray(source.photoSection?.media) ? source.photoSection.media : [];
        for (const item of mediaItems) {
            const url = cleanText(item?.media?.url);
            if (url) urls.push(url);
        }

        const carouselItems = Array.isArray(source.photoSection?.carousel?.items) ? source.photoSection.carousel.items : [];
        for (const item of carouselItems) {
            const url = cleanText(item?.image?.url || item?.media?.url);
            if (url) urls.push(url);
        }
    }

    return uniqueValues(urls);
}

function extractManagementResponse(...sources) {
    for (const source of sources) {
        const first = Array.isArray(source?.managementResponses) ? source.managementResponses[0] : undefined;
        if (!first) continue;

        const title = cleanText(first.title || first.header?.text);
        const text = cleanText(first.text || first.response);
        return { title, text };
    }

    return {};
}

function extractSentiments(...sources) {
    const labels = [];

    for (const source of sources) {
        for (const item of source?.sentiments || []) {
            const label = normalizeSentimentLabel(item?.label);
            if (label) labels.push(label);
        }

        for (const item of source?.themes || []) {
            const label = normalizeSentimentLabel(item?.label);
            if (label) labels.push(label);
        }
    }

    return uniqueValues(labels);
}

function extractTravelerType(messages = []) {
    const values = [];

    for (const entry of messages) {
        const text = cleanText(entry?.text);
        if (!text) continue;

        for (const chunk of text.split(',')) {
            const cleaned = cleanText(chunk);
            if (!cleaned) continue;

            if (/^Traveled with /i.test(cleaned)) {
                const stripped = cleaned.replace(/^Traveled with /i, '');
                const formatted = toSentenceCase(stripped);
                if (formatted) values.push(formatted);
                continue;
            }

            if (/(traveler|traveller|couple|family|group|friends|children|kids|pet|pets|solo)/i.test(cleaned)) {
                const formatted = toSentenceCase(cleaned);
                if (formatted) values.push(formatted);
            }
        }
    }

    return uniqueValues(values).join(', ') || undefined;
}

function extractPublishedDate(messages, fallback) {
    for (const entry of messages || []) {
        const text = cleanText(entry?.text);
        if (!text) continue;
        const normalized = normalizePublishedDate(text);
        if (normalized && normalized !== text) return normalized;
    }

    return normalizePublishedDate(fallback);
}

function extractLanguage(overlayReview, enrichment) {
    const tInfo = ci(overlayReview, 'translationInfo') || overlayReview?.translationInfo;
    const review = ci(overlayReview, 'review') || overlayReview?.review;
    return cleanText(
        ci(tInfo, 'sourceLocale')
        || ci(tInfo, 'originalLocale')
        || ci(tInfo, 'locale')
        || ci(review, 'locale')
        || ci(ci(review, 'translationInfo'), 'sourceLocale')
        || enrichment?.language,
    );
}

function extractHelpfulVotes(propertyReview) {
    const sections = ci(propertyReview, 'reviewInteractionSections') || propertyReview?.reviewInteractionSections || [];
    const helpful = (Array.isArray(sections) ? sections : []).find(
        (entry) => ci(entry, 'reviewInteractionType') === 'HELPFUL_REVIEW' || entry?.reviewInteractionType === 'HELPFUL_REVIEW',
    );
    if (!helpful) return undefined;

    const display = ci(helpful, 'primaryDisplayString') || helpful?.primaryDisplayString;
    const votes = Number(display);
    return Number.isFinite(votes) && votes > 0 ? votes : undefined;
}

function buildPropertyEnrichment(propertyReview) {
    if (!propertyReview || typeof propertyReview !== 'object') return {};

    const reviewFooter = ci(propertyReview, 'reviewFooter') || propertyReview?.reviewFooter;
    const footerMessages = Array.isArray(reviewFooter?.messages)
        ? reviewFooter.messages
        : [];

    const stayText = cleanText(footerMessages[0]?.text?.text);
    const managementResponse = extractManagementResponse(propertyReview);

    const authorAttr = ci(propertyReview, 'reviewAuthorAttribution') || propertyReview?.reviewAuthorAttribution;
    const reviewer = ci(propertyReview, 'reviewer') || propertyReview?.reviewer;
    const author = ci(propertyReview, 'author') || propertyReview?.author;
    const travelerIdentity = extractTravelerIdentity(
        ci(authorAttr, 'text')
        || ci(reviewer, 'name')
        || ci(author, 'name'),
    );

    const submissionTime = ci(propertyReview, 'submissionTime') || propertyReview?.submissionTime;
    const tInfo = ci(propertyReview, 'translationInfo') || propertyReview?.translationInfo;

    return compactObject({
        review_id: cleanText(ci(propertyReview, 'id') || propertyReview?.id),
        rating: parseRating(ciDeepGet(propertyReview, 'reviewScoreWithDescription.value')),
        title: cleanText(ci(propertyReview, 'title')),
        review_text: cleanText(ci(propertyReview, 'text')),
        published_date: normalizePublishedDate(
            ci(propertyReview, 'submissionTimeLocalized')
            || ci(submissionTime, 'localizedDate')
            || ci(submissionTime, 'formattedDate')
            || ci(submissionTime, 'longDateFormat')
            || ci(submissionTime, 'raw'),
        ),
        stay_date: normalizeStayDate(stayText || ci(propertyReview, 'stayDuration')),
        traveler_name: travelerIdentity.traveler_name,
        traveler_location: travelerIdentity.traveler_location,
        language: cleanText(
            ci(propertyReview, 'locale')
            || ci(propertyReview, 'language')
            || ci(tInfo, 'sourceLocale'),
        ),
        helpful_votes: extractHelpfulVotes(propertyReview),
        review_sentiments: extractSentiments(propertyReview),
        guest_photos: collectPhotoUrls(propertyReview),
        management_response_title: managementResponse.title,
        response_text: managementResponse.text,
    });
}

function mergeArrayValues(existingValue, incomingValue) {
    return uniqueValues([
        ...(Array.isArray(existingValue) ? existingValue : []),
        ...(Array.isArray(incomingValue) ? incomingValue : []),
    ]);
}

function chooseScalarValue(key, existingValue, incomingValue) {
    if (incomingValue === undefined) return existingValue;
    if (existingValue === undefined) return incomingValue;

    if (key === 'hotel_name') {
        if (isPlaceholderHotelName(existingValue) && !isPlaceholderHotelName(incomingValue)) return incomingValue;
        return existingValue;
    }

    if (typeof existingValue === 'string' && typeof incomingValue === 'string') {
        if (incomingValue.length > existingValue.length && !isPlaceholderHotelName(incomingValue)) return incomingValue;
    }

    return existingValue;
}

function mergeReviewRecords(existingRecord, incomingRecord) {
    if (!existingRecord) return incomingRecord;
    if (!incomingRecord) return existingRecord;

    const merged = {};
    const keys = uniqueValues([
        ...Object.keys(existingRecord),
        ...Object.keys(incomingRecord),
    ]);

    for (const key of keys) {
        const existingValue = existingRecord[key];
        const incomingValue = incomingRecord[key];

        if (Array.isArray(existingValue) || Array.isArray(incomingValue)) {
            const mergedArray = mergeArrayValues(existingValue, incomingValue);
            if (mergedArray.length) merged[key] = mergedArray;
            continue;
        }

        const selectedValue = chooseScalarValue(key, existingValue, incomingValue);
        if (selectedValue !== undefined) merged[key] = selectedValue;
    }

    return compactObject(merged);
}

function extractHotelNameFromHtml(html) {
    const metaTitleMatch = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
        || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
    const metaTitle = normalizeHotelName(metaTitleMatch?.[1]);
    if (metaTitle) return metaTitle;

    const jsonLdNameMatch = html.match(/"name":"([^"]+)"/i);
    const jsonLdName = normalizeHotelName(jsonLdNameMatch?.[1]);
    if (jsonLdName && !isPlaceholderHotelName(jsonLdName)) return jsonLdName;

    const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    const pageTitle = normalizeHotelName(titleMatch?.[1]);
    if (pageTitle) return pageTitle;

    return undefined;
}

function extractCanonicalUrl(html) {
    if (!html) return undefined;
    const match = html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)/i)
        || html.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i);
    return cleanText(match?.[1]);
}

// Expedia answers a hotel URL that does not exist with HTTP 200 and its generic hotel
// listing page, while the review API still returns data for the requested ID. The page
// canonical is the only reliable signal that the served page is that property.
function detailPageServesHotel({ canonical, hotelId }) {
    if (!hotelId || !canonical) return true;
    return extractHotelIdFromUrl(canonical) === hotelId;
}

async function resolveHotelName({ propertyUrl }) {
    const urlName = extractHotelNameFromUrl(propertyUrl);
    if (urlName && !isPlaceholderHotelName(urlName)) return urlName;

    try {
        const session = activeSessionState || await warmUpExpediaSession({ referer: propertyUrl });
        if (session.hotelName && !isPlaceholderHotelName(session.hotelName)) return session.hotelName;

        const headers = buildBootstrapHeaders({ referer: HOME_URL });
        if (session.cookieHeader) headers.cookie = session.cookieHeader;
        const response = await makeImpitRequest({
            url: propertyUrl,
            method: 'GET',
            headers,
            proxyUrl: session.proxyUrl,
            timeout: WARMUP_REQUEST_TIMEOUT_MS,
            browser: session.browser,
        });

        const resolvedName = extractHotelNameFromHtml(response.body);
        if (resolvedName) return resolvedName;
    } catch (error) {
        log.warning('Hotel name resolution from property page failed', {
            propertyUrl,
            message: error.message,
        });
    }

    return urlName;
}

async function warmUpExpediaSession({ referer, propertyUrl, profile = getWarmupProfiles()[0] } = {}) {
    const targetUrls = uniqueValues([
        buildWarmupPropertyUrl(propertyUrl || referer),
        normalizeUrlInput(referer),
    ]).filter(Boolean);
    if (!targetUrls.length) targetUrls.push(HOME_URL);
    const proxyUrl = sharedProxyUrl;
    log.debug('Expedia warmup homepage request starting');

    const homeResponse = await makeImpitRequest({
        url: HOME_URL,
        method: 'GET',
        headers: buildBootstrapHeaders(),
        proxyUrl,
        timeout: WARMUP_REQUEST_TIMEOUT_MS,
        browser: profile.browser,
    });
    const homePageId = getHeaderValue(homeResponse.headers, 'x-page-id');
    const homeIsChallenge = homeResponse.statusCode === 429 && homePageId === 'wildcard-challenge-handler';
    if (homeIsChallenge) {
        const error = new Error('Expedia homepage warmup returned a wildcard challenge session.');
        error.statusCode = 429;
        error.retryAfterMs = getRetryAfterMs(homeResponse.headers);
        throw error;
    }
    if (homeResponse.statusCode < 200 || homeResponse.statusCode >= 400) {
        const error = new Error(`Expedia homepage warmup returned HTTP ${homeResponse.statusCode}.`);
        error.statusCode = homeResponse.statusCode;
        error.retryAfterMs = getRetryAfterMs(homeResponse.headers);
        throw error;
    }
    const { cookieHeader: homeCookieHeader } = homeResponse;
    let cookieHeader = homeCookieHeader;
    let appInfo = homeIsChallenge ? '' : (getHeaderValue(homeResponse.headers, 'x-app-info') || '');
    let pageId = homeIsChallenge ? undefined : homePageId;
    let detailStatusCode;
    let detailPageId;
    let detailAppInfo;
    let detailBody;
    let hasValidDetailWarmup = false;

    for (const targetUrl of targetUrls) {
        log.debug('Expedia warmup property/reviews request starting');
        try {
            const detailHeaders = buildBootstrapHeaders({ referer: HOME_URL });
            if (cookieHeader) detailHeaders.cookie = cookieHeader;
            const detailResponse = await makeImpitRequest({
                url: targetUrl,
                method: 'GET',
                headers: detailHeaders,
                proxyUrl,
                timeout: WARMUP_REQUEST_TIMEOUT_MS,
                browser: profile.browser,
            });
            detailStatusCode = detailResponse.statusCode;
            detailPageId = getHeaderValue(detailResponse.headers, 'x-page-id');
            detailAppInfo = getHeaderValue(detailResponse.headers, 'x-app-info');

            if (detailResponse.statusCode === 429) {
                const error = new Error('Expedia warmup returned a 429 response.');
                error.statusCode = 429;
                error.retryAfterMs = getRetryAfterMs(detailResponse.headers);
                throw error;
            }

            if (detailResponse.statusCode >= 200 && detailResponse.statusCode < 400 && detailPageId !== 'wildcard-challenge-handler') {
                const expectedHotelId = extractHotelIdFromUrl(targetUrl);
                if (!detailPageServesHotel({ canonical: extractCanonicalUrl(detailResponse.body), hotelId: expectedHotelId })) {
                    const error = new Error(
                        `Expedia did not serve the requested hotel page for ${targetUrl}. Check that the hotel URL or hotel ID exists.`,
                    );
                    error.statusCode = 404;
                    error.isInputError = true;
                    throw error;
                }
                cookieHeader = detailResponse.cookieHeader || cookieHeader;
                pageId = detailPageId || pageId;
                appInfo = detailAppInfo || appInfo;
                detailBody = detailResponse.body;
                hasValidDetailWarmup = true;
                break;
            }
        } catch (error) {
            if (error.statusCode === 429 || error.isInputError) throw error;
            log.debug('Expedia warmup target failed after homepage session', {
                statusCode: error.statusCode,
                message: error.message,
            });
        }
    }

    const duaid = getCookieValue(cookieHeader, 'DUAID')
        || getCookieValue(cookieHeader, 'hav')
        || crypto.randomUUID();

    const isChallengeSession = homeIsChallenge
        || (detailStatusCode === 429 && detailPageId === 'wildcard-challenge-handler');

    if (!hasValidDetailWarmup && isChallengeSession) {
        const error = new Error(`Expedia warmup did not produce a valid property/reviews session (status ${detailStatusCode || homeResponse.statusCode}, x-page-id ${detailPageId || pageId || 'missing'}).`);
        error.statusCode = isChallengeSession ? 429 : (detailStatusCode || homeResponse.statusCode || 403);
        error.retryAfterMs = getRetryAfterMs(homeResponse.headers);
        throw error;
    }

    if (!hasValidDetailWarmup) {
        const error = new Error(`Expedia warmup did not produce a usable property/reviews session (status ${detailStatusCode || homeResponse.statusCode || 'unknown'}).`);
        error.statusCode = detailStatusCode || homeResponse.statusCode || 403;
        throw error;
    }

    log.info('Expedia warmup completed', {
        homeStatusCode: homeResponse.statusCode,
        detailStatusCode,
        hasCookies: Boolean(cookieHeader),
    });

    const sessionState = {
        cookieHeader,
        duaid,
        clientInfo: buildClientInfo(appInfo),
        pageId: normalizeReviewsPageId(pageId),
        proxyUrl,
        browser: profile.browser,
        statusCode: detailStatusCode,
        hotelName: extractHotelNameFromHtml(detailBody),
    };
    currentDuaId = duaid;
    activeSessionState = sessionState;
    await sleep(randomDelay(250, 500));
    return sessionState;
}

async function warmUpDirectFallback({ referer, propertyUrl } = {}) {
    let lastError;

    for (let attempt = 1; attempt <= DIRECT_WARMUP_ATTEMPTS; attempt++) {
        const profile = getWarmupProfile(attempt);
        await rotateExpediaSession(undefined, `Direct warmup fallback attempt ${attempt}`);

        try {
            return await warmUpExpediaSession({ referer, propertyUrl, profile });
        } catch (error) {
            lastError = error;
            const statusCode = error.statusCode || error.response?.statusCode;
            if (attempt === DIRECT_WARMUP_ATTEMPTS) break;
            if (statusCode !== 429 && statusCode !== 590 && statusCode !== 403) break;
            await sleep(error.retryAfterMs || randomDelay(1500, 3000));
        }
    }

    throw lastError;
}

async function ensureWarmExpediaSession({ referer, propertyUrl, proxyConfiguration, reason, maxAttempts, deadlineMs = WARMUP_DEADLINE_MS } = {}) {
    let lastError;
    let attemptsUsed = 0;
    const startedAt = Date.now();
    const effectiveMaxAttempts = maxAttempts || (proxyConfiguration ? PROXY_WARMUP_ATTEMPTS : DIRECT_WARMUP_ATTEMPTS);
    for (let attempt = 1; attempt <= effectiveMaxAttempts; attempt++) {
        if (attempt > 1 && warmupDeadlineReached(startedAt, Date.now(), deadlineMs)) {
            log.warning('Stopping Expedia warmup retries at the time budget', {
                attemptsUsed,
                deadlineMs,
            });
            break;
        }
        attemptsUsed = attempt;
        const profile = getWarmupProfile(attempt);
        try {
            if (attempt > 1 || reason) {
                await rotateExpediaSession(proxyConfiguration, reason || 'Expedia warmup retry');
            }
            log.debug('Expedia warmup attempt', {
                attempt,
                maxAttempts: effectiveMaxAttempts,
                profile: profile.name,
                usingProxy: Boolean(sharedProxyUrl),
            });
            return await warmUpExpediaSession({ referer, propertyUrl, profile });
        } catch (error) {
            lastError = error;
            const statusCode = error.statusCode || error.response?.statusCode;
            const failureKind = getFailureKind(error, statusCode);
            log.debug('Expedia warmup attempt failed', {
                attempt,
                maxAttempts: effectiveMaxAttempts,
                profile: profile.name,
                statusCode,
                failureKind,
            });
            if ((statusCode === 429 || statusCode === 590 || statusCode === 403) && attempt === effectiveMaxAttempts && sharedProxyUrl) {
                if (error.retryAfterMs) await sleep(boundedWarmupSleep(error.retryAfterMs, remainingWarmupMs(startedAt, Date.now(), deadlineMs), 0));
                log.warning('Exhausted proxy warmup attempts, trying direct connection as fallback');
                try {
                    return await warmUpDirectFallback({ referer, propertyUrl });
                } catch (directError) {
                    lastError = directError;
                }
            }
            if (statusCode !== 429 && statusCode !== 590 && statusCode !== 403) break;
            if (attempt === effectiveMaxAttempts) break;
            log.debug('Expedia warmup retryable error; rotating session', {
                attempt,
                maxAttempts: effectiveMaxAttempts,
                profile: profile.name,
                statusCode,
            });
            const waitMs = boundedWarmupSleep(error.retryAfterMs, remainingWarmupMs(startedAt, Date.now(), deadlineMs), randomDelay(2500, 5000));
            if (waitMs >= remainingWarmupMs(startedAt, Date.now(), deadlineMs)) break;
            await sleep(waitMs);
        }
    }

    const statusCode = lastError?.statusCode || lastError?.response?.statusCode;
    if (statusCode === 429 || statusCode === 590 || statusCode === 403) {
        const message = proxyConfiguration
            ? `Expedia blocked the request after ${attemptsUsed} warmup attempts. Try a fresh residential proxy session or rerun shortly.`
            : 'Expedia blocked the direct session. Enable residential proxy in proxyConfiguration and rerun.';
        const error = new Error(message);
        error.statusCode = statusCode;
        error.isExpectedBlocking = true;
        throw error;
    }

    throw lastError;
}

function normalizeOverlayReview(overlayReview, metadata, enrichment = {}) {
    const supportingMessages = Array.isArray(overlayReview?.summary?.supportingMessages)
        ? overlayReview.summary.supportingMessages
        : [];

    const managementResponse = extractManagementResponse(overlayReview, enrichment);
    const reviewPhotos = collectPhotoUrls(overlayReview?.review, overlayReview, enrichment);
    const travelerNameRaw = cleanText(
        overlayReview?.summary?.secondary
        || overlayReview?.seoStructuredData?.content
        || enrichment?.traveler_name,
    );
    const travelerIdentity = extractTravelerIdentity(travelerNameRaw);

    const record = compactObject({
        hotel_id: metadata.hotelId,
        hotel_name: metadata.hotelName,
        review_id: cleanText(overlayReview?.id) || enrichment?.review_id,
        rating: parseRating(overlayReview?.summary?.primary) || enrichment?.rating,
        title: cleanText(overlayReview?.review?.title) || enrichment?.title,
        review_text: cleanText(overlayReview?.review?.text) || enrichment?.review_text,
        published_date: extractPublishedDate(supportingMessages, enrichment?.published_date),
        stay_date: normalizeStayDate(overlayReview?.tripSummary?.text) || enrichment?.stay_date,
        traveler_type: extractTravelerType(supportingMessages),
        traveler_name: travelerIdentity.traveler_name || enrichment?.traveler_name,
        traveler_location: travelerIdentity.traveler_location || enrichment?.traveler_location,
        language: extractLanguage(overlayReview, enrichment),
        helpful_votes: enrichment?.helpful_votes,
        review_sentiments: uniqueValues([
            ...extractSentiments(overlayReview, overlayReview?.review),
            ...(enrichment?.review_sentiments || []),
        ]),
        guest_photos: uniqueValues([
            ...reviewPhotos,
            ...(enrichment?.guest_photos || []),
        ]),
        management_response_title: managementResponse.title,
        response_text: managementResponse.text,
        property_url: metadata.propertyUrl,
        source_url: metadata.sourceUrl,
        scraped_at: metadata.scrapedAt,
    });

    if (!record?.review_id || !record?.review_text || record?.rating === undefined) {
        return undefined;
    }

    return record;
}

function normalizePropertyReview(propertyReview, metadata) {
    const enrichment = buildPropertyEnrichment(propertyReview);
    const record = compactObject({
        hotel_id: metadata.hotelId,
        hotel_name: metadata.hotelName,
        review_id: enrichment?.review_id,
        rating: enrichment?.rating,
        title: enrichment?.title,
        review_text: enrichment?.review_text,
        published_date: enrichment?.published_date,
        stay_date: enrichment?.stay_date,
        traveler_type: enrichment?.traveler_type,
        traveler_name: enrichment?.traveler_name,
        traveler_location: enrichment?.traveler_location,
        language: enrichment?.language,
        helpful_votes: enrichment?.helpful_votes,
        review_sentiments: enrichment?.review_sentiments,
        guest_photos: enrichment?.guest_photos,
        management_response_title: enrichment?.management_response_title,
        response_text: enrichment?.response_text,
        property_url: metadata.propertyUrl,
        source_url: metadata.sourceUrl,
        scraped_at: metadata.scrapedAt,
    });

    if (!record?.review_id || !record?.review_text || record?.rating === undefined) {
        return undefined;
    }

    return record;
}

async function main() {
    const input = await getRuntimeInput();
    const {
        startUrl,
        hotelId: hotelIdInput,
        results_wanted: resultsWantedRaw = 20,
        max_pages: maxPagesRaw = 8,
        review_sort: reviewSortRaw,
        proxyConfiguration: proxyInput,
    } = input;

    const resultsWanted = Number.isFinite(+resultsWantedRaw) ? Math.max(1, Math.min(500, +resultsWantedRaw)) : 20;
    const maxPages = Number.isFinite(+maxPagesRaw) ? Math.max(1, Math.min(50, +maxPagesRaw)) : 8;
    const reviewSortKey = normalizeReviewSortInput(reviewSortRaw);
    const reviewSortTitle = REVIEW_SORT_OPTIONS[reviewSortKey]?.title || 'Expedia default (no forced sort)';
    let propertyPageSize = Math.max(PROPERTY_REVIEWS_MIN_PAGE_SIZE, Math.min(PROPERTY_REVIEWS_MAX_PAGE_SIZE, resultsWanted));
    let overlayPageSize = Math.max(OVERLAY_REVIEWS_MIN_PAGE_SIZE, Math.min(OVERLAY_REVIEWS_MAX_PAGE_SIZE, resultsWanted));

    const normalizedStartUrlInput = normalizeUrlInput(startUrl);
    const hotelIdFromInput = normalizeHotelIdInput(hotelIdInput);
    const hotelIdFromUrl = normalizedStartUrlInput ? extractHotelIdFromUrl(normalizedStartUrlInput) : undefined;
    const hotelId = hotelIdFromInput || hotelIdFromUrl;

    if (!hotelId) {
        throw new Error('Missing required input: provide either startUrl or hotelId');
    }

    // Search-mode isolation: a caller-supplied hotelId is authoritative. The input
    // schema also injects a default startUrl, so the URL context is ignored for ID runs
    // instead of letting the default (or a leftover prefill) URL leak into the request.
    const useHotelIdMode = Boolean(hotelIdFromInput);
    const normalizedStartUrl = useHotelIdMode ? undefined : normalizedStartUrlInput;

    if (useHotelIdMode && normalizedStartUrlInput && hotelIdFromUrl && hotelIdFromInput !== hotelIdFromUrl) {
        log.debug('Ignoring startUrl context because an explicit hotelId was supplied', {
            hotelIdInput: hotelIdFromInput,
            hotelIdFromUrl,
        });
    }

    const propertyUrl = normalizedStartUrl
        ? buildCanonicalPropertyUrl(normalizedStartUrl, hotelId)
        : buildFallbackPropertyUrl(hotelId);
    const scrapedAt = new Date().toISOString();
    const referer = buildReviewDialogUrl(propertyUrl);
    const graphqlUrl = GRAPHQL_URL;
    let proxyConfiguration;
    if (isProxyEnabled(proxyInput)) {
        try {
            proxyConfiguration = await Actor.createProxyConfiguration(proxyInput);
        } catch (error) {
            log.warning('Proxy configuration could not be initialized, continuing without proxy', {
                message: error.message,
            });
        }
    }

    await rotateExpediaSession(proxyConfiguration);
    const getContext = () => buildContext(currentDuaId);

    await ensureWarmExpediaSession({
        referer,
        propertyUrl,
        proxyConfiguration,
    });

    const hotelName = await resolveHotelName({
        propertyUrl,
    }) || extractHotelNameFromUrl(propertyUrl) || extractHotelNameFromUrl(normalizedStartUrl);

    log.info('Starting Expedia review extraction', {
        startUrl: normalizedStartUrl,
        propertyUrl,
        hotelId,
        resultsWanted,
        maxPages,
        propertyPageSize,
        overlayPageSize,
        reviewSort: reviewSortTitle,
        usingProxy: Boolean(proxyConfiguration),
        profiles: getWarmupProfiles().map((profile) => profile.name),
    });

    const metadata = {
        hotelId,
        hotelName,
        propertyUrl,
        sourceUrl: graphqlUrl,
        scrapedAt,
    };

    const propertyReviewIndex = new Map();
    const orderedReviewIds = [];
    const recordsByReviewId = new Map();
    const pendingBatch = [];
    const pendingBatchIndexByReviewId = new Map();
    let totalPushed = 0;
    let lastBlockingError;
    let propertyDataResolved = false;
    let firstPropertyReviews = [];
    let activePropertySortValue = REVIEW_SORT_OPTIONS[reviewSortKey]?.fallbackValue;
    let activeOverlaySortValue = activePropertySortValue;

    const flushPendingBatch = async (source) => {
        if (!pendingBatch.length) return;

        const batch = pendingBatch.splice(0, pendingBatch.length);
        pendingBatchIndexByReviewId.clear();
        await Dataset.pushData(batch);
        totalPushed += batch.length;
        log.info(`Saved ${batch.length} reviews from ${source}. Total: ${totalPushed}/${resultsWanted}`);
    };

    const collectRecord = (record) => {
        if (!record) return;

        const existingRecord = recordsByReviewId.get(record.review_id);
        if (!existingRecord && recordsByReviewId.size >= resultsWanted) return;

        if (!existingRecord) {
            orderedReviewIds.push(record.review_id);
        }

        const mergedRecord = mergeReviewRecords(existingRecord, record);
        recordsByReviewId.set(record.review_id, mergedRecord);

        if (!existingRecord && mergedRecord) {
            pendingBatchIndexByReviewId.set(record.review_id, pendingBatch.length);
            pendingBatch.push(mergedRecord);
        } else if (mergedRecord && pendingBatchIndexByReviewId.has(record.review_id)) {
            pendingBatch[pendingBatchIndexByReviewId.get(record.review_id)] = mergedRecord;
        }

        if (!existingRecord) {
            const collected = recordsByReviewId.size;
            if (collected === resultsWanted || collected % 50 === 0) {
                log.info(`Collected ${collected}/${resultsWanted} unique reviews`);
            }
        }
    };

    let propertyData;
    try {
        const firstPropertyCall = await callGraphQLWithSizeFallback({
            referer: propertyUrl,
            payloadBuilder: (size) => buildPropertyReviewsPayload(hotelId, getContext(), 0, size, activePropertySortValue),
            proxyConfiguration,
            requestedSize: propertyPageSize,
            minimumSize: RETRY_MIN_PROPERTY_PAGE_SIZE,
            operationLabel: 'Initial review request',
        });
        propertyData = firstPropertyCall.data;
        propertyPageSize = firstPropertyCall.usedSize;
        propertyDataResolved = true;
    } catch (error) {
        if (isExpectedBlockingError(error)) throw error;
        log.warning('First property review query failed, retrying without sort value', {
            message: error.message,
        });
        activePropertySortValue = undefined;
        activeOverlaySortValue = undefined;
        try {
            const retryCall = await callGraphQLWithSizeFallback({
                referer: propertyUrl,
                payloadBuilder: (size) => buildPropertyReviewsPayload(hotelId, getContext(), 0, size, undefined),
                proxyConfiguration,
                requestedSize: propertyPageSize,
                minimumSize: RETRY_MIN_PROPERTY_PAGE_SIZE,
                operationLabel: 'Initial review retry',
            });
            propertyData = retryCall.data;
            propertyPageSize = retryCall.usedSize;
            propertyDataResolved = true;
        } catch (retryError) {
            if (isExpectedBlockingError(retryError)) throw retryError;
            log.warning('Property review query failed after retry, using empty dataset', {
                message: retryError.message,
            });
            propertyData = {};
            propertyPageSize = PROPERTY_REVIEWS_MIN_PAGE_SIZE;
        }
    }

    const sortOptions = extractSortByOptions(propertyData);
    if (reviewSortKey && sortOptions.length) {
        const resolvedSortValue = resolveSortValueFromOptions(reviewSortKey, sortOptions);
        activeOverlaySortValue = resolvedSortValue || activeOverlaySortValue;

        if (resolvedSortValue && resolvedSortValue !== activePropertySortValue) {
            const previousPropertySortValue = activePropertySortValue;
            const previousOverlaySortValue = activeOverlaySortValue;
            log.info('Adjusted review sort to Expedia-provided option', {
                requestedSort: reviewSortTitle,
                sortValue: resolvedSortValue,
            });
            activePropertySortValue = resolvedSortValue;

            try {
                const sortedPropertyCall = await callGraphQLWithSizeFallback({
                    referer: propertyUrl,
                    payloadBuilder: (size) => buildPropertyReviewsPayload(hotelId, getContext(), 0, size, activePropertySortValue),
                    proxyConfiguration,
                    requestedSize: propertyPageSize,
                    minimumSize: RETRY_MIN_PROPERTY_PAGE_SIZE,
                    operationLabel: 'Sorted review request',
                });
                propertyData = sortedPropertyCall.data;
                propertyPageSize = sortedPropertyCall.usedSize;
                propertyDataResolved = true;
            } catch (error) {
                activePropertySortValue = previousPropertySortValue;
                activeOverlaySortValue = previousOverlaySortValue;
                log.warning('Sorted property review request failed, continuing with the initial property review response', {
                    requestedSort: reviewSortTitle,
                    message: error.message,
                });
            }
        }
    }

    const propertySummary = propertyData?.propertyInfo?.reviewInfo?.summary;
    const propertyReviews = extractPropertyReviews(propertyData);
    firstPropertyReviews = propertyReviews;
    const totalAvailableReviews = Number(propertySummary?.totalCount?.raw) || 0;

    if (
        propertyReviews.length > 0
        && propertyReviews.length < propertyPageSize
        && totalAvailableReviews > propertyReviews.length
    ) {
        log.info('Property page size auto-adjusted to API-supported cap', {
            requested: propertyPageSize,
            effective: propertyReviews.length,
        });
        propertyPageSize = Math.max(PROPERTY_REVIEWS_MIN_PAGE_SIZE, propertyReviews.length);
    }

    for (const review of propertyReviews) {
        try {
            const enrichment = buildPropertyEnrichment(review);
            if (enrichment?.review_id) {
                propertyReviewIndex.set(enrichment.review_id, enrichment);
            }
        } catch (itemError) {
            log.warning('Skipped property review enrichment', { message: itemError.message });
        }
    }

    // Collect the first property page immediately so later overlay duplicates inherit the richer fields.
    for (const review of propertyReviews) {
        try {
            const record = normalizePropertyReview(review, metadata);
            collectRecord(record);
        } catch (itemError) {
            log.warning('Skipped property review normalization', { message: itemError.message });
        }
    }

    // When the first page already fills the request there are no follow-up pages to
    // enrich these records from, so push them now instead of holding them to the end.
    if (recordsByReviewId.size >= resultsWanted) {
        await flushPendingBatch('property_page_0');
    }

    log.info('Loaded property review summary', {
        totalReviews: propertySummary?.totalCount?.raw,
        averageRating: propertySummary?.averageOverallRatingValue?.formatted,
        firstBatchCount: propertyReviews.length,
        sortValue: activePropertySortValue,
    });

    for (let pageIndex = 1; pageIndex <= maxPages && recordsByReviewId.size < resultsWanted; pageIndex++) {
        let overlayData;

        try {
            const overlayCall = await callGraphQLWithSizeFallback({
                referer,
                payloadBuilder: (size) => buildOverlayReviewsPayload(hotelId, getContext(), pageIndex, size, activeOverlaySortValue),
                proxyConfiguration,
                requestedSize: overlayPageSize,
                minimumSize: RETRY_MIN_OVERLAY_PAGE_SIZE,
                operationLabel: `Review page ${pageIndex}`,
            });
            overlayData = overlayCall.data;
            overlayPageSize = overlayCall.usedSize;
        } catch (error) {
            if (isExpectedBlockingError(error)) lastBlockingError = error;
            log.warning('Overlay review pagination failed, continuing with collected/property review data', {
                pageIndex,
                message: error.message,
                collectedSoFar: recordsByReviewId.size,
            });
            break;
        }

        let overlayReviews = extractOverlayReviews(overlayData);
        if (!overlayReviews.length && pageIndex === 1) {
            try {
                const zeroBasedOverlayCall = await callGraphQLWithSizeFallback({
                    referer,
                    payloadBuilder: (size) => buildOverlayReviewsPayload(hotelId, getContext(), 0, size, activeOverlaySortValue),
                    proxyConfiguration,
                    requestedSize: overlayPageSize,
                    minimumSize: RETRY_MIN_OVERLAY_PAGE_SIZE,
                    operationLabel: 'Review page fallback',
                });
                overlayReviews = extractOverlayReviews(zeroBasedOverlayCall.data);
                overlayPageSize = zeroBasedOverlayCall.usedSize;
                if (overlayReviews.length) {
                    log.info('Overlay page index auto-healed from 1-based to 0-based pagination');
                }
            } catch {
                // Ignore and keep property fallback path.
            }
        }

        if (!overlayReviews.length) break;

        if (pageIndex === 1) {
            const remainingBeforeOverlay = Math.max(0, resultsWanted - recordsByReviewId.size);
            if (
                overlayReviews.length > 0
                && overlayReviews.length < overlayPageSize
                && remainingBeforeOverlay > overlayReviews.length
            ) {
                log.info('Overlay page size auto-adjusted to API-supported cap', {
                    requested: overlayPageSize,
                    effective: overlayReviews.length,
                });
                overlayPageSize = Math.max(OVERLAY_REVIEWS_MIN_PAGE_SIZE, overlayReviews.length);
            }
        }

        for (const review of overlayReviews) {
            try {
                const enrichment = propertyReviewIndex.get(review.id);
                const record = normalizeOverlayReview(review, metadata, enrichment);
                collectRecord(record);
            } catch (itemError) {
                log.warning('Skipped overlay review', { message: itemError.message });
            }
        }
        await flushPendingBatch(`overlay_page_${pageIndex}`);

        if (overlayReviews.length < overlayPageSize) {
            break;
        }
    }

    const maxPropertyPages = Math.max(1, maxPages);
    for (
        let startIndex = 0;
        startIndex < maxPropertyPages * propertyPageSize && recordsByReviewId.size < resultsWanted;
        startIndex += propertyPageSize
    ) {
        let pagedPropertyData = null;
        if (!(startIndex === 0 && firstPropertyReviews.length)) {
            try {
                const pagedPropertyCall = await callGraphQLWithSizeFallback({
                    referer: propertyUrl,
                    payloadBuilder: (size) => buildPropertyReviewsPayload(hotelId, getContext(), startIndex, size, activePropertySortValue),
                    proxyConfiguration,
                    requestedSize: propertyPageSize,
                    minimumSize: RETRY_MIN_PROPERTY_PAGE_SIZE,
                    operationLabel: `Review fallback page ${Math.floor(startIndex / propertyPageSize) + 1}`,
                });
                pagedPropertyData = pagedPropertyCall.data;
                propertyPageSize = pagedPropertyCall.usedSize;
            } catch (error) {
                if (isExpectedBlockingError(error)) lastBlockingError = error;
                log.warning('Property review pagination failed, returning the reviews collected so far', {
                    startIndex,
                    sortValue: activePropertySortValue || 'default',
                    message: error.message,
                    collectedSoFar: recordsByReviewId.size,
                });
                break;
            }
        }

        const pagedPropertyReviews = startIndex === 0 && firstPropertyReviews.length
            ? firstPropertyReviews
            : extractPropertyReviews(pagedPropertyData);

        if (!pagedPropertyReviews.length) break;

        for (const review of pagedPropertyReviews) {
            try {
                const enrichment = buildPropertyEnrichment(review);
                if (enrichment?.review_id) {
                    propertyReviewIndex.set(enrichment.review_id, enrichment);
                }

                const record = normalizePropertyReview(review, metadata);
                collectRecord(record);
            } catch (itemError) {
                log.warning('Skipped property review in pagination', { message: itemError.message });
            }
        }
        await flushPendingBatch(`property_start_${startIndex}`);

        if (pagedPropertyReviews.length < propertyPageSize) {
            break;
        }
    }

    const finalRecords = orderedReviewIds
        .map((reviewId) => recordsByReviewId.get(reviewId))
        .filter(Boolean)
        .slice(0, resultsWanted);

    if (!finalRecords.length) {
        // A run that could not read reviews must fail instead of reporting a successful
        // run with an empty dataset, which hides blocking and response-format changes.
        if (lastBlockingError) throw lastBlockingError;
        if (!propertyDataResolved) {
            throw new Error(`Could not read the review summary for hotel ${hotelId} from Expedia. Rerun shortly or try a different property.`);
        }
        if (totalAvailableReviews > 0) {
            throw new Error(`Expedia reports ${totalAvailableReviews} reviews for hotel ${hotelId} but none could be extracted. The review response format may have changed.`);
        }
        log.info(`Hotel ${hotelId} has no published guest reviews to collect.`);
        await Actor.exit();
        return;
    }

    await flushPendingBatch('final');

    log.info('Finished successfully', {
        saved: finalRecords.length,
        pushed: totalPushed,
        availableReviews: propertySummary?.totalCount?.raw,
        hotelId,
        sortValue: activePropertySortValue,
    });
}

try {
    await main();
    await Actor.exit();
} catch (error) {
    if (error?.isExpectedBlocking) {
        log.error(error.message);
        await Actor.setStatusMessage(error.message);
        await Actor.fail(error.message);
    } else {
        log.exception(error, 'Actor failed');
        await Actor.fail(error.message);
    }
}
