# Phase 45 — Launch polish: every page, every flow

Asked by the owner on 2026-12-22: align and polish every page of the admin console, the customer
dashboard and the calling console (keeping the AWS-style consoles), and make the flows robust enough
to launch.

## How it was checked

A separate local database (`saas_ui_check`, fresh migrations + seed + realistic data) behind its own API
(port 4100, mail and scheduler off) and the **production build**. A script opened every page signed in,
on desktop (dark) and phone (light), and measured: where the title starts, page width, sideways
overflow, failed requests, console errors. A second script did what people do: add a trained answer and
test it, ask the playground, create an API key, raise a ticket, add a team member, create a bot, save
settings, add a website, run a calling test call, mark a call, build a campaign, add a lead note, change a
price, reply to a ticket, add staff, save site configuration, approve calling.

## What was wrong, and what changed

| Found | Fix |
| --- | --- |
| Titles started at six different places; 18 pages had no margin at all | The console layout gives every page its container; pages no longer set their own |
| One broken page blanked the whole app; a deploy left open tabs on a white screen | Error boundaries around the page area and the app; a page file replaced by a deploy reloads once |
| Every page load swapped the whole console for a spinner | Page loading happens inside the layout; the sidebar stays |
| `/auth/refresh` shared the sign-in limit, keyed IP + typed name: everyone behind one office address shared 20 per 15 minutes, then all were signed out for 15 minutes | Own limits: 120 per session, 3,000 per address (`refreshLimiter`, `refreshIpLimiter`) |
| Live notifications never connected (no token on the stream) and never reconnected after a close | Token sent on every connect; a closed stream reconnects with back-off |
| `CardBody className="p-0"` never removed the padding; tables sat indented | Flush bodies really are flush; table edges line up with card headings |
| Charts grew to half a screen with huge letters on wide monitors; rainbow bars with no meaning | Shapes stretch, text does not; one colour; an hourly column chart for the calling dashboard |
| Phone: tables widened the page; header items overlapped; checklist text squeezed; "Book a demo" squashed | Fixed at the shared components |
| "Phone calls — Coming soon" in Integrations although it exists | Links to the calling console |
| "Phase 29 fires it" and similar in staff screens | Removed |
| Refused forms said only "The request payload failed validation." | The first reasons are shown |
| Price boxes kept a stuck "0" while retyped | Can be emptied |
| `/product` showed "Scheduled for Phase 12" | Goes to the features section |
| Breadcrumb said "Details" on account and notification pages | Named |

## Still for the owner before launch

- Privacy, Terms and Refund pages are empty on a new database ("being prepared"): write them in Site
  Configuration.
- Lint errors left in files not part of the app: `public/theme-init.js` (plain browser script) and
  `frontend/tmp/*.mjs`; 74 older ones in backend bot files.
