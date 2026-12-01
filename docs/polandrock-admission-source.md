# Pol’and’Rock: independent admission-only observation

Depends on the explicit `free` domain/DB/UI model in PR #515. Does not migrate or configure any production source.

Reviewed endpoint: `https://newsroom.polandrockfestival.pl/` (ordinary anonymous GET). This is a separate admission source, **not** a transport fallback for `https://polandrockfestival.pl/`: homepage HTTP403 remains failure, and lineup freshness remains independently unresolved when that fetch fails.

An explicitly configured `polandrock` / `html_fallback` source at the exact newsroom root reads only the visible `div.pr-boiler-plate` paragraphs. It requires the festival-level “Festiwal jest darmowy i niebiletowany.” policy and exactly one future-tense current-edition date sentence. Archived edition dates coexist in the same paragraph; they do not become current dates. A new year is parsed dynamically but must match the configured edition. Missing/ambiguous policy, paid-policy contradictions, impossible dates, hidden/script-only content, changed markup and identity redirects fail closed. No inferred prices, inventory, lineup, completeness or camping/VIP purchase URL.

The canonical publisher binds source identity, edition, normalized candidate, timestamps and durable field/value evidence. Missing/tampered evidence or source changes reject atomically; stale ticket changes roll back. Existing artist fields are omitted, never cleared; no playlist/provider work is requested. Free admission retains the model’s truthful official-info CTA and emits no paid-ticket sale notification.

On 22 November 2026, an ordinary GET returned HTTP 200 and verified free, unticketed admission
for the 33rd edition (29–31 July 2027). This is source evidence, not proof of catalogue publication.
Use the [guarded registration plan](ingestion-persistence.md#register-an-official-organizer-guidance-source)
with `--kind=admission` to configure the newsroom separately. Do not replace the roster source.
After native ingestion and protected publication, verify the current edition is marked free in the
catalogue and its MusicEvent has `isAccessibleForFree: true` without a synthetic ticket offer.

Tests: minimal contact-free markup fixture, guarded extraction/transport tests, and catalog publication DB chain including public readback, no-op/replay, missing/source/time/value/edition/source-stripping drift, and stale-write rollback.
