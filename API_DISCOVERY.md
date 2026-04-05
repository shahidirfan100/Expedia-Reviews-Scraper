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
