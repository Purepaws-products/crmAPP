# Build brief v2: free-first video for the Content Studio

Repo: `Purepaws-products/crmAPP` (Express 5 + React 19 + SQLite, deployed from `main` to Hostinger). This replaces v2 (and v1). New in v3: the free route has two runners, Auto and Manual. Written from a read of the code at commit `83fcff6`. You know the codebase better than this brief does, so follow existing patterns and fix any detail I got wrong.

## Goal and the one rule that shapes everything

Daily social content (Reels, Shorts, ad creatives) for Kochin Jerky Co., with characters (Bull, Cock, Chicken) staying consistent across clips.

**Default to free. Spend money only when the owner explicitly chooses paid, per generation.** Never fall back from free to paid automatically. (The image side auto-falls through providers on quota errors; do not copy that behaviour for video.)

The catch that decides the design: free daily quotas live in consumer web apps (Google Flow, Dreamina and similar). They have no free API, so the server cannot call them. The free route is therefore assisted, with two runners that share one pipeline: **Auto**, where Claude in Chrome on the owner's PC works through a queue the app exposes, and **Manual**, where the owner runs the same sheet himself. Manual is always available and is the fallback whenever Auto fails. The app itself never drives Flow. The paid route is the only one the server calls directly.

## What exists (do not rebuild)

- Brand kit (`BrandKit`, `getBrand` / `saveBrand`, `PUT /api/content/brand`): voice, facts, never_say, quotes, hashtags, look, type_rules, example images.
- Asset library (`content_assets`, kinds `pack | photo | scene | logo | render`, files in `uploads/content`). `POST /assets` accepts only jpeg/png/webp up to 15 MB.
- Image generation (`server/content-images.ts`): Claude writes a shot direction from the brand look rules, then Gemini or OpenAI makes it, with daily caps (`content_image_runs`, `usedToday`). The top-of-file comment already describes the manual route for images: paste the direction into the free app and upload the result.
- Brand review (`reviewPost`), scheduling and Meta publishing.
- Nothing handles video today.

## What the free tiers actually give (reported December 2026; re-check before relying on any of it)

| Provider | Free allowance | Limits that matter |
|---|---|---|
| Google Flow (primary free provider) | 50 credits per day for any adult Google account in a supported country. Omni Flash 1.2: 1 credit per second at 360p, 3 per second at 720p, up to 10 s per clip. Veo 3.1 Lite: 10 credits per clip of 4, 6 or 8 s at 720p. | Credits do not roll over. The daily refresh is reported to start from the first generation, so treat it as a rolling 24 hours, not midnight. Free video is paused at peak times, reported as 2 to 5 PM UTC, which is 7:30 to 10:30 PM IST. No upscaling or extending on free. Invisible SynthID on all output; a visible watermark is a setting that some regions get automatically. |
| Dreamina (Seedance) | 120 credits per day for US accounts; other regions vary. Seedance 2.0 only. Seedance 2.5 is not free. | Free downloads are watermarked and its terms describe private, non-commercial use. |
| Kling | Reports conflict: a small daily allowance, or only occasional login credits. | Watermarked, low resolution, and not for commercial use on the free plan. |

What 50 Flow credits buy per day, assuming no retries: about five Veo 3.1 Lite clips of up to 8 s (roughly 40 s of video), or about 16 s of 720p Omni, or 50 s of 360p Omni drafts. Realistic output is one good Reel a day.

**Commercial use is the open risk.** Most free tiers forbid it. Google says it does not claim ownership of Flow output and that its own terms govern use, but nobody has confirmed the position for brand posts on free accounts. The owner should read Google's current terms before relying on free clips for brand content. Phase 1 supports Flow only. Dreamina and Kling can be added later as "test only", marked not cleared for brand use. Do not create extra accounts to multiply a quota.

## Phase 1: characters and video rules in the brand kit

1. Add asset kind `character` to `ASSET_KINDS` in `shared/content.ts`: a `label` (for example "Bull") with several images (front, side, expressions). Use `sku` or a new nullable column, whichever suits `migrateContent`.
2. Add brand kit fields `characters` (one paragraph per character: look, personality, what never changes) and `video_rules` (house motion style, 9:16 default, clip length limits, no generated on-screen text). Update `brandSchema` and `DEFAULT_BRAND`. Existing saved brands must still load, so default both to an empty string.
3. UI: a Characters section with an image upload per character, and boxes for the two fields.
4. Seed suggestions the owner can edit, not hard-coded: his earlier ads use a claymation, Aardman-style look, with Bull and Cock as the main pair.
5. When generating character reference sheets with the image generator, use the owner's standing rule: high-quality, high-definition isolated graphic on a plain white background.

## Phase 2: the free daily workflow

Tables:

