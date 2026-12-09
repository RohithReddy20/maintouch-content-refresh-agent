# Phase 1: what we are designing

The filled-in brief, written before any visual decision.

## The brief, filled in

- **What it is:** the review desk for Maintouch's content refresh agent. The agent picks pages on maintouch.com that are
  losing search traffic or missing from AI answers, and proposes small, section-level edits ("hunks"). Every new claim
  in an edit is checked against facts taken from the site itself. Deterministic checks and an LLM judge gate each
  edit. A person approves, edits or rejects each one, then publishes to a git mirror (GitHub PR) or a signed webhook,
  and can roll back. Rejections teach the agent new brand rules.
- **Who uses it:** a content or SEO lead at a B2B SaaS company with no full-time SEO team, plus the Maintouch operator
  who looks after the account. They want to ship refreshes that move traffic without ever publishing a false claim
  about their own product, and to spend minutes, not hours, doing it.
- **What's wrong today:**
  - The look is generic: a cream canvas, a serif display face and hairline-everything. It reads as a templated
    "editorial" kit, not as a Maintouch product.
  - In the inbox, the decision sits below the fold. Metadata, a score and four signal bars come before the edits.
  - Numbers are unlabeled ("0.31"), so the reviewer has to learn the system to read the queue.
  - On a phone, the queue and the review squeeze side by side, the nav scrolls sideways and actions are cut off.
- **Constraints:**
  - Stack: Vite, Svelte 5 runes and TypeScript.
  - All five views and every flow stay: review, edit, reject with reason, bulk approve, publish, rollback, rules, AEO,
    evals and ops.
  - Real API data only, no fixtures.
  - Every `data-testid` in `docs/m3-contracts.md` stays, so the 15 Playwright tests keep passing.
  - The seeded maintouch.com workspace is never mutated.
- **Source material:**
  - <https://maintouch.com/>
  - `README.md`, `docs/product-spec.md`, `docs/m2-api.md` and `docs/m3-contracts.md`
  - the current UI

## Maintouch's brand, as measured on maintouch.com (2026-12-04)

| Element | Value |
|---|---|
| Canvas | `#F6F6F6` neutral grey (not cream) |
| Surfaces | white, with 1px `#E5E5E5` borders |
| Ink | `#0A0A0A`; secondary text `#737373` |
| Brand accent | `#FF6600` orange: solid hero, primary buttons, the active step marker |
| Success | `oklch(0.627 0.194 149)` green, a small check next to each engine that mentions the brand |
| Radii | 1–3px, so nearly square |
| UI type | Switzer (Fontshare) |
| Display type | Perfectly Nineties: a tight, high-contrast serif set at −2.5% tracking (commercial font) |
| Small numbered markers | VCR OSD Mono, a pixel monospace |
| Signature graphics | orange pixel dithering (halftone squares) and pixel-art agent mascots |

**Copy tone.** Plain and outcome-first: "Review all your agents' work in one inbox", "Everything they do lands in one
inbox, ranked by what it's worth", "Open an item to see why it matters, then approve or dismiss it."

**Where this app sits.** This desk is the Action Hub for one agent, content updates, from Maintouch's platform section
3. It should look like it could ship inside app.maintouch.com.

## What the user must understand or do first, per screen

1. **Inbox, the primary screen.**
   - How many refreshes are waiting, and which one is worth doing first.
   - For the open one, in order:
     - what page this is and why the agent touched it, in one line;
     - what changed (the edits);
     - whether every claim is true;
     - what blocks approval, if anything;
     - then approve, edit or reject each edit, and publish.
2. **Brand & rules.**
   - What the agent believes about the brand: facts, locked copy and banned claims.
   - The rules your rejections proposed, waiting to be accepted.
   - Site-level problems the agent will not fix on its own.
3. **AEO & priorities.**
   - Where the brand is missing from AI answers.
   - Which pages to refresh next, and why.
4. **Runs & reliability.** Is the machine healthy? What ran, what failed, and what it cost.
5. **Evals.** Does the agent meet the quality bar? This is the proof: negative controls held, rounds improved,
   regression cases.

## Structural rule

Each screen answers "what is this, why does it matter, what do I do" before any detail. In the inbox, the first
screenful of a run is the edits and their verdicts. Why-this-page and the signals sit one step down, on demand.
