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
- Browser-context interception was selected to capture JSON review payloads from live property page requests while still extracting from structured response data only.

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
Use browser-assisted API interception with Playwright Firefox to access Expedia's GraphQL review payloads, then normalize and save only non-empty fields to dataset records.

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
| Web GraphQL | Warmed browser session with coherent Firefox/Chrome/Safari profile | JSON OK locally | 15+ | `startIndex` / `size` | selected |
| Oversized web GraphQL | First request with `size=200`, no guaranteed HTML warmup | 429 in Apify run | 0 | failed before pagination | rejected |
| App-like okhttp headers | Mobile app style against web GraphQL | Not selected | unknown | unknown | rejected because web persisted queries expect browser context/cookies |

Mitigation implemented in `src/main.js`: cap first GraphQL review pages to moderate batches, warm the property page before GraphQL calls, disable generated headers where exact browser profile headers are set, rotate anonymous `duaid` and cookies after 429, and use longer 429 cooldowns before retrying. Normal successful requests use shorter delays; the actor only slows down heavily after a real 429.

## Residential Proxy Warmup Review (July 22, 2026)

| Candidate | Header profile | Status/body | Fields | Pagination | Decision |
|---|---|---:|---:|---|---|
| Homepage + reviews dialog only | iOS Safari navigation warmup | Intermittent 429 challenge on Apify residential sessions | 0 when challenged | no | rejected as the only warmup target |
| Homepage + plain hotel detail, then reviews dialog fallback | iOS Safari navigation warmup | More resilient because a stable hotel detail page can validate the session before review data calls | 15+ | yes | selected |
| Challenge cookies after 429 | Any profile | `wildcard-challenge-handler` session | 0 | no | rejected and discarded immediately |

Implementation notes:
- A 429 warmup response with `wildcard-challenge-handler` is treated as a poisoned session. Its cookies are not reused.
- Residential proxy runs rotate bounded proxy sessions before data requests. Direct sessions fail fast with a proxy recommendation.
- Residential proxy exhaustion is reported as a failed run, not a successful run with an empty dataset.
- Normal logs intentionally avoid response bodies, endpoint details, app headers, cookies, and device IDs.
- Warmup now rotates labeled iOS Safari variants across fresh sessions: standard iOS headers, Firefox transport with the same iOS headers, cache-control navigation headers, and Firefox transport with cache-control navigation headers.
- `impit` clients are keyed by both proxy URL and transport browser so a fallback profile cannot accidentally reuse the first profile's client.
