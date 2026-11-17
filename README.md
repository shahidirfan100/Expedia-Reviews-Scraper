## What does Expedia Reviews Scraper do?

Expedia Reviews Scraper collects guest reviews from Expedia hotel pages and turns them into clean, structured datasets for research, monitoring, and reporting. Provide an Expedia hotel URL or hotel ID, set your preferred review count and sort order, and the actor returns review text, ratings, stay dates, traveler details, sentiment labels, guest photos, and management responses when Expedia publishes them.

Use it to gather hotel review data from a single Expedia listing without manual copying, screenshots, or spreadsheet cleanup. The actor is built for hospitality teams, travel researchers, reputation analysts, and data teams that need reliable review information in export-ready formats.

## Why use Expedia Reviews Scraper?

- **Reliable dataset creation** - Collect structured Expedia hotel review data without manual copy-paste or repetitive page visits.
- **Automation-ready output** - Export results to JSON, CSV, Excel, XML, or connect through Apify integrations.
- **Use-case fit** - Supports reputation monitoring, hospitality market research, guest experience analysis, competitor review tracking, and travel data workflows.
- **Flexible control** - Set the number of reviews, page limits, and sort order per run.

## What data can you extract from Expedia?

| Field | Type | Description |
|-------|------|-------------|
| `hotel_id` | String | Expedia hotel identifier |
| `hotel_name` | String | Hotel name |
| `review_id` | String | Unique review identifier when available |
| `rating` | Number | Guest rating value |
| `title` | String | Review headline when Expedia publishes one |
| `review_text` | String | Main review body |
| `published_date` | String | Date the review was published |
| `stay_date` | String | Month or date of the guest stay |
| `traveler_type` | String | Traveler category such as family, couple, or business traveler, when shown |
| `traveler_name` | String | Reviewer display name |
| `traveler_location` | String | Reviewer location when shown |
| `language` | String | Review language or locale |
| `helpful_votes` | Number | Helpful vote count when available |
| `review_sentiments` | Array | Review theme labels and sentiment highlights |
| `guest_photos` | Array | Guest photo URLs when included with the review |
| `management_response_title` | String | Heading for the property response |
| `response_text` | String | Management response text |
| `property_url` | String | Expedia hotel page used for the run |
| `source_url` | String | Source URL recorded for traceability |
| `scraped_at` | String | Timestamp when the record was collected |

## How to use Expedia Reviews Scraper

1. Open the actor on Apify Store.
2. Enter an Expedia hotel URL or hotel ID.
3. Set the maximum number of reviews and optional sort order.
4. Run the actor.
5. Download the dataset or connect it to your workflow.

## Input Parameters

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `startUrl` | String | No | Example Expedia hotel URL | Expedia hotel listing page. Hotel-Information URLs are recommended. Ignored when `hotelId` is provided. |
| `hotelId` | String | No | Empty | Expedia hotel ID. Use this when you don't want to provide a full URL. |
| `results_wanted` | Integer | No | `20` | Maximum number of review records to save |
| `max_pages` | Integer | No | `8` | Maximum number of review pages to request for the selected hotel |
| `review_sort` | String | No | `none` | Review order. Options: `none`, `most_relevant`, `most_recent`, `highest_rating`, `lowest_rating`. |
| `proxyConfiguration` | Object | No | Apify proxy with residential group | Proxy settings for reliable runs |

At least one of `startUrl` or `hotelId` should identify the hotel. If both are provided and they do not match, the actor uses `hotelId`.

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

Run the actor with an Expedia hotel ID instead of a full URL:

```json
{
    "hotelId": "438504",
    "results_wanted": 25,
    "review_sort": "highest_rating"
}
```

### Proxy Configuration

Enable Apify proxy for repeated or larger workloads:

```json
{
    "startUrl": "https://www.expedia.com/London-Hotels-London-Heathrow-Marriott-Hotel.h438504.Hotel-Information",
    "results_wanted": 100,
    "proxyConfiguration": {
        "useApifyProxy": true
    }
}
```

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

## Frequently Asked Questions

### Can I scrape reviews from any Expedia hotel page?

Yes. You can collect public reviews from Expedia hotel pages that include visible guest review data. Use a direct hotel listing URL or provide the Expedia hotel ID.

### How many reviews can I collect?

You can set the target count with `results_wanted`. The final number depends on how many reviews are available for the property and how many pages you allow with `max_pages`.

### Can I collect the newest reviews first?

Yes. Set `review_sort` to `most_recent` to collect newer reviews first when Expedia supports that ordering for the property.

### Why are some fields missing from my output?

Some fields are missing because Expedia does not provide every detail for every review. The actor omits empty fields instead of filling the dataset with blank values.

### Can I run this actor for multiple hotels?

Yes. Run the actor once per hotel URL or hotel ID. For larger workflows, schedule multiple runs or trigger them through the Apify API.

### Do I need proxies?

A residential Apify Proxy is configured by default for reliable cloud runs. You can switch to no proxy or provide your own proxy URLs in the proxy configuration field. Small runs may work without a proxy, but repeated runs and larger collection jobs are more reliable with residential proxies.

### What formats can I export?

You can export results from Apify datasets as JSON, CSV, Excel, XML, RSS, and HTML. JSON and CSV are the most common formats for analysis.

### Is it legal to scrape Expedia reviews?

Scraping public web data can be legal, but you are responsible for complying with applicable laws, website terms, and privacy rules.

## Related Actors

- [Booking.com Reviews Scraper](https://apify.com/shahidirfan/booking-reviews-scraper) - Collect hotel reviews from Booking.com
- [Booking.com Scraper](https://apify.com/shahidirfan/booking-com-scraper) - Extract hotel listings and pricing from Booking.com
- [Trip.com Hotel Reviews Scraper](https://apify.com/shahidirfan/trip-com-hotel-reviews-scraper) - Gather guest reviews from Trip.com hotel pages

## Support

For issues, custom fields, or feature requests, use the Issues tab on the actor page or contact the developer through Apify.

## Legal Notice

This actor is designed for legitimate data collection, research, and analysis. Users are responsible for complying with Expedia's terms of service, privacy rules, and applicable laws. Use collected data responsibly and avoid excessive request volumes.
