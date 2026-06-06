import { readFile } from 'node:fs/promises';

import { Actor, log } from 'apify';
import { Dataset, gotScraping } from 'crawlee';

await Actor.init();

const USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:147.0) Gecko/20100101 Firefox/147.0',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 15.7; rv:147.0) Gecko/20100101 Firefox/147.0',
    'Mozilla/5.0 (X11; Linux x86_64; rv:147.0) Gecko/20100101 Firefox/147.0',
];

const PROPERTY_REVIEWS_MIN_PAGE_SIZE = 25;
const OVERLAY_REVIEWS_MIN_PAGE_SIZE = 10;
const PROPERTY_REVIEWS_MAX_PAGE_SIZE = 200;
const OVERLAY_REVIEWS_MAX_PAGE_SIZE = 100;
const RETRY_MIN_PROPERTY_PAGE_SIZE = 5;
const RETRY_MIN_OVERLAY_PAGE_SIZE = 5;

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

function randomUserAgent() {
    return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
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
    navigation = false,
}) {
    const { origin } = new URL(requestUrl);
    const headers = {
        accept,
        'accept-language': 'en-US,en;q=0.9',
        'cache-control': 'no-cache',
        pragma: 'no-cache',
        priority: navigation ? 'u=0, i' : 'u=1, i',
        referer,
        'user-agent': userAgent,
    };

    if (navigation) {
        headers['sec-fetch-dest'] = 'document';
        headers['sec-fetch-mode'] = 'navigate';
        headers['sec-fetch-site'] = 'same-origin';
        headers['sec-fetch-user'] = '?1';
        headers['upgrade-insecure-requests'] = '1';
    } else {
        headers['client-info'] = 'expedia-reviews-scraper';
        headers['content-type'] = contentType;
        headers.origin = origin;
        headers['sec-fetch-dest'] = 'empty';
        headers['sec-fetch-mode'] = 'cors';
        headers['sec-fetch-site'] = 'same-origin';
        if (operationName) headers['x-apollo-operation-name'] = operationName;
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

function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

function normalizeReviewSortInput(value) {
    const normalized = cleanText(value)?.toLowerCase().replace(/[\s-]+/g, '_');
    return REVIEW_SORT_OPTIONS[normalized] ? normalized : undefined;
}

function extractSortByOptions(propertyData) {
    const blocks = propertyData?.propertyInfo?.reviewInfo?.sortAndFilter?.sortAndFilter;
    if (!Array.isArray(blocks)) return [];

    const sortByBlock = blocks.find((entry) => cleanText(entry?.name)?.toLowerCase() === 'sortby');
    const options = Array.isArray(sortByBlock?.options) ? sortByBlock.options : [];
    return options
        .map((entry) => ({
            label: cleanText(entry?.label),
            optionValue: cleanText(entry?.optionValue),
            isSelected: Boolean(entry?.isSelected),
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
    const reviewInfo = propertyData?.propertyInfo?.reviewInfo;
    if (!reviewInfo || typeof reviewInfo !== 'object') return [];

    const candidates = [
        reviewInfo.reviews,
        reviewInfo.reviews?.content?.reviews,
        reviewInfo.reviews?.details,
    ];

    for (const candidate of candidates) {
        if (Array.isArray(candidate)) return candidate;
    }

    return [];
}

function extractOverlayReviews(overlayData) {
    const candidates = [
        overlayData?.productReviewDetails?.reviews?.details,
        overlayData?.productReviewDetails?.reviews?.content?.reviews,
        overlayData?.productReviewDetails?.details,
    ];

    for (const candidate of candidates) {
        if (Array.isArray(candidate)) return candidate;
    }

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
        return extracted
            .replace(/^[\s"'`<[({]+/, '')
            .replace(/[\s"'`>\])}.,;!?]+$/, '');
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

function buildContext(duaid) {
    return {
        siteId: 1,
        locale: 'en_US',
        eapid: 0,
        tpid: 1,
        currency: 'USD',
        device: { type: 'DESKTOP' },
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
    for (const size of sizeSequence) {
        try {
            const data = await callGraphQL({
                graphqlUrl,
                referer,
                payload: payloadBuilder(size),
                proxyConfiguration,
                userAgent,
            });

            return { data, usedSize: size };
        } catch (error) {
            lastError = error;
            const statusCode = error.response?.statusCode || error.statusCode;
            if (statusCode !== 429 || size === minimumSize) {
                throw error;
            }

            log.warning(`${operationLabel} hit rate limit, retrying with smaller batch size`, {
                statusCode,
                previousSize: size,
                nextSize: sizeSequence.find((candidate) => candidate < size) || minimumSize,
            });
        }
    }

    throw lastError;
}

async function callGraphQL({ graphqlUrl, referer, payload, proxyConfiguration, userAgent }) {
    let lastError;

    for (let attempt = 1; attempt <= 5; attempt++) {
        try {
            const proxyUrl = proxyConfiguration ? await proxyConfiguration.newUrl() : undefined;
            const attemptUserAgent = attempt > 1 ? randomUserAgent() : userAgent;
            const operatingSystem = detectOperatingSystemFromUserAgent(attemptUserAgent);

            const response = await gotScraping({
                url: graphqlUrl,
                method: 'POST',
                headers: buildBrowserLikeHeaders({
                    requestUrl: graphqlUrl,
                    referer,
                    userAgent: attemptUserAgent,
                    accept: '*/*',
                    contentType: 'application/json',
                    operationName: payload.operationName,
                }),
                headerGeneratorOptions: {
                    browsers: [{ name: 'firefox', minVersion: 147, maxVersion: 147 }],
                    devices: ['desktop'],
                    locales: ['en-US'],
                    operatingSystems: [operatingSystem],
                },
                json: [payload],
                responseType: 'json',
                proxyUrl,
                retry: { limit: 0 },
                timeout: { request: 60000 },
            });

            let result;
            if (Array.isArray(response.body)) {
                result = response.body[0];
            } else if (Array.isArray(response.body?.responses)) {
                result = response.body.responses[0];
            } else {
                result = response.body;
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

            if (Array.isArray(result.errors) && result.errors.length) {
                throw new Error(result.errors.map((entry) => entry.message).filter(Boolean).join('; '));
            }

            if (!result.data || typeof result.data !== 'object') {
                throw new Error('Unexpected GraphQL response shape');
            }

            return result.data;
        } catch (error) {
            lastError = error;
            const statusCode = error.response?.statusCode || error.statusCode;
            const details = {
                operationName: payload.operationName,
                attempt,
                statusCode,
                message: error.message,
            };

            if (attempt < 5) {
                log.debug('GraphQL request failed, retrying', details);
                const baseDelayMs = statusCode === 429 ? 1500 : 600;
                const jitterMs = Math.floor(Math.random() * 250);
                const delayMs = Math.min(9000, baseDelayMs * attempt + jitterMs);
                await sleep(delayMs);
            } else {
                log.error('GraphQL request failed after retries', details);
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
    return cleanText(
        overlayReview?.translationInfo?.sourceLocale
        || overlayReview?.translationInfo?.originalLocale
        || overlayReview?.translationInfo?.locale
        || overlayReview?.review?.locale
        || overlayReview?.review?.translationInfo?.sourceLocale
        || enrichment?.language,
    );
}

function extractHelpfulVotes(propertyReview) {
    const helpful = (propertyReview?.reviewInteractionSections || []).find((entry) => entry.reviewInteractionType === 'HELPFUL_REVIEW');
    if (!helpful) return undefined;

    const votes = Number(helpful.primaryDisplayString);
    return Number.isFinite(votes) && votes > 0 ? votes : undefined;
}

function buildPropertyEnrichment(propertyReview) {
    const footerMessages = Array.isArray(propertyReview?.reviewFooter?.messages)
        ? propertyReview.reviewFooter.messages
        : [];

    const stayText = cleanText(footerMessages[0]?.text?.text);
    const managementResponse = extractManagementResponse(propertyReview);
    const travelerIdentity = extractTravelerIdentity(
        propertyReview?.reviewAuthorAttribution?.text
        || propertyReview?.reviewer?.name
        || propertyReview?.author?.name,
    );

    return compactObject({
        review_id: cleanText(propertyReview?.id),
        rating: parseRating(propertyReview?.reviewScoreWithDescription?.value),
        title: cleanText(propertyReview?.title),
        review_text: cleanText(propertyReview?.text),
        published_date: normalizePublishedDate(
            propertyReview?.submissionTimeLocalized
            || propertyReview?.submissionTime?.localizedDate
            || propertyReview?.submissionTime?.formattedDate
            || propertyReview?.submissionTime?.longDateFormat
            || propertyReview?.submissionTime?.raw,
        ),
        stay_date: normalizeStayDate(stayText || propertyReview?.stayDuration),
        traveler_name: travelerIdentity.traveler_name,
        traveler_location: travelerIdentity.traveler_location,
        language: cleanText(
            propertyReview?.locale
            || propertyReview?.language
            || propertyReview?.translationInfo?.sourceLocale,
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

async function resolveHotelName({ propertyUrl, proxyConfiguration, userAgent }) {
    const urlName = extractHotelNameFromUrl(propertyUrl);
    if (urlName && !isPlaceholderHotelName(urlName)) return urlName;

    try {
        const proxyUrl = proxyConfiguration ? await proxyConfiguration.newUrl() : undefined;
        const operatingSystem = detectOperatingSystemFromUserAgent(userAgent);
        const response = await gotScraping({
            url: propertyUrl,
            headers: buildBrowserLikeHeaders({
                requestUrl: propertyUrl,
                referer: propertyUrl,
                userAgent,
                accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
                navigation: true,
            }),
            headerGeneratorOptions: {
                browsers: [{ name: 'firefox', minVersion: 147, maxVersion: 147 }],
                devices: ['desktop'],
                locales: ['en-US'],
                operatingSystems: [operatingSystem],
            },
            proxyUrl,
            retry: { limit: 0 },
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
    const userAgent = randomUserAgent();
    const context = buildContext(crypto.randomUUID());

    let proxyConfiguration;
    if (proxyInput) {
        try {
            proxyConfiguration = await Actor.createProxyConfiguration(proxyInput);
        } catch (error) {
            log.warning('Proxy configuration could not be initialized, continuing without proxy', {
                message: error.message,
            });
        }
    }

    const hotelName = await resolveHotelName({
        propertyUrl,
        proxyConfiguration,
        userAgent,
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
        log.info('Pushed review batch', {
            source,
            batchSize: batch.length,
            totalPushed,
        });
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
            if (collected === resultsWanted || collected % 10 === 0) {
                log.info(`Collected ${collected}/${resultsWanted} unique reviews`);
            }
        }
    };

    const firstPropertyCall = await callGraphQLWithSizeFallback({
        graphqlUrl,
        referer: propertyUrl,
        payloadBuilder: (size) => buildPropertyReviewsPayload(hotelId, context, 0, size, activePropertySortValue),
        proxyConfiguration,
        userAgent,
        requestedSize: propertyPageSize,
        minimumSize: RETRY_MIN_PROPERTY_PAGE_SIZE,
        operationLabel: 'PropertyReviewsQuery page 0',
    });
    let propertyData = firstPropertyCall.data;
    propertyPageSize = firstPropertyCall.usedSize;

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
                    payloadBuilder: (size) => buildPropertyReviewsPayload(hotelId, context, 0, size, activePropertySortValue),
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
        const enrichment = buildPropertyEnrichment(review);
        if (enrichment?.review_id) {
            propertyReviewIndex.set(enrichment.review_id, enrichment);
        }
    }

    // Collect the first property page immediately so later overlay duplicates inherit the richer fields.
    for (const review of propertyReviews) {
        const record = normalizePropertyReview(review, metadata);
        collectRecord(record);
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
                payloadBuilder: (size) => buildOverlayReviewsPayload(hotelId, context, pageIndex, size, activeOverlaySortValue),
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
                    payloadBuilder: (size) => buildOverlayReviewsPayload(hotelId, context, 0, size, activeOverlaySortValue),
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
            const record = normalizeOverlayReview(review, metadata, propertyReviewIndex.get(review.id));
            collectRecord(record);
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
                    payloadBuilder: (size) => buildPropertyReviewsPayload(hotelId, context, startIndex, size, activePropertySortValue),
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
            const enrichment = buildPropertyEnrichment(review);
            if (enrichment?.review_id) {
                propertyReviewIndex.set(enrichment.review_id, enrichment);
            }

            const record = normalizePropertyReview(review, metadata);
            collectRecord(record);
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
        throw new Error('No reviews extracted. Verify the startUrl or hotelId points to an Expedia hotel page with reviews. If you see 429/rate-limit warnings, enable residential proxy in proxyConfiguration and retry.');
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
