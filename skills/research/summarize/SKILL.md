---
name: summarize
description: Summarize a link or file (tóm tắt, tổng hợp, TLDR). Use the user's language for the summary and headings, with key points and useful locations.
---

# summarize

Give someone the content without the runtime.

## Workflow

1. **Get the text.** If the input is a URL and the `fetch-content` skill is installed, use its script; otherwise use your web fetch tool or ask for a paste. Keep the metadata.
2. **Read fully**, then write in the requested language, or in the language of the user's message if none is specified. Localize headings as well as prose. For Vietnamese, use this layout:

```markdown
# <title>
**<author> · <platform> · <date> · <duration/length> · <views if notable>**

**Tóm tắt:** Nêu luận điểm chính trong tối đa ba câu.

## Ý chính
Bulleted. Each point = one idea, with [timestamp] or [p.N] so the
reader can jump to it. Preserve the content's own structure (if it
promises "14 ways", list all 14 — compressed, not truncated).

## Trích dẫn
1–3 verbatim quotes that carry the content's voice, with locations.

## Nên đọc/xem nếu
One honest sentence per audience: who gains from the full version,
who is fine with this summary.
```

## Rules

- Use short locations such as a timestamp or page number when useful. When web tools return source IDs, use the supplied citation markers near supported claims as instructed by the chat prompt. The app displays each source once. Leave raw URLs and a separate source list out of the summary.
- Summarize what the content says, not what you think of it (that's the `bullshit-detector` skill — mention it if the content smells hyped, don't perform its job here).
- Numbers, names, and claims must come from the content verbatim — no rounding, no "improving".
- If the content is listicle-shaped, the summary must contain the complete list. Never "...and 9 more ways".
- Scale length to source: a tweet gets 3 lines, a 3-hour podcast gets a full page.
