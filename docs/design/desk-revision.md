# Review desk · 12 December 2026

An editor responsible for a website needs to decide whether a specific change improves an article. First show the page and the change, then the source and risk, then the decision. Someone with a newly connected website needs a way to choose the first page without learning the job queue.

## What transferred from the earlier Claude session

The earlier learning project improved after two separate changes. Reference research gave it a clear visual identity and responsive controls. Explaining the project and the reader’s role before testing them fixed the structure. Here the equivalent is letting an editor understand the proposed change before asking for approval. Leave the learning app’s sounds, characters and scoring behind.

The original [skill research](research-skills.md), [product research](research-products.md) and [visual references](references.md) already cover the refresh tool. This pass uses them with a new check against the working application. It supersedes earlier guidance on square controls, sticky phone bars, long pages and bulk overrides.

## Design decisions

- Use Maintouch’s [Action Hub](https://maintouch.com/) as the visual reference. Keep Gambarino for editorial titles and Switzer for controls. Use a square pixel grid for the brand and counts, graphite headings, white paper, and one orange action. Green means verified. Amber asks for review. Red marks a hard failure.
- The [Linear inbox](https://linear.app/docs/inbox) informs grouping, quick navigation and keeping the queue in view. Use readable article titles and decision counts ahead of technical paths. Show the selected page with a warm edge and tint.
- [GitHub review](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/reviewing-changes-in-pull-requests/reviewing-proposed-changes-in-a-pull-request) informs progress and disclosure. Keep disputed facts visible. Let the reader inspect routine evidence on demand and read the full excerpt.
- Starting work belongs next to the page. Show the page, model use and publication boundary before the request. Keep expensive actions explicitly opt-in.
- Offer separate destinations for AI answers and page priorities, operating health and manual actions, and workspace replays and shared benchmarks. Keep deep links working. Make pending decisions the default on Brand.
- Use 6–12 px radii on controls and panels, a short pressed edge on primary actions and a 160–200 ms entrance for the active paper. No animated queue changes. Respect reduced motion.
- Follow the W3C guidance on [target size](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html) and [visible focus](https://www.w3.org/WAI/WCAG22/Understanding/focus-not-obscured-minimum.html). Place review controls in the document flow on narrow screens. Reserve room for the phone navigation. Verify the queue, changes, page chooser, website setup and secondary views at phone and desktop widths.


## How to check the design

In the earlier session the designer gathered guidance from several skills and product references, checked the actual screens, then used the reader’s feedback to change the order of the experience. Repeat that with a real editorial task. Open a proposed change, identify why the page was selected, find the supporting passage, and decide whether the claim should stand. Try the same path with only the keyboard and on a phone. Then try starting from an empty inbox.

For this pass the screenshots used a local copy of the same website before and after the changes. At 390 × 844, the main scroll area on Brand went from 12,216 to 2,404 pixels. It opens on the pending rules, site problems or profile according to the site’s data. The original phone toolbar overlapped the first review warning. The revised toolbar follows the active edit. On Page priorities the first five ranked pages already had active runs, so the opening filter now shows the selected batch when available. All pages remain accessible through the All filter.

The browser checks covered 320, 390, 900 and 1,440 pixel widths. They exercised source focus, wording comparisons, page search, confirmation and section navigation. Review mutations ran against a disposable workspace. Model execution, publishing and rollback were outside this UI check.
