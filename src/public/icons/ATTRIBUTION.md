# Provider and tool icons

These icons identify their respective providers and tools. Their inclusion does not imply endorsement. Brand names and trademarks remain the property of their owners.

## selfh.st/icons

Source collection: https://selfh.st/icons/

Operator-selected OpenRouter label icons use this same collection and license.
Their source is `https://cdn.jsdelivr.net/gh/selfhst/icons@main/svg/<slug>.svg`.
The server validates and caches them using the same modifications described below.

Collection license: [Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/), as published in the [selfh.st/icons license](https://github.com/selfhst/icons/blob/main/LICENSE). Individual marks remain the property of their respective owners. See https://selfh.st/icons-about/ for the collection's usage notice.

| Local file | Owner / mark | Download source |
| --- | --- | --- |
| `claude.svg` | Anthropic / Claude | https://cdn.jsdelivr.net/gh/selfhst/icons@main/svg/claude.svg |
| `openai.svg` | OpenAI | https://cdn.jsdelivr.net/gh/selfhst/icons@main/svg/openai-light.svg |
| `openrouter.svg` | OpenRouter | https://cdn.jsdelivr.net/gh/selfhst/icons@main/svg/openrouter-light.svg |
| `ollama.svg` | Ollama | https://cdn.jsdelivr.net/gh/selfhst/icons@main/svg/ollama.svg |
| `grok.svg` | xAI / Grok | https://cdn.jsdelivr.net/gh/selfhst/icons@main/svg/grok-light.svg |

## theSVG

Source collection: https://thesvg.org/

The collection advertises free personal and commercial use without required attribution. Brand ownership and trademark restrictions still apply. See the collection's [legal notice](https://thesvg.org/legal) and individual asset pages. This does not assert that third-party trademarks are licensed under the collection website's software license.

| Local file | Owner / mark | Asset page | Download source |
| --- | --- | --- | --- |
| `hermes.svg` | Nous Research / Hermes | https://thesvg.org/icon/nousresearch-hermes | https://thesvg.org/icons/nousresearch-hermes/default.svg |
| `antigravity.svg` | Google / Antigravity | https://thesvg.org/icon/google-antigravity | https://thesvg.org/icons/google-antigravity/default.svg |
| `gemini.svg` | Google / Gemini | https://thesvg.org/icon/google-gemini | https://thesvg.org/icons/google-gemini/default.svg |
| `opencode.svg` | OpenCode | https://thesvg.org/icon/opencode | https://thesvg.org/icons/opencode/default.svg |
| `cursor.svg` | Anysphere / Cursor | https://thesvg.org/icon/cursor | https://thesvg.org/icons/cursor/default.svg |

## models.dev

Source collection: https://models.dev/, whose code is under the [MIT License](https://github.com/anomalyco/models.dev/blob/dev/LICENSE).

The logos of companies that make models, such as DeepSeek and NVIDIA, are in `src/maker-logos.json` by the company's models.dev ID. Each comes from `https://models.dev/logos/labs/<company>.svg`, or from `https://models.dev/logos/<company>.svg` if there is none. The dashboard shows only their shape, filled with the color of the model family. The marks remain the property of their owners.

## Modifications and updates

All bundled and runtime-downloaded SVGs pass through the same static-SVG validation and serialization. Comments and unnecessary namespace declarations are removed. Internal XLink references become SVG `href` attributes. `currentColor` becomes the dashboard's light icon color, `#f0f5f1`. Explicit colors, including multicolor artwork, and implicit SVG black fills are preserved. The OpenAI, OpenRouter, and Grok light variants are used for contrast on the dark dashboard.

The Gemini asset's root `role="img"` attribute is omitted to match the static-SVG allowlist. The enclosing dashboard markup already handles accessibility.

The selfh.st root `data-selfhst` metadata attribute is discarded without changing artwork. The Home Assistant asset from https://cdn.jsdelivr.net/gh/selfhst/icons@main/svg/home-assistant.svg is also included unchanged as a regression fixture in `src/lib/provider-icons.test.ts` under the collection's CC BY 4.0 license.

The server refreshes only these listed sources, at most daily when the dashboard opens. The models.dev logos are checked once a day while the server runs. The same modifications apply to accepted updates. Browser clients never contact the source collections directly.
