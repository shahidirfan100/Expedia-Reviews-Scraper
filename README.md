# Expedia Reviews Scraper

Extract guest reviews from Expedia hotel pages and turn them into clean, structured datasets for research, monitoring, and reporting. This Expedia reviews extractor collects ratings, review text, stay dates, traveler details, sentiment labels, guest photos, and management responses when Expedia provides them.

Use it to gather hotel review data from a single Expedia listing page without manual copying, screenshots, or spreadsheet cleanup. The actor is built for hospitality teams, travel researchers, reputation analysts, and data teams that need reliable review information in export-ready formats.

---

## Features

- **Single hotel review collection** - Scrape reviews from one Expedia hotel listing page per run.
- **Structured review records** - Collect review text, ratings, dates, traveler context, and hotel metadata.
- **Flexible result limits** - Set the maximum number of reviews and review pages to process.
- **Review sorting options** - Choose Expedia default order, most relevant, most recent, highest rating, or lowest rating.
- **Clean output** - Empty values are omitted so each dataset item stays concise.
- **Duplicate handling** - Repeated reviews are merged during the run.
- **Proxy-ready input** - Use Apify Proxy or custom proxy settings when your workload needs it.

---

## Use Cases

### Hotel Reputation Monitoring
Track what guests say about a specific hotel over time. Use review text, ratings, sentiment labels, and management responses to identify recurring service issues and strengths.

### Hospitality Market Research
Collect Expedia hotel review data for property-level research. Compare traveler feedback, guest satisfaction, and common themes across repeated runs or selected properties.

### Guest Experience Analysis
Turn unstructured review content into a dataset that analysts can filter, group, and tag. This helps teams understand cleanliness, staff service, amenities, location, and other guest experience signals.

### Competitor Review Tracking
Monitor public guest feedback for hotels in the same market. Export Expedia review data into your reporting tools to compare review volume, rating trends, and response behavior.

### Travel Data Workflows
Feed review datasets into dashboards, spreadsheets, databases, or internal systems. The output is suitable for enrichment, categorization, and recurring business reports.

---

## Input Parameters

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `startUrl` | String | No | Example Expedia hotel URL | Expedia hotel listing page. Hotel-Information URLs are recommended. |
| `hotelId` | String | No | Empty | Expedia hotel ID. Use this when you don't want to provide a full URL. |
| `results_wanted` | Integer | No | `20` | Maximum number of review records to save. |
| `max_pages` | Integer | No | `8` | Maximum number of review pages to request for the selected hotel. |
| `review_sort` | String | No | `none` | Review order. Options: `none`, `most_relevant`, `most_recent`, `highest_rating`, `lowest_rating`. |
| `proxyConfiguration` | Object | No | `{ "useApifyProxy": false }` | Proxy settings. Disabled by default; enable when needed. |

At least one of `startUrl` or `hotelId` should identify the hotel. If both are provided and they do not match, the actor uses `hotelId`.

---

## Output Data

Each dataset item may contain:

| Field | Type | Description |
|-------|------|-------------|
| `hotel_id` | String | Expedia hotel identifier. |
| `hotel_name` | String | Hotel name. |
| `review_id` | String | Unique review identifier when available. |
| `rating` | Number | Guest rating value. |
| `title` | String | Review headline. |
| `review_text` | String | Main review body. |
| `published_date` | String | Date the review was published. |
| `stay_date` | String | Month or date of the guest stay. |
| `traveler_type` | String | Traveler category, such as family, couple, or business traveler. |
| `traveler_name` | String | Reviewer display name. |
| `traveler_location` | String | Reviewer location when shown. |
| `language` | String | Review language or locale. |
| `helpful_votes` | Number | Helpful vote count when available. |
| `review_sentiments` | Array | Review theme labels and sentiment highlights. |
| `guest_photos` | Array | Guest photo URLs when included with the review. |
| `management_response_title` | String | Heading for the property response. |
| `response_text` | String | Management response text. |
| `property_url` | String | Expedia hotel page used for the run. |
| `source_url` | String | Source URL recorded for traceability. |
| `scraped_at` | String | Timestamp when the record was collected. |

---

## Usage Examples

### Basic Hotel Review Extraction

Collect 20 reviews from an Expedia hotel URL:

```json
{
    "startUrl": "https://www.expedia.com/London-Hotels-London-Heathrow-Marriott-Hotel.h438504.Hotel-Information",
    "results_wanted": 20
}
```

### Collect More Reviews

Increase the review count and page limit for a deeper dataset:

```json
{
    "startUrl": "https://www.expedia.com/London-Hotels-London-Heathrow-Marriott-Hotel.h438504.Hotel-Information",
    "results_wanted": 100,
    "max_pages": 10
}
```

### Sort by Most Recent

Collect newer Expedia guest reviews first:

