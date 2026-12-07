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

## Profile & Resilience Hardening (October 5, 2026)

### impit version and browser-profile validation

- The runtime dependency is `impit` pinned to exactly `0.14.9`, the current release at the time of measurement. The pin is exact so a build cannot move to an unmeasured fingerprint.
- Every profile the actor uses is validated at startup by constructing it against the installed impit build. A profile the installed version no longer supports is skipped with a debug log instead of crashing the run.
- Rotation order, tested first: `okhttp4`, `okhttp5`, `okhttp3`, `ios18`. If none construct, the actor falls back to the generic `chrome` profile.
- Measured on 2026-12-07 with residential Apify Proxy, two trials per profile, homepage plus the hotel page for 438504:

| Profile | impit 0.14.9 | impit 0.14.5 |
|---|---|---|
| chrome | 0/2 (429 Too Many Requests) | 2/2 |
| chrome142 | 0/2 (429) | 2/2 |
| chrome136 | 0/2 (429) | 1/2, one Bot or Not challenge |
| chrome131 | 0/2 (Bot or Not) | 2/2 |
| chrome124 | 0/2 (429) | 2/2 |
| firefox144 | 0/2 (Bot or Not) | 0/2 |
| firefox135 | 0/2 (Bot or Not) | 1/2, hotel page returned 429 |
| firefox133 | 0/2 (Bot or Not) | 0/2 |
| okhttp4 | 2/2 | 2/2 |
| okhttp5 | 2/2 | not measured |
| okhttp3 | 1/2, one hotel-page 429 | not measured |
| ios18 | 2/2 | not measured |

0.14.9 blocks every desktop Chrome and Firefox impersonation. The mobile profiles pass on both the homepage and the hotel page. Firefox passed at most once in six trials on 0.14.5, so it is gone from the rotation. The full actor flow then ran three times on 0.14.9 with `okhttp4` and returned 5 reviews each time in 15 to 27 seconds, so the mobile fingerprint also works for the GraphQL review calls, not only for the page warmup.

The mobile TLS fingerprint is paired with the desktop request headers this GraphQL flow needs. That pairing is measured as working, not assumed. If Expedia starts correlating them, the fallbacks are all mobile too, and the next option to measure is a request header set that matches the fingerprint.

### Failure hardening

- Search-mode isolation: runtime input applies only genuine schema `default` values, never `prefill` examples. A supplied `hotelId` is authoritative, so the schema's default `startUrl` cannot leak into an ID-only run and point the request at the wrong property page. This removes a production failure where a prefilled example URL was canonicalized with the caller's `hotelId`.
- Data-request blocking: `403`, `429`, `590`, a wildcard-challenge marker on any status (including `200`), and transient transport failures now trigger bounded session/profile/proxy rotation with a fresh warmup. Exhausting the budget throws an expected-blocking error, so a blocked run fails instead of reporting success with an empty dataset.
- Response-body reads: a reset or timeout while reading a response body is classified as a transient transport failure and retried instead of being treated as a permanent empty non-JSON response.
- Verified locally after the change: a `startUrl` run returned 20 reviews, and a `hotelId`-only run for a different property resolved `https://www.expedia.com/Hotel-Information.h6538480.Hotel-Information` with no prefilled-URL bleed and returned matching reviews.

### Persisted-query hash limitation (diagnosed)
The persisted-query `sha256Hash` values for `PropertyReviewsQuery` and `PWAReviewsSortingAndFiltersRevampQuery` are not present in the served property-page HTML. A warmed fetch of the hotel detail page was searched for the two hashes, `sha256Hash`, `persistedQuery`, and both operation names; none were found. The hashes live in Expedia's JavaScript bundles, so the actor cannot rediscover them from a warmup response without speculative bundle parsing. If Expedia rotates an operation hash, the GraphQL call returns an error code that the actor logs clearly; the hash constants in `src/main.js` must then be refreshed from a live browser network capture. This is the only known request-pattern change that cannot be auto-healed without bundling a browser.

## Property Page Identity Validation (December 4, 2026)

Expedia answers a hotel URL that does not exist with **HTTP 200 and the generic hotel listing page**, and its review API still returns reviews for the requested ID. The actor previously trusted the status code, so an invalid ID produced a green run whose records belonged to no real property.

| Signal | Valid hotel 438504 | Invalid hotel 999999999 |
|---|---|---|
| Detail status | 200 | 200 |
| `x-page-id` | `page.Hotels.Infosite.Information.Dateless,H,30` | `page.Hotels,H,10` |
| Canonical link | `.../London-Heathrow-Marriott-Hotel.h438504.Hotel-Information` | `https://www.expedia.com/Hotels` |
| Page title | Hotel name | `Hotels, Accommodation & Cheap Hotel Deals` |
| `propertyInfo.id` | `438504` | `999999999` (echoes the request) |
| `reviewInfo.summary.totalCount` | 1523 | 932 |
| Reviews returned | Real guest reviews | Unrelated spam reviews |

