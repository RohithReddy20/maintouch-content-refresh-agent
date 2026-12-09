# Phase 2c: visual references

The table records the visual references used during development. The original reference images are kept locally.

| File | Role | What we take | What we leave |
|---|---|---|---|
| `00a-maintouch-hero.png`, `00b-maintouch-action-hub.png` | **Brand ground truth** | `#F6F6F6` neutral canvas; white surfaces with 1px `#E5E5E5` lines; 2px radii; orange `#FF6600` as the one loud colour; Switzer; a tight high-contrast serif for display; the Action Hub copy tone ("Open an item to see why it matters, then approve or dismiss it"). | The marketing hero's full-bleed orange. An ops tool can't shout on every screen. |
| `01-kravio-saas-customer-interaction-dashboard.jpg` | **Base: app anatomy and surfaces** | A light neutral canvas with white panels on 1px borders and almost no shadow. A left nav with quiet group labels. A breadcrumb header. Tables with 44px rows and a checkbox column. Panels carry their title and controls in one header row. | Rounded 8–12px corners (Maintouch is square), the emoji greeting, and decorative sparklines. |
| `02-clawkit-skills-marketplace-dashboard.jpg` | **Typography in an app context** | A serif used with restraint inside a working UI, only for headings and big numbers ("35,513"), with a clean sans for everything else. Its five-square security meter is the precedent for a status shown as discrete squares rather than a bar. | All-caps buttons ("INSTALL"); we stay in sentence case. |
| `03-spark-pixel-analytics-dashboard.jpg` | **Signature element** | Data drawn as a grid of square pixels, with orange marking the one series that matters and inactive cells as faint squares. This becomes the claim-pixel strip and the AEO pixel matrix (see DESIGN_PLAN.md). | The dark theme, the monospace caps labels and the dense chrome. |
| `04-axient-labs-ai-dashboard.jpg` | **Signature, at small size** | Dot and pixel meters inside small cards: a short run of filled and empty squares reads as a count at a glance, with no chart frame. This sets the scale for pixels in queue rows (6px squares, 2px gaps). | The dark gradients and the glow. |
| `05-energy-overview-monitor.jpg` | **Accent: structural marks** | The small "+" registration marks at panel corners and the compact labelled tags. maintouch.com uses the same corner squares on its sections. We use them on exactly one surface: the active review panel, to mark "this is the thing you're deciding on". | The dithered full-bleed map, the black canvas and the all-caps mono labels. |

## How the roles combine

- **Kravio** sets the frame: structure and density.
- **ClawKit** sets the voice: a serif only where a human reads a headline or a number.
- **Spark Pixel and Axient** set the one memorable thing: verification shown as pixels.
- **Energy Overview** gives that thing a frame.

Everything else stays quiet and on brand.