```json
{
    "startUrl": "https://www.expedia.com/London-Hotels-London-Heathrow-Marriott-Hotel.h438504.Hotel-Information",
    "review_sort": "most_recent",
    "results_wanted": 50
}
```

### Use a Hotel ID Only

Run the actor with an Expedia hotel ID:

```json
{
    "hotelId": "438504",
    "results_wanted": 25,
    "review_sort": "highest_rating"
}
```

### Proxy Configuration

Enable Apify Proxy for harder or repeated workloads:

```json
{
    "startUrl": "https://www.expedia.com/London-Hotels-London-Heathrow-Marriott-Hotel.h438504.Hotel-Information",
    "results_wanted": 100,
    "proxyConfiguration": {
        "useApifyProxy": true
    }
}
```

---

## Sample Output

```json
{
    "hotel_id": "438504",
    "hotel_name": "London Heathrow Marriott Hotel",
    "review_id": "6a53be57ba249f2d22dfa6de",
    "rating": 10,
    "review_text": "Very good hotel and friendly staff excellent breakfast enjoyed our stay",
    "published_date": "2026-07-12",
    "stay_date": "2026-06",
    "traveler_name": "Afreen",
    "language": "en_CA",
    "review_sentiments": [
        "Liked: cleanliness, staff & service, amenities, property conditions & facilities"
    ],
    "management_response_title": "Response from Ansh on Jul 18, 2026",
    "response_text": "Dear Afreen, Thank you for your wonderful review! We're delighted to hear you enjoyed your stay.",
    "property_url": "https://www.expedia.com/London-Hotels-London-Heathrow-Marriott-Hotel.h438504.Hotel-Information",
    "scraped_at": "2026-07-22T13:00:11.692Z"
}
```

---

## Tips for Best Results

### Use Direct Hotel URLs

- Choose Expedia hotel listing pages that show public guest reviews.
- Prefer URLs containing a hotel ID, such as `.h438504`.
- Test one property with `results_wanted` set to `20` before larger runs.

### Pick the Right Sort Order

- Use `none` to follow Expedia's default review ordering.
- Use `most_recent` for monitoring current guest feedback.
- Use `highest_rating` or `lowest_rating` for quality analysis.

### Tune Collection Limits

- Increase `results_wanted` when you need more review records.
- Increase `max_pages` when the property has many reviews.
- Keep limits moderate for quick tests and raise them for production runs.

### Handle Missing Fields

- Not every Expedia review includes the same metadata.
- Some reviews may not include traveler location, guest photos, or management responses.
- Empty values are skipped to keep the dataset easy to process.

---

## Integrations

Connect your Expedia review data with:

- **Google Sheets** - Review and filter guest feedback in spreadsheets.
- **Airtable** - Build searchable hotel review databases.
- **Slack** - Send run alerts and review summaries to teams.
- **Webhooks** - Trigger custom pipelines after each actor run.
- **Make** - Create automated reporting workflows.
- **Zapier** - Move review data into business tools.

### Export Formats

- **JSON** - For developers, data pipelines, and automation.
- **CSV** - For spreadsheet analysis and sharing.
- **Excel** - For business reporting.
- **XML** - For systems that require XML exports.

---

## Frequently Asked Questions

### Can I scrape reviews from any Expedia hotel page?

Yes, you can scrape public reviews from Expedia hotel pages that include visible guest review data. Use a direct hotel listing URL or provide the Expedia hotel ID.

### How many reviews can I collect?

You can set the target count with `results_wanted`. The final number depends on how many reviews are available for the property and how many pages you allow with `max_pages`.

### Can I collect the newest reviews first?

Yes, set `review_sort` to `most_recent` to collect newer reviews first when Expedia supports that ordering for the property.

### Why are some fields missing from my output?

Some fields are missing because Expedia does not provide every detail for every review. The actor omits empty fields instead of filling the dataset with blank values.

### Can I run this actor for multiple hotels?

Yes, run the actor once per hotel URL or hotel ID. For larger workflows, schedule multiple runs or trigger them through the Apify API.

### Do I need proxies?

No, proxies are disabled by default and small local runs may work without them. For repeated runs, cloud runs, or larger collection jobs, proxy configuration can improve reliability.

### What formats can I export?

You can export results from Apify datasets as JSON, CSV, Excel, XML, RSS, and HTML. JSON and CSV are the most common formats for analysis.

---

## Support

For issues, custom fields, or feature requests, contact support through the Apify Console.

### Resources

- [Apify Documentation](https://docs.apify.com/)
- [Apify API Reference](https://docs.apify.com/api/v2)
- [Apify Scheduling](https://docs.apify.com/platform/schedules)

---

## Legal Notice

This actor is designed for legitimate data collection, research, and analysis. Users are responsible for complying with Expedia's terms of service, privacy rules, and applicable laws. Use collected data responsibly and avoid excessive request volumes.
