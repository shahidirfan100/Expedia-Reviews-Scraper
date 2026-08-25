# API Discovery Notes

## Selected API
- Endpoint: https://www.expedia.com/graphql
- Method: POST
- Auth: Session and anti-bot context required
- Pagination: Driven by review UI interactions and follow-up GraphQL calls
- Fields available: review id, rating, title, review text, publish date, stay date, traveler profile, traveler name, traveler location, language, helpful votes, property response text
- New fields added vs old actor: review metadata set above (old actor was Remote.co jobs output)
- Field count: 15+ structured review fields

## Discovery Evidence
- URLScan capture for Expedia domain included a direct call target to `https://www.expedia.com/graphql`.
- Expedia direct HTTP calls from non-browser context returned 403, indicating anti-bot gate.
- Browser-like HTTP replay with impit was selected to reproduce the live property-page request context while still extracting from structured response data only.

## API Selection Score
| Score Factor | Points |
|---|---|
| Returns JSON directly | +30 |
| Has >15 unique fields | +25 |
| No auth required | +0 |
| Has pagination support | +15 |
| Matches or extends current fields | +10 |
| **Total** | **80** |

## Final Decision
Use a fully HTTP-based replay with impit's current Chrome/Firefox browser impersonation. The actor warms a desktop Expedia session, extracts the page bootstrap context, replays the persisted GraphQL review requests, and normalizes only non-empty fields. Playwright is not required for the confirmed flow.

## Review Sort Options (Discovered May 5, 2026)
- Source: `PropertyReviewsQuery` → `propertyInfo.reviewInfo.sortAndFilter.sortAndFilter[name=sortBy].options`
- Label: `Most relevant` → option value: `NEWEST_TO_OLDEST_BY_LANGUAGE`
- Label: `Most recent` → option value: `NEWEST_TO_OLDEST`
- Label: `Highest guest rating` → option value: `HIGHEST_TO_LOWEST_RATED`
- Label: `Lowest guest rating` → option value: `LOWEST_TO_HIGHEST_RATED`

The actor now maps input `review_sort` to these API values and auto-resolves from live `sortAndFilter` options if Expedia changes option values.

## 429 Pattern Review (July 9, 2026)

| Candidate | Header profile | Status/body | Fields | Pagination | Decision |
|---|---|---:|---:|---|---|
| Web GraphQL | Warmed session with a current Chrome/Firefox browser profile | JSON OK in the working capture | 15+ | `startIndex` / `size` | selected |
| Oversized web GraphQL | First request with `size=200`, no guaranteed HTML warmup | 429 in Apify run | 0 | failed before pagination | rejected |
| App-like okhttp headers | Mobile app style against web GraphQL | Not selected | unknown | unknown | rejected because web persisted queries expect browser context/cookies |

Mitigation implemented in `src/main.js`: cap first GraphQL review pages to moderate batches, warm the homepage and canonical property page before GraphQL calls, send the warmup cookie explicitly, disable generated headers where exact impit browser profiles are set, rotate the `duaid` and discard the entire impit `CookieJar` after 429, and use longer 429 cooldowns before retrying. Normal successful requests remain sequential with the documented short delay; the actor only slows down heavily after a real 429.

## Request Pattern Audit (August 25, 2026)

The working request order is:

1. `GET https://www.expedia.com/` with no referrer and navigation headers.
2. `GET` to the canonical hotel detail page with the homepage as `referer`, the same current browser profile, and the homepage cookie explicitly carried forward.
3. Sequential `POST https://www.expedia.com/graphql` calls with the detail-page `client-info`, `x-page-id`, `device-user-agent-id`, `x-enable-apq`, `x-shopping-product-line: lodging`, same-origin `origin`/`referer`, fetch `sec-fetch-*` headers, and the warm session cookie.

The GraphQL payload uses `device.type: DESKTOP`, the discovered persisted-query hashes, and Expedia's `startIndex`/`size` or overlay `pageIndex`/`size` pagination. The actor does not mix iOS Safari or Android/OkHttp headers with this web request flow, does not send a manually chosen `User-Agent` or `accept-encoding`, and does not run concurrent requests against one session. A 429 or wildcard challenge causes bounded backoff plus a fresh proxy/profile/session; challenge cookies are discarded. A proxy tunnel/403 exhaustion gets a bounded two-attempt direct fallback using fresh desktop sessions, and a fully blocked run fails with a clear status rather than silently claiming successful empty extraction.

The actor now streams newly discovered reviews in page-sized dataset batches instead of waiting for the full run. Review IDs are deduplicated in memory, and later property/overlay responses still merge for collection and coverage decisions. Because Apify datasets are append-only, a review is written once at its first valid snapshot rather than duplicated when a later response contains the same ID.

## Residential Proxy Warmup Review (July 22, 2026)

| Candidate | Header profile | Status/body | Fields | Pagination | Decision |
|---|---|---:|---:|---|---|
| Homepage + reviews dialog only | Current Chrome/Firefox navigation warmup | Intermittent 429 challenge on Apify residential sessions | 0 when challenged | no | rejected as the only warmup target |
| Homepage + plain hotel detail, then reviews dialog fallback | Current Chrome/Firefox navigation warmup | More resilient because a stable hotel detail page can validate the session before review data calls | 15+ | yes | selected |
| Challenge cookies after 429 | Any profile | `wildcard-challenge-handler` session | 0 | no | rejected and discarded immediately |

Implementation notes:
- A 429 warmup response with `wildcard-challenge-handler` is treated as a poisoned session. Its cookies are not reused.
- Residential proxy runs rotate bounded proxy sessions before data requests. Direct sessions fail fast with a proxy recommendation.
- Residential proxy exhaustion is reported as a failed run, not a successful run with an empty dataset.
- Normal logs intentionally avoid response bodies, endpoint details, app headers, cookies, and device IDs.
- The confirmed working warmup profiles are the documented current Chrome/Firefox impersonations (`chrome142`, `chrome136`, `chrome131`, `firefox144`, `firefox135`, `firefox133`). The tested `ios18` profile is rejected because iOS Safari from non-iOS proxy IPs receives a wildcard challenge; mobile/app headers are not used for this desktop GraphQL flow.
- Every logical session rotation now also discards the impit client and its `CookieJar`, so a challenged identity cannot be reused with a new `duaid` or proxy URL.
- Proxy warmup exhaustion gets a bounded two-attempt direct-session fallback; if it also fails, the actor reports blocking instead of returning a false empty success.
- `impit`/`hyper_util` transport failures such as `tls handshake eof`, `UnexpectedEof`, connection resets, and proxy timeouts are treated as transient transport failures, not as permanent GraphQL or input failures. They rotate the session and proxy within the same bounded recovery budget. After the observed eight-attempt exhaustion, the proxy warmup budget is now twelve attempts with six documented-valid profiles; normal successful runs are unaffected.
