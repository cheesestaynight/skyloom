# Gemini Omni (Veo replacement) — adapter notes

Source: https://ai.google.dev/gemini-api/docs/omni, read on 2026-10-17. Duration + model re-checked 2026-11-28.
**Still not run against the live API with a real key.**

## Confirmed by the official page
- `POST https://generativelanguage.googleapis.com/v1beta/interactions`, body `{ "model": "gemini-omni-1.2-flash", "input": "<prompt>" }`.
  The page's own REST examples also use the `x-goog-api-key` header, which is what we send (not `?key=`).
- `response_format`: `{ "type": "video", "aspect_ratio": "9:16" | "16:9", "resolution": "360p" | "720p" | "1080p" | "4k", "duration": "3s"–"15s", "delivery": "uri" }`.
  Only 9:16 and 16:9 are documented (the app refuses 1:1 for Omni). 1080p and 4k are upscaled. Default is landscape 720p.
- **Duration is a parameter now.** Set `duration` in `response_format` to any whole second from 3 to 15 (e.g. `"15s"`); unset, the model defaults to 10 s; over 15 s returns an invalid-argument error. The adapter always sends the batch's `durationSec` (validated to 3–15 s up front, so a bad length is refused before anything is spent), and `response_format` keys from `extraBody` merge into the default format instead of replacing it. (First/last-frame interpolation and per-turn video extension cap at 10 s — the adapter does neither, so N/A.)
- Model: `gemini-omni-1.2-flash` is current. `gemini-omni-1.1-flash` remains available during a 4-week transition window; from **3 Dec 2026** all 1.1 requests auto-route to 1.2 with no code change, billed at the lower 1.2 rates. The app defaults to 1.2.
- Response (REST): `steps[]` → item `{ "type": "model_output", "content": [{ "type": "video", "mime_type": "video/mp4", "data": "<base64>" }] }`, `status: "completed"`.
- Inline base64 is limited to about 4 MB; for larger videos use `delivery: "uri"`. The response then carries
  `uri: "https://generativelanguage.googleapis.com/v1beta/files/<id>:download?alt=media"`; poll `GET /v1beta/files/<id>` until `state` is `ACTIVE`
  (`FAILED` = give up), then download. The adapter does this, sending the key on both calls and only to the configured host.
- Google recommends `background:false, store:false, stream:false` for synchronous generation; the adapter sends them. (`store:false` means the clip can't be edited in a later turn; we never do.)
- Not supported: system instructions, temperature, top_p, negative prompts (put negatives in the prompt). All output carries SynthID.

## Not on that page (so not hard-coded)
- Price. The user enters the rate from Google's pricing page (no built-in Omni price); the app prices by the requested seconds, or by `fixedSeconds` when set.
- Rate limits for this model.

## Veo
The Veo 3.1 preview models are listed on Google's deprecations page for shutdown on 22 Oct 2026 (replacement `gemini-omni-1.2-flash`; 1.1 auto-routes to 1.2 from 3 Dec 2026).
No Veo adapter is planned.
