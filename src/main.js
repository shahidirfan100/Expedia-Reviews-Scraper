import { readFile } from 'node:fs/promises';

import { Actor, log } from 'apify';
import { Dataset, gotScraping } from 'crawlee';
import { CookieJar } from 'tough-cookie';

await Actor.init();

const BROWSER_PROFILES = [
    { ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:147.0) Gecko/20100101 Firefox/147.0', type: 'firefox', os: 'windows', mobile: false },
    { ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15.7; rv:147.0) Gecko/20100101 Firefox/147.0', type: 'firefox', os: 'macos', mobile: false },
    { ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36', type: 'chrome', os: 'windows', mobile: false },
    { ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36', type: 'chrome', os: 'macos', mobile: false },
    { ua: 'Mozilla/5.0 (Linux; Android 15; SM-S938B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36', type: 'chrome', os: 'android', mobile: true },
    { ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1', type: 'safari', os: 'ios', mobile: true },
];

const PROPERTY_REVIEWS_MIN_PAGE_SIZE = 10;
const OVERLAY_REVIEWS_MIN_PAGE_SIZE = 10;
const PROPERTY_REVIEWS_MAX_PAGE_SIZE = 20;
const OVERLAY_REVIEWS_MAX_PAGE_SIZE = 20;
const RETRY_MIN_PROPERTY_PAGE_SIZE = 5;
const RETRY_MIN_OVERLAY_PAGE_SIZE = 5;
const GRAPHQL_MIN_DELAY_MS = 900;
const GRAPHQL_MAX_DELAY_MS = 1600;
const MAX_GRAPHQL_ATTEMPTS_PER_SESSION = 1;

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

let sharedCookieJar;
let activeBrowserProfile;
let currentDuaId;
let sharedProxyUrl;

function randomProfile() {
    return BROWSER_PROFILES[Math.floor(Math.random() * BROWSER_PROFILES.length)];
}

function isProxyEnabled(proxyInput) {
    return Boolean(
        proxyInput?.useApifyProxy
        || (Array.isArray(proxyInput?.proxyUrls) && proxyInput.proxyUrls.length),
    );
}

function getBrowserHeaders(profile) {
    if (profile.type === 'chrome') {
        let platform;
        if (profile.os === 'macos') platform = 'macOS';
        else if (profile.os === 'android') platform = 'Android';
        else platform = 'Windows';
        return {
            'sec-ch-ua': '"Chromium";v="134", "Google Chrome";v="134", "Not:A-Brand";v="24"',
            'sec-ch-ua-mobile': profile.mobile ? '?1' : '?0',
            'sec-ch-ua-platform': `"${platform}"`,
        };
    }
    if (profile.type === 'safari') {
        return {};
    }
    return {};
}

async function rotateExpediaSession(proxyConfiguration, reason) {
    activeBrowserProfile = randomProfile();
    currentDuaId = crypto.randomUUID();
    sharedCookieJar = new CookieJar();
    sharedProxyUrl = proxyConfiguration
        ? await proxyConfiguration.newUrl(`expedia-${crypto.randomUUID().replace(/-/g, '')}`)
        : undefined;

    if (reason) {
        log.warning('Rotated Expedia request session after a rate-limit response', {
            reason,
            profile: `${activeBrowserProfile.os}-${activeBrowserProfile.type}${activeBrowserProfile.mobile ? '-mobile' : ''}`,
            usingProxy: Boolean(sharedProxyUrl),
        });
    }
}

async function getRuntimeInput() {
    const actorInput = (await Actor.getInput()) || {};
    if (Object.keys(actorInput).length) return actorInput;

    try {
        const localInput = JSON.parse(await readFile(new URL('../INPUT.json', import.meta.url), 'utf8'));
        if (localInput && typeof localInput === 'object' && Object.keys(localInput).length) {
            log.info('Actor.getInput() returned empty input, using local INPUT.json fallback');
            return localInput;
        }
    } catch (error) {
        log.debug('Local INPUT.json fallback unavailable', { message: error.message });
    }

    return actorInput;
}

function detectOperatingSystemFromUserAgent(userAgent) {
    if (/Mac OS X/i.test(userAgent)) return 'macos';
    if (/Linux/i.test(userAgent)) return 'linux';
    return 'windows';
}

function buildBrowserLikeHeaders({
    requestUrl,
    referer,
    userAgent,
    accept,
    contentType,
    operationName,
    browserProfile,
    navigation = false,
}) {
    const { origin } = new URL(requestUrl);
    const headers = {
        accept,
        'accept-language': 'en-US,en;q=0.9',
        'cache-control': 'no-cache',
        pragma: 'no-cache',
        referer,
        'user-agent': userAgent,
    };

    if (navigation) {
        headers.priority = 'u=0, i';
        headers['sec-fetch-dest'] = 'document';
        headers['sec-fetch-mode'] = 'navigate';
        headers['sec-fetch-site'] = 'same-origin';
        headers['sec-fetch-user'] = '?1';
        headers['upgrade-insecure-requests'] = '1';
        if (browserProfile) Object.assign(headers, getBrowserHeaders(browserProfile));
    } else {
        headers.priority = 'u=1, i';
        headers['client-info'] = 'expedia-web/1.0.0';
        headers['content-type'] = contentType;
        headers.origin = origin;
        headers['sec-fetch-dest'] = 'empty';
        headers['sec-fetch-mode'] = 'cors';
        headers['sec-fetch-site'] = 'same-origin';
        if (operationName) headers['x-apollo-operation-name'] = operationName;
        if (browserProfile) Object.assign(headers, getBrowserHeaders(browserProfile));
    }

    return headers;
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

function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

function randomDelay(minMs, maxMs) {
    return minMs + Math.floor(Math.random() * Math.max(1, maxMs - minMs));
}

function getRetryAfterMs(error) {
    const retryAfter = error.response?.headers?.['retry-after'];
    const value = Array.isArray(retryAfter) ? retryAfter[0] : retryAfter;
    if (!value) return undefined;

    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;

    const dateMs = Date.parse(value);
    if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - Date.now());
    return undefined;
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

function buildContext(duaid, browserProfile = activeBrowserProfile) {
    return {
        siteId: 1,
        locale: 'en_US',
        eapid: 0,
        tpid: 1,
        currency: 'USD',
        device: { type: browserProfile?.mobile ? 'MOBILE_PHONE' : 'DESKTOP' },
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
    graphqlUrl,
    referer,
    payloadBuilder,
    proxyConfiguration,
    userAgent,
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
    for (let sessionAttempt = 0; sessionAttempt < 2; sessionAttempt++) {
        for (const size of sizeSequence) {
            try {
                const data = await callGraphQL({
                    graphqlUrl,
                    referer,
                    buildPayload: () => payloadBuilder(size),
                    proxyConfiguration,
                    userAgent,
                });

                return { data, usedSize: size };
            } catch (error) {
                lastError = error;
                const statusCode = error.response?.statusCode || error.statusCode;
                const isRetryable = !statusCode || statusCode === 429 || (statusCode >= 500 && statusCode < 600);
                if (!isRetryable) throw error;

                // A 429 is account/IP/session pressure, not a payload-size problem. Do not
                // burn through smaller pages on the same blocked identity.
                if (statusCode === 429) break;

                if (size !== minimumSize) {
                    await sleep(randomDelay(3000, 7000));
                }
            }
        }

        const statusCode = lastError?.response?.statusCode || lastError?.statusCode;
        if (sessionAttempt === 0 && statusCode === 429) {
            await sleep(getRetryAfterMs(lastError) || randomDelay(20000, 35000));
            await rotateExpediaSession(proxyConfiguration, `${operationLabel} returned 429`);
            await warmUpExpediaSession({
                propertyUrl: referer,
                referer,
                browserProfile: activeBrowserProfile,
                cookieJar: sharedCookieJar,
            });
            continue;
        }
        break;
    }

    throw lastError;
}

async function callGraphQL({ graphqlUrl, referer, payload, buildPayload, proxyConfiguration: _proxyConfiguration, _userAgent, browserProfile, cookieJar } = {}) {
    let lastError;
    const jar = cookieJar || sharedCookieJar;
    const activeProfile = browserProfile || activeBrowserProfile || randomProfile();

    for (let attempt = 1; attempt <= MAX_GRAPHQL_ATTEMPTS_PER_SESSION; attempt++) {
        const currentPayload = typeof buildPayload === 'function' ? buildPayload() : payload;
        if (!currentPayload) throw new Error('Failed to build GraphQL payload');
        const opName = currentPayload.operationName;
        try {
            const proxyUrl = sharedProxyUrl;
            const attemptProfile = activeProfile;
            const attemptUserAgent = attemptProfile.ua;
            const operatingSystem = detectOperatingSystemFromUserAgent(attemptUserAgent);

            const genOptions = {
                browsers: [{ name: ({ firefox: 'firefox', safari: 'safari' })[attemptProfile.type] || 'chrome', minVersion: 120, maxVersion: 135 }],
                devices: [attemptProfile.mobile ? 'mobile' : 'desktop'],
                locales: ['en-US'],
                operatingSystems: [operatingSystem],
            };
            await sleep(randomDelay(GRAPHQL_MIN_DELAY_MS, GRAPHQL_MAX_DELAY_MS));
            const response = await gotScraping({
                url: graphqlUrl,
                method: 'POST',
                headers: buildBrowserLikeHeaders({
                    requestUrl: graphqlUrl,
                    referer,
                    userAgent: attemptUserAgent,
                    accept: '*/*',
                    contentType: 'application/json',
                    operationName: opName,
                    browserProfile: attemptProfile,
                }),
                headerGeneratorOptions: genOptions,
                cookieJar: jar,
                json: [currentPayload],
                responseType: 'json',
                proxyUrl,
                retry: { limit: 0 },
                useHeaderGenerator: false,
                timeout: { request: 60000 },
            });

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
                throw new Error('Unexpected GraphQL response shape');
            }

            const apiCode = Number(result.code);
            if (Number.isFinite(apiCode) && apiCode >= 400) {
                const reason = cleanText(result.message || result.error) || 'GraphQL request rejected';
                const apiError = new Error(`${reason} (code ${apiCode})`);
                apiError.statusCode = apiCode;
                throw apiError;
            }

            const gqlErrors = ci(result, 'errors');
            if (Array.isArray(gqlErrors) && gqlErrors.length) {
                throw new Error(gqlErrors.map((entry) => entry.message).filter(Boolean).join('; '));
            }

            const data = ci(result, 'data');
            if (!data || typeof data !== 'object') {
                throw new Error('Unexpected GraphQL response shape');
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

            if (attempt < MAX_GRAPHQL_ATTEMPTS_PER_SESSION && !isHtmlBlock) {
                log.warning('GraphQL request failed; retrying with the same session', details);
                let baseDelayMs = 1000;
                if (statusCode === 429) {
                    baseDelayMs = 15000;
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

async function resolveHotelName({ propertyUrl, userAgent, cookieJar, browserProfile }) {
    const urlName = extractHotelNameFromUrl(propertyUrl);
    if (urlName && !isPlaceholderHotelName(urlName)) return urlName;

    try {
        const profile = browserProfile || activeBrowserProfile || randomProfile();
        const ua = userAgent || profile.ua;
        const proxyUrl = sharedProxyUrl;
        const operatingSystem = detectOperatingSystemFromUserAgent(ua);
        const jar = cookieJar || sharedCookieJar;
        const response = await gotScraping({
            url: propertyUrl,
            headers: buildBrowserLikeHeaders({
                requestUrl: propertyUrl,
                referer: propertyUrl,
                userAgent: ua,
                accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
                navigation: true,
                browserProfile: profile,
            }),
            headerGeneratorOptions: {
                browsers: [{ name: ({ firefox: 'firefox', safari: 'safari' })[profile.type] || 'chrome', minVersion: 120, maxVersion: 135 }],
                devices: [profile.mobile ? 'mobile' : 'desktop'],
                locales: ['en-US'],
                operatingSystems: [operatingSystem],
            },
            cookieJar: jar,
            proxyUrl,
            retry: { limit: 0 },
            useHeaderGenerator: false,
            timeout: { request: 60000 },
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

async function warmUpExpediaSession({ propertyUrl, referer, browserProfile, cookieJar }) {
    const profile = browserProfile || activeBrowserProfile || randomProfile();
    const { ua } = profile;
    const jar = cookieJar || sharedCookieJar;
    const proxyUrl = sharedProxyUrl;

    try {
        const response = await gotScraping({
            url: referer || propertyUrl,
            headers: buildBrowserLikeHeaders({
                requestUrl: propertyUrl,
                referer: propertyUrl,
                userAgent: ua,
                accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
                navigation: true,
                browserProfile: profile,
            }),
            cookieJar: jar,
            proxyUrl,
            retry: { limit: 0 },
            useHeaderGenerator: false,
            timeout: { request: 60000 },
        });

        const body = String(response.body || '');
        if (/Access Denied|captcha|robot|Pardon Our Interruption/i.test(body)) {
            log.warning('Expedia session warmup returned a block page');
        }
        await sleep(randomDelay(250, 500));
    } catch (error) {
        log.warning('Expedia browser session warmup failed, continuing with GraphQL request', {
            message: error.message,
        });
    }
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

    const normalizedStartUrl = normalizeUrlInput(startUrl);
    const hotelIdFromInput = normalizeHotelIdInput(hotelIdInput);
    const hotelIdFromUrl = normalizedStartUrl ? extractHotelIdFromUrl(normalizedStartUrl) : undefined;
    const hotelId = hotelIdFromInput || hotelIdFromUrl;

    if (!hotelId) {
        throw new Error('Missing required input: provide either startUrl or hotelId');
    }

    if (hotelIdFromInput && normalizedStartUrl && hotelIdFromUrl && hotelIdFromInput !== hotelIdFromUrl) {
        log.warning('Provided hotelId differs from ID detected in startUrl. Using provided hotelId.', {
            hotelIdInput: hotelIdFromInput,
            hotelIdFromUrl,
        });
    }

    const propertyUrl = normalizedStartUrl
        ? buildCanonicalPropertyUrl(normalizedStartUrl, hotelId)
        : buildFallbackPropertyUrl(hotelId);
    const scrapedAt = new Date().toISOString();
    const referer = `${propertyUrl}?pwaDialog=product-reviews`;
    const graphqlUrl = new URL('/graphql', propertyUrl).toString();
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
    const browserProfile = activeBrowserProfile;
    const userAgent = browserProfile.ua;
    const getContext = () => buildContext(currentDuaId);

    await warmUpExpediaSession({
        propertyUrl,
        referer,
        browserProfile,
        cookieJar: sharedCookieJar,
    });

    const hotelName = await resolveHotelName({
        propertyUrl,
        userAgent,
        cookieJar: sharedCookieJar,
        browserProfile,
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
    let totalPushed = 0;
    let firstPropertyReviews = [];
    let activePropertySortValue = REVIEW_SORT_OPTIONS[reviewSortKey]?.fallbackValue;
    let activeOverlaySortValue = activePropertySortValue;

    const flushPendingBatch = async (source) => {
        if (!pendingBatch.length) return;

        const batch = pendingBatch.splice(0, pendingBatch.length);
        await Dataset.pushData(batch);
        totalPushed += batch.length;
        log.info('Saved review batch', { source, batchSize: batch.length, totalPushed });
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
        if (!existingRecord && mergedRecord) pendingBatch.push(mergedRecord);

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
            graphqlUrl,
            referer: propertyUrl,
            payloadBuilder: (size) => buildPropertyReviewsPayload(hotelId, getContext(), 0, size, activePropertySortValue),
            proxyConfiguration,
            userAgent,
            requestedSize: propertyPageSize,
            minimumSize: RETRY_MIN_PROPERTY_PAGE_SIZE,
            operationLabel: 'PropertyReviewsQuery page 0',
        });
        propertyData = firstPropertyCall.data;
        propertyPageSize = firstPropertyCall.usedSize;
    } catch (error) {
        log.warning('First property review query failed, retrying without sort value', {
            message: error.message,
        });
        activePropertySortValue = undefined;
        activeOverlaySortValue = undefined;
        try {
            const retryCall = await callGraphQLWithSizeFallback({
                graphqlUrl,
                referer: propertyUrl,
                payloadBuilder: (size) => buildPropertyReviewsPayload(hotelId, getContext(), 0, size, undefined),
                proxyConfiguration,
                userAgent,
                requestedSize: propertyPageSize,
                minimumSize: RETRY_MIN_PROPERTY_PAGE_SIZE,
                operationLabel: 'PropertyReviewsQuery retry without sort',
            });
            propertyData = retryCall.data;
            propertyPageSize = retryCall.usedSize;
        } catch (retryError) {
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
                    graphqlUrl,
                    referer: propertyUrl,
                    payloadBuilder: (size) => buildPropertyReviewsPayload(hotelId, getContext(), 0, size, activePropertySortValue),
                    proxyConfiguration,
                    userAgent,
                    requestedSize: propertyPageSize,
                    minimumSize: RETRY_MIN_PROPERTY_PAGE_SIZE,
                    operationLabel: 'PropertyReviewsQuery sorted page 0',
                });
                propertyData = sortedPropertyCall.data;
                propertyPageSize = sortedPropertyCall.usedSize;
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
    await flushPendingBatch('property_page_0');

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
                graphqlUrl,
                referer,
                payloadBuilder: (size) => buildOverlayReviewsPayload(hotelId, getContext(), pageIndex, size, activeOverlaySortValue),
                proxyConfiguration,
                userAgent,
                requestedSize: overlayPageSize,
                minimumSize: RETRY_MIN_OVERLAY_PAGE_SIZE,
                operationLabel: `OverlayReviewsQuery page ${pageIndex}`,
            });
            overlayData = overlayCall.data;
            overlayPageSize = overlayCall.usedSize;
        } catch (error) {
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
                    graphqlUrl,
                    referer,
                    payloadBuilder: (size) => buildOverlayReviewsPayload(hotelId, getContext(), 0, size, activeOverlaySortValue),
                    proxyConfiguration,
                    userAgent,
                    requestedSize: overlayPageSize,
                    minimumSize: RETRY_MIN_OVERLAY_PAGE_SIZE,
                    operationLabel: 'OverlayReviewsQuery page 0',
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
                    graphqlUrl,
                    referer: propertyUrl,
                    payloadBuilder: (size) => buildPropertyReviewsPayload(hotelId, getContext(), startIndex, size, activePropertySortValue),
                    proxyConfiguration,
                    userAgent,
                    requestedSize: propertyPageSize,
                    minimumSize: RETRY_MIN_PROPERTY_PAGE_SIZE,
                    operationLabel: `PropertyReviewsQuery startIndex ${startIndex}`,
                });
                pagedPropertyData = pagedPropertyCall.data;
                propertyPageSize = pagedPropertyCall.usedSize;
            } catch (error) {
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
        log.warning('No reviews extracted. Verify the startUrl or hotelId points to an Expedia hotel page with reviews. If you see 429/rate-limit warnings, enable residential proxy in proxyConfiguration and retry.');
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
    log.exception(error, 'Actor failed');
    await Actor.fail(error.message);
}
