# aRCADA
### A Regional Cabled Array Data Assistant

---

## Overview

The NSF-funded Ocean Observatories Initiative (OOI) [Regional Cabled Array (RCA)](https://oceanobservatories.org/regional-cabled-array/) has generated a decade of continuous observational data spanning geophysics, geochemistry, biology, and oceanography from seafloor instruments deployed off the Oregon coast. This record documents some of the most dynamic environments on Earth — methane seeps, hydrothermal vents, and an active submarine volcano — all unfolding across an entire tectonic plate.

Yet accessing this data reliably remains a significant barrier to research. While some instruments offer programmatic access through the OOI API, many PI-operated instruments store unprocessed sensor readings on standalone web pages with no metadata or consistent structure. The result: researchers spend more time locating and contextualizing data than analyzing it, and cross-disciplinary integration of data streams is rare.

**aRCADA** is an AI-powered data assistant that enables researchers to access OOI RCA instruments through plain-language queries — no API knowledge required.

---

## What aRCADA Does

aRCADA provides a conversational interface for three interconnected tasks:

### Ask a Question
Ask anything about instruments, sites, or science at Axial Seamount, Hydrate Ridge, the ASHES vent field, the Southern Hydrate Ridge, or the Endurance Array. aRCADA draws on its curated instrument catalog and a library of open-access research papers to answer in context.

### Literature Review
Switch to Literature Review mode and ask about published research on any topic covered by the RCA. aRCADA searches a full-text index of open-access papers and returns relevant citations with per-paper summaries.

### Access Data
Describe what you need in plain language:

> *"Show me bottom pressure and seismic data near Axial Seamount for the two weeks following the 2015 eruption."*

aRCADA will:
1. **Retrieve** matching instruments from its catalog using BM25 full-text search
2. **Identify** the appropriate data source (OOI M2M API, EarthScope FDSN, or a PI web portal)
3. **Show** the matched instruments in the left panel with links to their data pages
4. **Generate** a ready-to-run Python download script tailored to the matched instruments and time range, displayed inline with syntax highlighting, a one-click copy button, and a download link

---

## Instrument Coverage

aRCADA searches across three data sources:

| Source | Instruments | Access |
|--------|-------------|--------|
| **OOI M2M API** | Ocean bottom pressure (BOTPT), CTD profilers, hydrophones, pCO₂ sensors, fluorometers, osmotic fluid samplers, mass spectrometers | `requests` / `requests_futures` |
| **EarthScope FDSN** | Ocean bottom seismometers (OBS) at Axial Seamount and Hydrate Ridge | `obspy` |
| **PI web portals** | Scanning sonar (OVRSRA101), rotary sonar (QNTSRA101), fluid samplers (RASSP), ASHES CTD, Axial Bottom Pressure Array, COVIS vent imaging sonar, DAS (Optasense, DAS24, DAS25) | Direct HTTP |

Sites covered: Axial Seamount, ASHES hydrothermal vent field, Hydrate Ridge / Southern Hydrate Ridge, International District hydrothermal field, Endurance Array.

---

## Architecture

```
┌──────────────────────────────────┐
│  Static Frontend (chat/)         │
│  HTML + CSS + vanilla JS         │
│                                  │
│  • BM25 search (MiniSearch)      │  ←── public/chunks.json
│  • Instrument + paper panels     │      (instrument metadata +
│  • Streaming chat display        │       paper full text)
│  • Inline Python code card       │
└────────────────┬─────────────────┘
                 │ HTTPS (fetch)
┌────────────────▼─────────────────┐
│  Cloudflare Worker (worker/)     │
│                                  │
│  • /chat   — streaming Gemini    │
│  • /welcome — intro message      │
│  • /embed  — text embeddings     │
│  • /plan   — structured JSON     │
└────────────────┬─────────────────┘
                 │ Gemini API
┌────────────────▼─────────────────┐
│  Google Gemini                   │
│  (gemini-2.0-flash-lite with     │
│   automatic model fallback)      │
└──────────────────────────────────┘
```

The RAG index (`public/chunks.json`) is built by a GitHub Actions workflow in `scripts/` that ingests `catalog/instruments.json` and the full-text PDF library. Embeddings are precomputed and stored in `public/embeddings.bin`.

---

## Running Locally

The frontend is a static site — open `chat/index.html` directly in a browser or serve with any static file server. The worker requires a Cloudflare account and a Gemini API key.

```bash
# Serve frontend locally
npx serve .

# Deploy worker (from worker/)
cd worker && npx wrangler deploy
```

Set `GEMINI_API_KEY` as a Cloudflare Worker secret:
```bash
wrangler secret put GEMINI_API_KEY
```

---

## Repository Layout

```
arcada/
├── catalog/
│   ├── instruments.json    # Instrument metadata (IDs, types, sources, URLs)
│   └── pi-pages.json       # PI portal data directories
├── chat/
│   ├── index.html          # Chat UI
│   ├── chat.js             # BM25 retrieval, Gemini streaming, script generation
│   └── chat.css            # Light/dark theme
├── public/
│   ├── chunks.json         # Built RAG index (instruments + paper chunks)
│   ├── embeddings.bin      # Precomputed text embeddings
│   └── search-index.json   # MiniSearch serialized index
├── scripts/
│   └── build_index.py      # Rebuilds chunks.json from catalog + PDFs
└── worker/
    └── src/index.js        # Cloudflare Worker (Gemini proxy)
```

---

*aRCADA is an academic research project developed at the University of Washington.*
