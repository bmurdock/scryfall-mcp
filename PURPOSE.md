# Purpose

This server gives AI assistants access to Scryfall’s Magic: The Gathering data and a local copy of the Comprehensive Rules through the Model Context Protocol (MCP).

## Why use structured tools?

Language models can give incorrect Oracle text, prices, legality and set details. The [tools](TOOLS.md) let assistants look up these facts, translate deckbuilding requests into Scryfall queries and explain where recommendations depend on estimates.

## Priorities

- Ground answers in Scryfall data and the bundled rules.
- Respect Scryfall’s rate limits, caching expectations and attribution requirements.
- Validate inputs, handle errors predictably and bound resource usage.
- Help players discover, compare and choose cards for their decks.
- Keep tool contracts understandable for contributors and client integrators.
