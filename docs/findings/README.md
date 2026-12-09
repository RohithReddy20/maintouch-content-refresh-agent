# What the December 4 crawl found

The agent scanned 97 blog posts among 207 public pages on maintouch.com. It flagged **40 posts** that describe a Maintouch offer the pricing page did not substantiate. Each row in the CSV contains the crawl date, article URL, types of offer language detected, one matched value, a passage from that article, and the pricing reference. [Browse the 40 rows](offer-copy.csv)

## One example a reader can check

The Profound comparison directs readers to `maintouch.com/free` for a year of tracking 35 prompts. On December 9, that address redirected to the pricing page. The pricing FAQ described a five-day Analytics & Visibility trial, with the plan starting at $149 per month. A reader following the article would need to ask how to claim the year it describes. The pricing owner can confirm whether the offer is still available or the articles need updating. [Profound comparison](https://maintouch.com/blogs/profound-aeo-vs-alternatives) · [Offer URL](https://maintouch.com/free) · [Pricing and FAQ](https://maintouch.com/pricing)

## How the count was made

The detector compares offer language in each post with the pricing page and verified pricing facts. It uses the surrounding sentence, section, or comparison-table column to identify whose offer the passage describes. It skips questions, negations and offers attributed to competitors. Of the 97 posts, 45 contained potentially conflicting language before attribution. The 40 remaining rows are distinct URLs flagged for review. Only the Profound example above was rechecked on December 9. [Detection code](../../apps/api/src/health/site-findings.ts) · [Evaluation notes](../../evals/report.md)

| Wording flagged | Posts |
|---|---:|
| Free tier or free plan | 34 |
| Free for a stated period | 38 |
| Free usage quota | 38 |

A post can appear in several categories. The total counts each URL once.

## What the refresh agent could safely change

Across two evaluation rounds on five pages, only two pages passed all checks in each round. The checks caught all 65 deliberately inserted errors in each round. For example, the first verifier accepted a new percentage because the same number appeared on an unrelated page. That failure led to a narrower check against the page being edited, its cited sources and verified brand facts. The inbox lets an editor inspect those sources before approving an edit. [Evaluation report and failure examples](../../evals/report.md)

The AI visibility experiment recorded zero Maintouch mentions in 48 answers across eight questions, two engines and three samples each. Web search was disabled. That result describes this set of answers. Search Console traffic in the demo is simulated, so the project makes no claim about actual search traffic, conversion losses or ranking changes. [Metrics](../../evals/metrics.json)