`propertyInfo.id` echoes whatever was requested, so it cannot validate the response. The **page canonical** is the reliable signal: it carries the served property ID. The actor now requires the warmup detail page canonical to contain the requested `.h<hotelId>` and fails with a clear input error when it does not. When no canonical link is present the check is skipped rather than guessing.

## Warmup Time Budget (December 4, 2026)

The warmup budget was counted in attempts only (`PROXY_WARMUP_ATTEMPTS = 12`). Each attempt issues two navigation requests plus a backoff, so a fully blocked proxy run could spend well over ten minutes before reporting anything, which outlasts the Apify Store health-test window.

The budget is now also bounded by wall-clock time:

| Bound | Value | Applies to |
|---|---|---|
| `WARMUP_DEADLINE_MS` | 150 s | Initial session acquisition |
| `WARMUP_ROTATION_DEADLINE_MS` | 60 s | Mid-run session rotation after a data-request failure |
| `WARMUP_REQUEST_TIMEOUT_MS` | 20 s | Each warmup navigation |
| `WARMUP_MAX_SLEEP_MS` | 10 s | Any single warmup backoff, including `Retry-After` |

A `Retry-After` header is honored but capped, and the loop stops as soon as the remaining budget cannot cover another attempt. The attempt count stays as the upper bound, so fast networks still use more attempts than slow ones.

## Empty-Run Outcome (December 4, 2026)

A run that collected nothing used to exit green with an empty dataset, which hid blocking and response-format changes from the operator. The final decision is now:

| Condition | Outcome |
|---|---|
| A blocking error was recorded | Fail with that error |
| No property review response was ever usable | Fail: review summary could not be read |
| Property reports more than zero reviews, none extracted | Fail: response format may have changed |
| Property reports zero reviews | Succeed with an empty dataset (genuine no-review property) |

A blocked run without proxy also fails now instead of exiting green.

## Cloud Verification Matrix (December 4, 2026)

Build 1.0.5, account `just_martin`, actor `XNuCck0ibxtEQUvd5`, residential Apify Proxy.

| Case | Input | Status | Items | Duration |
|---|---|---|---:|---:|
| Store health-test equivalent | `{}` (schema defaults) | SUCCEEDED | 20 | 15 s |
| Small result set | `results_wanted: 5, max_pages: 1` | SUCCEEDED | 5 | 29 s |
| Larger result set | `results_wanted: 50` | SUCCEEDED | 50 | 18 s |
| Pagination depth | `results_wanted: 100` | SUCCEEDED | 100 | 68 s |
| Sort by newest | `review_sort: most_recent, results_wanted: 20` | SUCCEEDED | 20 | 44 s |
| Sort by lowest rating | `review_sort: lowest_rating, results_wanted: 20` | SUCCEEDED | 20 | 36 s |
| ID-only search mode | `hotelId: 438504, results_wanted: 15` | SUCCEEDED | 15 | 40 s |
| Invalid ID guard | `hotelId: 999999999` | FAILED | 0 | 15 s |

Content checks on the exported datasets: 20 unique review IDs per sorted run, no record missing `review_id`, `review_text`, or `rating`. `most_recent` output was published-date descending (2026-12-01, 2026-11-15, 2026-11-07, 2026-10-31, 2026-10-30). `lowest_rating` output was rating ascending (all leading records rated 2). Default order is intentionally unsorted.

## Cloud Re-check After the Profile Change (December 7, 2026)

Build 1.0.6, actor `XNuCck0ibxtEQUvd5`, residential Apify Proxy.

| Case | Status | Items | Warmups | Duration |
|---|---|---:|---:|---:|
| `{}` (schema defaults) | SUCCEEDED | 20 | 1 | 19 s |
| `review_sort: most_recent`, 20 | SUCCEEDED | 20 | 1 | 33 s |
| `review_sort: lowest_rating`, 20 | SUCCEEDED | 20 | 1 | 46 s |
| `results_wanted: 50` | SUCCEEDED | 50 | 1 | 24 s |
| `hotelId: 999999999` | FAILED | 0 | 0 | 16 s |

Every successful run used one warmup. The sorted runs applied `NEWEST_TO_OLDEST` and `LOWEST_TO_HIGHEST_RATED`; the exported records were published-date descending and rating ascending, 20 unique review IDs each.

## Failure Log

### 2026-12-07: desktop impit profiles all blocked, mobile profiles pass

| | |
|---|---|
| Symptom | After moving to impit 0.14.9 the actor failed every warmup: 12 attempts, then "Expedia blocked the request after 12 warmup attempts". |
| Cause | 0.14.9 blocks every desktop Chrome and Firefox impersonation Expedia serves: chrome, chrome142, chrome136, chrome124 return a 246-byte 429, chrome131 and all three Firefox profiles return the Bot or Not challenge. Only the mobile fingerprints return 200. The rotation had been built from Chrome and Firefox profiles, so each run spent its budget on profiles that cannot pass. Firefox was already near-useless on 0.14.5 (1 success in 6 trials). |
| Fix | Rotation is now okhttp4, okhttp5, okhttp3, ios18, in tested-first order. impit stays pinned to the exact tested release. |
| Verification | Profile matrix in the section above. Full actor runs on 0.14.9 with okhttp4: 3/3 returned 5 reviews in 15 to 27 s. Six more local runs covered default, most_recent, lowest_rating and 50 results, all succeeded in 16 to 45 s. |