- `content_free_ledger`: provider, model, resolution, seconds, credits_spent, run_id, created_at, note. A manual "adjust" entry type covers failed generations the provider may or may not have charged.
- `content_video_runs`: id, provider, tier (`free | paid`), model, status (`planned | ready | made | failed`), prompt, refs (JSON asset ids), duration_s, resolution, aspect, credits (free) or est_cost_usd and actual_cost_usd (paid), asset_id, post_id, created_at, finished_at.

Credit costs live in one constants table in `shared/content.ts` (for example Omni 720p = 3 per second, Omni 360p = 1 per second, Veo Lite = 10 per clip) so they can be updated in one place when Google changes them.

Features:

1. **Daily planner.** The owner picks an idea and the characters. Claude writes a storyboard (see Phase 4's direction prompt) and the planner fits it to the credits left today, choosing the cheapest model that suits each shot. Prefer Veo 3.1 Lite for plain shots (10 credits for up to 8 s) and spend Omni credits only where its strengths matter (speech, in-video text, editing by chat). Show: "Free today: 38 of 50 credits left, refreshes around 9:40 AM IST."
2. **Draft cheap, finish once.** Test prompts at 360p Omni (1 credit per second) and make the final at 720p. Free cannot upscale, so the final has to be generated at its final resolution.
3. **Time-of-day guard.** Warn when the plan falls in the reported peak window (7:30 to 10:30 PM IST) and suggest morning generation.
4. **Run sheet.** One printable or copyable sheet per shot: provider, model, resolution, seconds, the full standalone prompt, the exact reference images to attach (character sheets, pack photo), and a suggested file name. Write it so an agent driving Flow in Chrome can follow it step by step without guessing.
5. **Upload back.** Extend the upload route to accept `video/mp4` (and webm), with a larger limit. Check the body-size limit Hostinger's proxy actually allows and report it. The upload form takes the run id so it records source `manual` and decrements the ledger by the credits the run planned. Store width, height and duration.
6. **Ledger screen.** Today's free credits used and left, with a manual adjust for failed or retried generations.

### Two runners, one pipeline (Auto and Manual)

Every free shot is a run with the same run sheet, ledger and upload path. The only difference is who performs it.

1. **Toggle.** A simple switch per day or per shot: "Run with Claude (Auto)" or "I'll do it myself (Manual)". Add a "Do it manually instead" button on any run that is queued, running or failed, so the owner can switch at any moment without losing the sheet.
2. **Status flow.** `planned` to `queued` (Auto) to `running` to `made`. Any failure moves the run to `needs_manual` with the sheet one click away. Store a failure reason: Flow interface changed, peak-hour pause, daily credits used up, safety refusal, login expired, or timed out.
3. **What Auto is.** The app exposes a queue. It does not drive the browser. A server-side headless browser is out: Hostinger is the wrong place for it, Google sign-in resists bots, and it risks the owner's Google account. Build `GET /videos/queue` (queued runs in order, behind the owner's normal sign-in) and `POST /videos/:id/claim`, `/done` and `/fail` (with a reason). Claude in Chrome on the owner's PC opens the app where the owner is already signed in, opens Flow in his signed-in Chrome, performs each sheet, downloads the clip, uploads it through the app's own upload form, and marks the run done or failed. The app never holds Google credentials or an API token for this. The owner handles sign-ins, CAPTCHAs and download approvals.
4. **References for the runner.** Each run lists its reference images with short-lived token URLs (same pattern as the render tokens, expiring in 24 hours) so an agent can fetch them, plus a "Download references" zip for the manual route.
5. **Run sheet format.** Numbered steps, controls named by their visible labels (not CSS ids), the exact model, resolution and seconds, the full standalone prompt, reference file names, and the expected output file name. It must work for a person and for an agent.
6. **Timeouts.** A run queued but not picked up within a set time (default 6 hours, a setting) or a running run silent for 30 minutes flips to `needs_manual`, and the dashboard shows it.
7. **Auto health.** Three Auto failures in a row show a banner ("Auto looks broken, use Manual") and switch the default runner to Manual until the owner turns Auto back on. Count failures by reason so a peak-hour pause does not look like a broken runner.
8. **Ledger.** Both runners decrement the planned credits when a run reaches `made`. Failed or retried generations use the manual adjust entry.
9. **Not now.** Do not build a local unattended runner script (for example Playwright on the owner's PC). If he later wants unattended runs, treat it as a separate decision: it is fragile when Flow's interface changes, and Google's terms on automated use are unchecked.

## Phase 3: paid generation (opt-in per generation)

Create `server/content-video.ts`, modelled on `content-images.ts`. Providers: `gemini` (Gemini Omni) and `fal` (Kling, Seedance). Env keys in Hostinger only, never committed (the repo is public): reuse `GEMINI_API_KEY`, add `FAL_KEY`. A provider without a key shows as "not set up".

- UI: each shot has "Free (run sheet)" and "Paid" side by side. Paid shows the provider, resolution, seconds and estimated cost, and needs a confirming click. When the free quota is spent, offer "Switch this shot to paid?" and never switch silently.
- Routes under the existing authenticated router: `POST /videos/estimate`, `POST /videos/make` (returns the run id at once), `GET /videos/:id`, `GET /videos`.
- Jobs are asynchronous. Hostinger restarts the Node process on every deploy, so store the provider job id in `content_video_runs` and resume polling every `running` row on boot. Never hold an HTTP request open while a clip renders.
- On completion, download the MP4 immediately (provider links expire) into `uploads/content`, create an asset of kind `video`, and retry the download a few times before marking the run failed.
- Daily USD spend cap per provider, enforced on `make`, editable in settings. Failed runs the provider did not charge do not count.
- Draft then finish where supported: Omni can render a low-resolution draft and upscale, and fal's Seedance 2.5 has a draft mode that returns a 480p preview that can be completed later.

Provider facts as reported in December 2026. Re-check each against the live provider page before coding:

| Model | Route | Price per second | Notes |
|---|---|---|---|
| Gemini Omni 1.2 Flash | Gemini API, paid tier only | about $0.07 at 720p, $0.023 at 360p, $0.104 at 1080p | 3 to 15 s, native audio, reference images, model id reported as `gemini-omni-1.2-flash` |
| Kling 4.0 | fal | about $0.157 at 720p | longer single takes |
| Seedance 2.5 | fal | about $0.22 at 480p, $0.47 at 720p, $1.16 at 1080p | strongest character consistency, most expensive |

## Phase 4: brand-safe direction, review and publishing

1. Video direction prompt (a sibling of `DIRECTION_SYSTEM`): input is the idea, the characters, the SKU and the target length. Output is a storyboard of shots, each within the chosen model's clip limit, each with a complete standalone prompt. Every shot restates the character descriptions and house style, because models do not remember earlier shots.
2. Attach the character reference images to every shot of that character, and the real pack photo when the product appears.
3. Never ask a model to render label text, logos, prices or claims. Add those in post. Models garble text.
4. Spoken dialogue and captions must pass the existing `never_say` and claims checks before a shot can be made.
5. Extend the brand check to a video post using its prompt, captions and a poster frame. If frame extraction needs ffmpeg and Hostinger does not have it, skip frame review and say so in the UI. Do not add a heavy dependency without asking.
6. Attach videos to posts alongside images, and let a post be a Reel or Short. Instagram Reels publishing through the Graph API needs a public video URL, which a token-based public file route like the one used for renders can serve. Check the current Meta Graph API docs for Reels requirements before building. YouTube Shorts stays a manual upload for now.

## Constraints

- Keys only in Hostinger environment variables. Nothing secret in the repo, logs or client bundle.
- Follow existing patterns: Zod schemas, `HttpError`, `parse()`, injected `fetchImpl` for tests, types in `shared/`, hooks in `src/content-api.ts`.
- New routes sit under the existing authenticated router. The only public video route is the token one for publishing.
- Check the Hostinger disk quota and whether `backup.ts` should include videos. Add a retention rule for rejected drafts (for example delete after 14 days).
- Mobile-friendly UI, like the rest of the app.
- Tests: ledger arithmetic, planner fitting to remaining credits, no silent switch to paid, cap enforcement, job resume after restart, failed download. `npm run check` must pass.
- Record decisions and status in `PROGRESS.md`.

## Acceptance checks

- With no keys set, the owner can plan a Reel, get a run sheet, upload the finished clip, and see the free ledger drop by the right number of credits, on either runner.
- Switching a queued or failed Auto run to Manual keeps the same sheet and ledger entry. Nothing is lost or double counted.
- A run that Auto cannot finish ends in `needs_manual` with a reason, and three failures in a row turn Auto off by default.
- A shot that does not fit today's credits is flagged, with the choices of waiting, shortening, or choosing paid.
- Choosing paid always shows an estimate and needs a click. Nothing paid ever runs by itself.
- Restarting the server mid-render does not lose a paid job.
- A manually uploaded clip appears in the library next to API-made ones and can be attached to a post.

## Decide with the owner before building

- Whether he has read Google's terms for commercial use of Flow output and is comfortable relying on them.
- Default daily USD cap for paid.
- Whether Auto (Claude in Chrome) is switched on by default. It only works while his PC is on, Chrome is open and the extension is signed in, and only when he asks Claude to run the queue. I have not checked whether Google's terms allow automated browser use of Flow.
- The queue timeout (default 6 hours) and how many failures in a row turn Auto off (default 3).