### 2026-12-04: sorted runs burned six sessions on a deterministic GraphQL error

| | |
|---|---|
| Symptom | `review_sort: most_recent` took 173 s and `lowest_rating` 176 s while unsorted runs took 15 to 29 s. The run log showed six warmups for a single sort run. |
| Cause | The overlay query `PWAReviewsSortingAndFiltersRevampQuery` rejects the supplied `sortBy` selection with `Exception while fetching data (/productReviewDetails)`. That error carries no HTTP status, and `isRetryableStatus(undefined)` returned `true`, so a permanent contract error was treated as a transport failure: three page sizes, two session attempts, each rotation paying a full warmup. |
| Fix | GraphQL contract errors are flagged `isGraphqlError`, keep the page-size fallback, and never rotate the session. The overlay path then falls back to property pagination immediately. |
| Verification | Same cloud build path after the fix: `most_recent` 44 s, `lowest_rating` 36 s, one warmup each, still 20 records with correct ordering. |

### 2026-12-04: invalid hotel ID produced a green run with foreign reviews

| | |
|---|---|
| Symptom | `hotelId: 999999999` finished `Succeeded` with 5 records, `hotel_name` "Hotels, Accommodation & Cheap Hotel Deals", and review text unrelated to any property ("hello", "t", a `${jndi:ldap://...}` probe string). |
| Cause | A hotel URL that does not exist returns HTTP 200 with the generic listing page (`x-page-id: page.Hotels,H,10`, canonical `/Hotels`). The warmup accepted it, and the review API returned reviews for the requested ID, including a `propertyInfo.id` that echoed the request. |
| Fix | The warmup detail page must have a canonical link containing the requested `.h<hotelId>`. A page that resolves anywhere else fails with an input error before any data request. |
| Verification | `hotelId: 999999999` now fails in 36 s with zero dataset records; the valid 438504 run still saves 5 records in 18 s. |

### 2026-12-04: warmup retry budget could outlast the run window

| | |
|---|---|
| Symptom | Blocked proxy sessions spent many minutes in warmup: 12 attempts, each with two navigations and a backoff, plus an uncapped `Retry-After` wait. |
| Cause | The retry budget was bounded only by attempt count, not by time. |
| Fix | Added a 150 s warmup deadline, a 60 s mid-run rotation deadline, 20 s warmup request timeouts, and a 10 s cap on any single warmup backoff. |
| Verification | `tests/limits.test.mjs` covers deadline and sleep clamping; a blocked direct run now fails inside the budget instead of running long. |

### 2026-12-04: blocked and empty runs exited green

| | |
|---|---|
| Symptom | A run that extracted nothing reported `Succeeded` with an empty dataset, including blocked direct sessions and a failed property query. |
| Cause | The empty branch only re-threw a stored blocking error; every other empty outcome called `Actor.exit()`. `shouldFailActor` was also false for direct sessions. |
| Fix | Empty runs now fail when no property response was usable or when Expedia reports reviews that could not be extracted. A genuinely review-less property still succeeds. Blocked runs always fail. |
| Verification | Direct run without proxy fails with the proxy recommendation; the review-less path is the only remaining green-empty outcome. |

### 2026-11-17: impit version drift caused a full anti-bot block

| | |
|---|---|
| Symptom | Every warmup attempt returned 429. The chrome profile received a 246-byte page titled "Too Many Requests" ("Provisioned request rate has been exceeded") with no `x-page-id`; the firefox profile received the 113 KB wildcard challenge page. Direct, datacenter, and residential exits in US/GB/DE/CA/AU all failed. A real Chrome browser was shown the DataDome "Bot or Not" captcha. |
| Cause | The Dockerfile ran `npm install` against `"impit": "^0.14.5"`, which resolved the newer `0.14.9`. Its chrome fingerprint is rejected by Expedia's edge. No code changed; the dependency range did. |
| Proof | Same code, same residential proxy pool, same minute: `impit 0.14.5` chrome returned HTTP 200 (`x-page-id: Homepage,U,10`); `impit 0.14.9` chrome returned the 246-byte 429. Firefox fails on both versions. |
| Fix | `impit` pinned to exactly `0.14.5`, `package-lock.json` committed, Dockerfile switched to `npm ci`. |
| Verification | Local run saved 5 reviews (1512 available for hotel 438504). Cloud run `2gP7lCNfHy8VsYEzt` on build 1.0.1 succeeded with 20 unique reviews. |

Chrome profiles remain the only working family; firefox profiles stay in the rotation as a fallback but are currently rejected by Expedia. Superseded 2026-12-07: with impit 0.14.9 every desktop profile is rejected and the actor now uses the measured mobile profile set. If a future run starts failing after a dependency or image change, check the installed impit version first.
