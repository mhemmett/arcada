/**
 * aRCADA chat frontend
 * BM25 retrieval, multi-turn conversation, intent classification.
 */

let CONFIG = {};
let CHUNKS = [];
let miniSearch = null;
let paperSearch = null;   // separate index: one document per paper, equal weight
let PAPER_DOCS = [];      // parallel array to paperSearch entries
let WORKER_URL = "";
let INSTRUMENT_CATALOG = [];

// History in Gemini format: [{role:"user"|"model", parts:[{text}]}]
let HISTORY = [];

// ── Mode ──────────────────────────────────────────────────────────────────────
let CURRENT_MODE = "ask"; // "ask" | "literature" | "data"

// ── Rate limiter ──────────────────────────────────────────────────────────────
// All Gemini calls use gemini-2.0-flash-lite: 30 RPM free tier → 2.5s min between calls.
// Timestamp persisted in sessionStorage so page reloads respect the remaining window.
const RL_MS  = 2500;
const RL_KEY = "rl_gemini_last";

// ── Context size cap ──────────────────────────────────────────────────────────
// Hard cap on total context text sent to Gemini. Prevents token bloat that
// exhausts daily quotas; chunks are already ranked by relevance so we drop
// the tail first. ~18k chars ≈ 4–5k tokens, well within flash-lite limits.
const MAX_CONTEXT_CHARS = 18000;

function rlGet() { return parseInt(sessionStorage.getItem(RL_KEY) || "0", 10); }
function rlSet() { sessionStorage.setItem(RL_KEY, String(Date.now())); }

async function throttle() {
  const wait = RL_MS - (Date.now() - rlGet());
  if (wait > 0) {
    setStatus(`Rate limiting — waiting ${(wait / 1000).toFixed(1)}s…`);
    await new Promise(res => setTimeout(res, wait));
    setStatus("");
  }
  rlSet();
}

function trimContext(chunks, maxChars = MAX_CONTEXT_CHARS) {
  let total = 0;
  const out = [];
  for (const c of chunks) {
    const len = (c.text || "").length;
    if (total + len > maxChars) break;
    out.push(c);
    total += len;
  }
  return out;
}

// Prune history to stay within a character budget so it doesn't crowd out context.
// Always keeps the most recent turns; drops oldest pairs first.
const MAX_HISTORY_CHARS = 6000;
function pruneHistory(history) {
  let total = history.reduce((sum, m) => sum + (m.parts?.[0]?.text?.length || 0), 0);
  const pruned = [...history];
  // Remove oldest user+model pairs until under budget (keep at least last 2 entries)
  while (total > MAX_HISTORY_CHARS && pruned.length > 2) {
    const removed = pruned.splice(0, 2);
    total -= removed.reduce((s, m) => s + (m.parts?.[0]?.text?.length || 0), 0);
  }
  return pruned;
}

// Drop BM25 results that score below 20% of the top score — they're noise.
function filterByScore(results) {
  if (!results.length) return results;
  const threshold = results[0].score * 0.2;
  return results.filter(r => r.score >= threshold);
}

// ── Boot ──────────────────────────────────────────────────────────────────────

async function boot() {
  initTheme();
  CONFIG     = await fetch("config.json").then(r => r.json());
  WORKER_URL = CONFIG.workerUrl;
  setStatus("Loading catalog…");
  CHUNKS = await fetch("../public/chunks.json").then(r => r.json());
  setStatus("");

  // Build deduplicated instrument-only catalog for /plan validation
  const REFERENCE_TYPES = new Set(["paper", "site-context"]);
  const seenIds = new Set();
  INSTRUMENT_CATALOG = CHUNKS.filter(c => {
    if (REFERENCE_TYPES.has(c.type)) return false;
    const baseId = c.id.replace(/::.*$/, "");
    if (seenIds.has(baseId)) return false;
    seenIds.add(baseId);
    return true;
  }).map(c => ({ ...c, id: c.id.replace(/::.*$/, "") }));

  // Main instrument index — one entry per chunk (papers excluded for fairness)
  miniSearch = new MiniSearch({
    idField: "miniSearchId",
    fields: ["title", "text", "keywords", "type", "location"],
    storeFields: ["title", "type", "source", "location"],
    searchOptions: { boost: { title: 2, keywords: 1.5 }, fuzzy: 0.2 },
  });
  const seen = new Set();
  const uniqueChunks = CHUNKS.filter(c => {
    if (seen.has(c.id)) return false;
    seen.add(c.id);
    return true;
  });
  miniSearch.addAll(
    uniqueChunks.filter(c => c.type !== "paper").map((c, i) => ({ ...c, miniSearchId: i }))
  );

  // Paper index — one document per paper, text = all chunks concatenated (capped).
  // Every paper gets exactly one vote regardless of PDF vs abstract-only.
  paperSearch = new MiniSearch({
    idField: "paperIdx",
    fields: ["title", "text", "keywords"],
    storeFields: ["title"],
    searchOptions: { boost: { title: 3, keywords: 1.5 }, fuzzy: 0.2 },
  });
  const paperMap = new Map(); // baseId → aggregated doc
  CHUNKS.filter(c => c.type === "paper").forEach(c => {
    const base = c.id.replace(/::chunk\d+$/, "");
    if (!paperMap.has(base)) {
      paperMap.set(base, { ...c, id: base, text: "", _chunkTexts: [] });
    }
    paperMap.get(base)._chunkTexts.push(c.text || "");
  });
  PAPER_DOCS = [...paperMap.values()].map((doc, i) => ({
    ...doc,
    text: doc._chunkTexts.join(" ").slice(0, 3000), // cap at ~600 tokens
    paperIdx: i,
  }));
  paperSearch.addAll(PAPER_DOCS);

  document.getElementById("inputForm").addEventListener("submit", onSubmit);
  document.querySelectorAll(".mode-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      CURRENT_MODE = btn.dataset.mode;
      document.querySelectorAll(".mode-btn").forEach(b => b.classList.toggle("active", b === btn));
      const placeholders = {
        ask:        "e.g. What instruments are at Axial Seamount? What does BOTPT measure?",
        literature: "e.g. What papers have been published on Axial seismicity? Summarize methane seep research.",
        data:       "e.g. Show me seismic and pressure data near Axial Seamount for two weeks after the 2015 eruption",
      };
      document.getElementById("queryInput").placeholder = placeholders[CURRENT_MODE] || "";
    });
  });
  document.querySelectorAll(".example-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      document.getElementById("queryInput").value = btn.dataset.query;
      document.getElementById("queryInput").focus();
    });
  });

  // Show welcome (async, appears while user reads the interface)
  showWelcome();
}

// ── Worker health check ───────────────────────────────────────────────────────

async function probeWorker() {
  try {
    const r = await fetch(WORKER_URL + "/health");
    return r.ok;
  } catch { return false; }
}

// ── Welcome message ───────────────────────────────────────────────────────────

function showWelcome() {
  const text = "Welcome to aRCADA. I can answer questions about RCA instruments and sites, surface relevant published research, or generate a ready-to-run Python script for any data request. Select a mode above and describe what you're looking for.";
  const contentEl = addMessage("assistant", "");
  contentEl.textContent = text;
  HISTORY.push({ role: "user",  parts: [{ text: "Hello!" }] });
  HISTORY.push({ role: "model", parts: [{ text: text }] });
}

// ── Retrieval ─────────────────────────────────────────────────────────────────

function bm25Search(query, k = 10) {
  const raw = miniSearch.search(query).slice(0, k).map(r => ({ idx: r.id, score: r.score }));
  return filterByScore(raw);
}

function paperBm25Search(query, k = 4) {
  return paperSearch.search(query).slice(0, k).map(r => PAPER_DOCS[r.id]);
}


// ── Worker calls ──────────────────────────────────────────────────────────────

async function workerPost(path, body) {
  const r = await fetch(WORKER_URL + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    if (r.status === 429) sessionStorage.setItem(RL_KEY, String(Date.now() + 15000));
    throw new Error(`Worker ${path} returned ${r.status}`);
  }
  return r.json();
}

async function streamChat(query, context, history = []) {
  await throttle();
  return fetch(WORKER_URL + "/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, context, history }),
  });
}

// ── Markdown renderer ─────────────────────────────────────────────────────────

function renderMarkdown(text) {
  if (!text) return "";
  // Escape HTML
  let h = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // Fenced code blocks (must come before inline code)
  h = h.replace(/```[\w]*\n([\s\S]*?)```/g, (_, c) => `<pre><code>${c.trimEnd()}</code></pre>`);
  // Inline code
  h = h.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  // Bold / italic
  h = h.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  h = h.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
  // Headers
  h = h.replace(/^### (.+)$/gm, "<h4>$1</h4>");
  h = h.replace(/^## (.+)$/gm,  "<h3>$1</h3>");
  h = h.replace(/^# (.+)$/gm,   "<h2>$1</h2>");
  // Bullet lists
  h = h.replace(/^[ \t]*[-•*] (.+)$/gm, "<li>$1</li>");
  h = h.replace(/((?:<li>[^\n]*\n?)+)/g, "<ul>$1</ul>");
  // Numbered lists
  h = h.replace(/^\d+\. (.+)$/gm, "<nli>$1</nli>");
  h = h.replace(/((?:<nli>[^\n]*\n?)+)/g, m =>
    "<ol>" + m.replace(/<nli>/g, "<li>").replace(/<\/nli>/g, "</li>") + "</ol>");
  // Paragraphs
  h = h.replace(/\n\n+/g, "</p><p>");
  h = h.replace(/\n/g, "<br>");
  h = `<p>${h}</p>`;
  h = h.replace(/<p>\s*(<(?:pre|ul|ol|h[2-4]))/g, "$1"); // strip wrapping <p> around block elements
  h = h.replace(/(<\/(?:pre|ul|ol|h[2-4])>)\s*<\/p>/g, "$1");
  h = h.replace(/<p>\s*<\/p>/g, "");
  return h;
}

// ── Data plan card ────────────────────────────────────────────────────────────

function renderDataPlan(plan) {
  const sourceLabel = { ooi_api: "OOI M2M API", earthscope: "EarthScope FDSN", pi_html: "PI Portal" };
  const tr = plan.time_range;
  const period = tr ? `${tr.start?.slice(0, 10) ?? "?"} → ${tr.end?.slice(0, 10) ?? "?"}` : "—";
  const sizeEst = estimateDataSize(plan);

  const instrRows = (plan.instruments || []).map(inst =>
    `<div class="script-instr-row">
      <span class="script-instr-name">${inst.name || inst.id}</span>
      <span class="script-instr-source">${sourceLabel[inst.source] || inst.source}</span>
    </div>`
  ).join("");

  const notesHtml = tr?.notes
    ? `<div style="font-size:0.78rem;color:var(--text-muted);margin-bottom:0.5rem;font-style:italic;">${tr.notes}</div>`
    : "";

  return `
    <div class="script-card">
      <div class="script-card-label">Data Pull Script</div>
      ${plan.summary ? `<p class="script-summary">${plan.summary}</p>` : ""}
      ${notesHtml}
      <div class="script-instr-list">${instrRows}</div>
      <div class="script-meta">
        <span><strong>Period</strong> ${period}</span>
        ${sizeEst ? `<span><strong>Est. size</strong> ${sizeEst}</span>` : ""}
      </div>
      <button class="btn-download-script">
        <svg width="13" height="13" viewBox="0 0 13 13" fill="none" aria-hidden="true"><path d="M6.5 1v8M3 7l3.5 3.5L10 7M1 11.5h11" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
        Download Script (.py)
      </button>
    </div>`;
}

// ── Data size estimator ───────────────────────────────────────────────────────
function estimateDataSize(plan) {
  const tr = plan.time_range;
  if (!tr?.start || !tr?.end) return null;
  const duration_s = (new Date(tr.end) - new Date(tr.start)) / 1000;
  if (duration_s <= 0) return null;

  // bytes/sample * channels * format_overhead
  const SIZE_TABLE = {
    seismometer:      { hz: 100,  ch: 3,  bps: 4,  fmt: 1.0 },
    hydrophone:       { hz: 200,  ch: 1,  bps: 4,  fmt: 1.0 },
    pressure:         { hz: 1,    ch: 3,  bps: 8,  fmt: 2.0 },
    ctd:              { hz: 1,    ch: 5,  bps: 8,  fmt: 2.0 },
    pco2:             { hz: 0.5,  ch: 3,  bps: 8,  fmt: 2.0 },
    adcp:             { hz: 1,    ch: 8,  bps: 8,  fmt: 2.0 },
    fluorometer:      { hz: 1,    ch: 3,  bps: 8,  fmt: 2.0 },
    thermistor:       { hz: 1,    ch: 4,  bps: 8,  fmt: 2.0 },
    thermistor_array: { hz: 1,    ch: 24, bps: 8,  fmt: 2.0 },
    dissolved_oxygen: { hz: 1,    ch: 2,  bps: 8,  fmt: 2.0 },
    nitrate:          { hz: 0.1,  ch: 2,  bps: 8,  fmt: 2.0 },
    ph:               { hz: 0.1,  ch: 2,  bps: 8,  fmt: 2.0 },
    velocimeter:      { hz: 1,    ch: 3,  bps: 8,  fmt: 2.0 },
    hpies:            { hz: 1,    ch: 3,  bps: 8,  fmt: 2.0 },
  };

  let total = 0;
  for (const inst of (plan.instruments || [])) {
    const cat = INSTRUMENT_CATALOG.find(c => c.id === inst.id);
    const t   = SIZE_TABLE[inst.type] || { hz: 1, ch: 2, bps: 8, fmt: 2.0 };
    const hz  = cat?.sample_rate_hz || t.hz;
    total += hz * t.ch * t.bps * t.fmt * duration_s;
  }

  if (total < 1024)            return `~${Math.round(total)} B`;
  if (total < 1024 ** 2)       return `~${(total / 1024).toFixed(0)} KB`;
  if (total < 1024 ** 3)       return `~${(total / 1024 ** 2).toFixed(0)} MB`;
  return `~${(total / 1024 ** 3).toFixed(1)} GB`;
}

// ── Python script generator ───────────────────────────────────────────────────

const STREAM_OVERRIDES = {
  PRESTA: ["prest_real_time",          "streamed"],
  PRESTB: ["prest_real_time",          "streamed"],
  BOTPTA: ["botpt_nano_sample",        "streamed"],
  FLORDD: ["flord_d_data_record",      "streamed"],
  FLORTD: ["flort_d_data_record",      "streamed"],
  FLCDRA: ["flcd_r_dcl_instrument",    "recovered_inst"],
  FLNTUA: ["flntu_a_dcl_instrument",   "recovered_inst"],
  CTDPFL: ["ctdpf_optode_sample",      "recovered_inst"],
  VEL3DA: ["vel3d_b_sample",           "recovered_inst"],
  DOSTAD: ["do_stable_sample",         "streamed"],
  VADCPA: ["adcp_velocity_beam",       "streamed"],
  VADCPB: ["adcp_velocity_beam",       "streamed"],
  ADCPTD: ["adcp_velocity_beam",       "streamed"],
  ADCPTE: ["adcp_velocity_beam",       "streamed"],
  ADCPSK: ["adcp_velocity_beam",       "streamed"],
  VEL3DB: ["vel3d_b_sample",           "streamed"],
  VELPTD: ["velpt_velocity_data",      "streamed"],
  THSPHA: ["thsph_a_dcl_instrument",   "streamed"],
  TRHPHA: ["trhph_sample",             "streamed"],
  TMPSFA: ["tmpsf_sample",             "streamed"],
  HYDLFA: ["hydlf_a_dcl_instrument",   "streamed"],
  HYDBBA: ["hydbba_dcl_data",          "streamed"],
};

const STREAM_BY_TYPE = {
  pressure:         ["botpt_nano_sample",         "streamed"],
  ctd:              ["ctdpf_optode_sample",        "streamed"],
  dissolved_oxygen: ["do_stable_sample",           "streamed"],
  ph:               ["phsen_data_record",          "streamed"],
  fluorometer:      ["flort_d_data_record",        "streamed"],
  nitrate:          ["nutnr_a_sample",             "streamed"],
  adcp:             ["adcp_velocity_beam",         "streamed"],
  velocimeter:      ["vel3d_b_sample",             "streamed"],
  pco2:             ["pco2w_a_sami_data_record",   "streamed"],
  hpies:            ["horizontal_electric_field",  "streamed"],
  thermistor_array: ["tmpsf_sample",               "streamed"],
  thermistor:       ["trhph_sample",               "streamed"],
};

const PI_BASE_URLS = {
  "PI-OVRSRA101":    "http://piweb.ooirsn.uw.edu/marum/data/OVRSRA101/",
  "PI-QNTSRA101":    "http://piweb.ooirsn.uw.edu/marum/data/QNTSRA101/",
  "PI-RASSP":        "http://piweb.ooirsn.uw.edu/marum/data/RASSP/",
  "PI-CTDPFA110":    "http://piweb.ooirsn.uw.edu/marum/data/CTDPFA110/",
  "PI-CAMPIA101":    "http://piweb.ooirsn.uw.edu/marum/data/CAMPIA101/",
  "PI-A0ABPA301":    "http://piweb.ooirsn.uw.edu/a0a/data/A0ABPA301_data/",
  "PI-COVIS":        "https://oceanobservatories.org/pi-instrument/cabled-array-vent-imaging-sonar-covis/",
  "PI-DAS-OPTASENSE":"http://piweb.ooirsn.uw.edu/das/data/Optasense/",
  "PI-DAS24":        "http://piweb.ooirsn.uw.edu/das24/data/",
  "PI-DAS25":        "http://piweb.ooirsn.uw.edu/das25/data/",
};

function resolveOOIStream(instId, instType, catEntry) {
  if (catEntry?.stream) {
    const method = (catEntry.node || "").startsWith("DP") ? "recovered_inst" : "streamed";
    return [catEntry.stream, method];
  }
  const parts   = instId.split("-");
  const lastSeg = parts[parts.length - 1] || "";
  const cls     = (lastSeg.match(/^([A-Z][A-Z0-9]{4,5})/) || [])[1] || "";
  if (STREAM_OVERRIDES[cls]) return STREAM_OVERRIDES[cls];
  if (STREAM_BY_TYPE[instType]) return STREAM_BY_TYPE[instType];
  return ["unknown_stream", "streamed"];
}

function pyDate(iso) {
  const d = new Date(iso);
  return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(),
          d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()].join(", ");
}

function generateDataScript(plan) {
  const { summary, time_range, instruments } = plan;
  const start = time_range?.start || "1970-01-01T00:00:00Z";
  const end   = time_range?.end   || "1970-01-02T00:00:00Z";

  const needsObspy    = instruments.some(i => i.source === "earthscope");
  const needsRequests = instruments.some(i => i.source === "ooi_api" || i.source === "pi_html");

  const fns   = [];
  const calls = [];

  for (const inst of instruments) {
    const cat     = INSTRUMENT_CATALOG.find(c => c.id === inst.id) || {};
    const safeId  = inst.id.replace(/[^a-zA-Z0-9]/g, "_").toLowerCase();
    const fnName  = "fetch_" + safeId;

    if (inst.source === "ooi_api") {
      const parts  = inst.id.split("-");
      const site   = parts[0] || "";
      const node   = parts[1] || "";
      const instr  = parts.slice(2).join("-") || "";
      const [stream, method] = resolveOOIStream(inst.id, inst.type, cat);

      fns.push([
        `def ${fnName}():`,
        `    """${inst.name} (${inst.type}) — OOI M2M API"""`,
        `    begin = START.strftime('%Y-%m-%dT%H:%M:%S.000Z')`,
        `    end_dt = END.strftime('%Y-%m-%dT%H:%M:%S.000Z')`,
        `    url = (`,
        `        "https://ooinet.oceanobservatories.org/api/m2m/12576/sensor/inv"`,
        `        f"/${site}/${node}/${instr}/${method}/${stream}"`,
        `        f"?beginDT={begin}&endDT={end_dt}&format=application/json&limit=20000"`,
        `    )`,
        `    auth = (OOI_USERNAME, OOI_TOKEN) if OOI_USERNAME else None`,
        `    r = requests.get(url, auth=auth, timeout=120)`,
        `    r.raise_for_status()`,
        `    data = r.json()`,
        `    out = OUT_DIR / "${safeId}.json"`,
        `    with open(out, "w") as f:`,
        `        json.dump(data, f)`,
        `    print(f"  ${inst.name}: {len(data)} records → {out.name}")`,
        ``,
      ].join("\n"));

    } else if (inst.source === "earthscope") {
      const esId    = inst.id.replace(/^EARTHSCOPE-/, "");
      const esParts = esId.split("-");
      const network = esParts[0] || "OO";
      const station = esParts[1] || esId;
      const channel = inst.type === "hydrophone" ? "HDH,LDH" : "BH*,HH*";

      fns.push([
        `def ${fnName}():`,
        `    """${inst.name} (${inst.type}) — EarthScope FDSN"""`,
        `    client = FDSNClient("IRIS")`,
        `    st = client.get_waveforms(`,
        `        network="${network}", station="${station}",`,
        `        location="*", channel="${channel}",`,
        `        starttime=UTCDateTime(START), endtime=UTCDateTime(END),`,
        `    )`,
        `    st.merge(method=1, fill_value=0)`,
        `    out = OUT_DIR / "${safeId}.mseed"`,
        `    st.write(str(out), format="MSEED")`,
        `    print(f"  ${inst.name}: {len(st)} traces → {out.name}")`,
        ``,
      ].join("\n"));

    } else if (inst.source === "pi_html") {
      const baseUrl = PI_BASE_URLS[inst.id] || "#";
      fns.push([
        `def ${fnName}():`,
        `    """${inst.name} — PI Portal (manual download)`,
        `    Data available at: ${baseUrl}`,
        `    Navigate to the relevant date folder to download files."""`,
        `    print("  ${inst.name}: PI portal — download manually from:")`,
        `    print("    ${baseUrl}")`,
        ``,
      ].join("\n"));
    }

    calls.push(`    ${fnName}()`);
  }

  const instrList = instruments.map(i => `  - ${i.name} (${i.source})`).join("\n");
  const obspyLine = needsObspy    ? "\nfrom obspy.clients.fdsn import Client as FDSNClient\nfrom obspy import UTCDateTime" : "";
  const reqLine   = needsRequests ? "\nimport requests" : "";

  return [
    `"""`,
    `aRCADA Data Pull Script`,
    `Generated: ${new Date().toISOString()}`,
    `Summary:   ${summary || "Data request"}`,
    ``,
    `Time range: ${start.slice(0, 10)} → ${end.slice(0, 10)}`,
    `Instruments:`,
    instrList,
    ``,
    `Requirements:`,
    `  pip install${needsRequests ? " requests" : ""}${needsObspy ? " obspy" : ""}`,
    ``,
    `OOI credentials (if using OOI M2M):`,
    `  export OOI_USERNAME=your_username`,
    `  export OOI_TOKEN=your_api_token`,
    `  Register: https://ooinet.oceanobservatories.org`,
    `"""`,
    ``,
    `import json, os`,
    `from datetime import datetime, timezone`,
    `from pathlib import Path`,
    reqLine,
    obspyLine,
    ``,
    `START        = datetime(${pyDate(start)}, tzinfo=timezone.utc)`,
    `END          = datetime(${pyDate(end)}, tzinfo=timezone.utc)`,
    `OUT_DIR      = Path("./arcada_data")`,
    `OUT_DIR.mkdir(exist_ok=True)`,
    `OOI_USERNAME = os.getenv("OOI_USERNAME", "")`,
    `OOI_TOKEN    = os.getenv("OOI_TOKEN", "")`,
    ``,
    ...fns,
    `if __name__ == "__main__":`,
    `    print(f"Fetching: {START.date()} → {END.date()}")`,
    ...calls,
    `    print(f"\\nDone. Saved to: {OUT_DIR.resolve()}")`,
    ``,
  ].join("\n");
}

function downloadFile(content, filename, mime) {
  const blob = new Blob([content], { type: mime });
  const url  = URL.createObjectURL(blob);
  const a    = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// ── Related papers (after data delivery) ─────────────────────────────────────

function showRelatedPapers(context) {
  const papers = (context || []).filter(c => c.type === "paper").slice(0, 3);
  if (!papers.length) return;

  const items = papers.map(p => {
    const doi     = p.id.replace(/^paper::/, "");
    const doiLink = doi.startsWith("10.")
      ? `<a class="paper-doi-link" href="https://doi.org/${doi}" target="_blank" rel="noopener">doi.org/${doi}</a>`
      : "";
    const byline  = [p.first_author, p.year].filter(Boolean).join(" · ");
    return `
      <div class="related-paper-item">
        <div class="related-paper-title">${p.title}</div>
        <div class="related-paper-byline">${byline}${doiLink ? ` <span class="related-paper-doi">${doiLink}</span>` : ""}</div>
      </div>`;
  }).join("");

  const el = addMessage("assistant", "");
  el.innerHTML = `
    <div class="related-papers-block">
      <div class="related-papers-label">For more context on how similar questions have been addressed with RCA data:</div>
      <div class="related-papers-list">${items}</div>
    </div>`;
}

// ── Script generation ─────────────────────────────────────────────────────────

// OOI M2M stream names and sample rates by instrument class (last alpha chars of sensor code)
const OOI_STREAMS = {
  CTDPFL: { stream: "ctdpf_j_cspp_instrument",       method: "telemetered", hz: 1,     bps: 50  },
  CTDPFA: { stream: "ctdpf_sbe43_sample",             method: "telemetered", hz: 1,     bps: 50  },
  CTDPFB: { stream: "ctdpf_sbe43_sample",             method: "telemetered", hz: 1,     bps: 50  },
  BOTPTA: { stream: "botpt_nano_sample",               method: "streamed",   hz: 1,     bps: 30  },
  PRESTA: { stream: "prest_real_time",                 method: "streamed",   hz: 1,     bps: 30  },
  PRESTB: { stream: "prest_real_time",                 method: "streamed",   hz: 1,     bps: 30  },
  HYDBBA: { stream: "hydbb_noisy_sample",              method: "streamed",   hz: 64000, bps: 2   },
  HYDLFA: { stream: "hydrophone_sample",               method: "streamed",   hz: 200,   bps: 2   },
  NUTNRA: { stream: "nutnr_a_sample",                  method: "telemetered", hz: 0.001, bps: 200 },
  PHSENA: { stream: "phsen_abcdef_metadata",           method: "telemetered", hz: 0.001, bps: 200 },
  PCO2WA: { stream: "pco2w_b_sami_data_record",        method: "telemetered", hz: 0.001, bps: 200 },
  DOSTAD: { stream: "do2_oxy_calphase",                method: "telemetered", hz: 1,     bps: 50  },
  DOFSTA: { stream: "dofst_k_wfp_instrument",          method: "telemetered", hz: 1,     bps: 50  },
  FLORTD: { stream: "flort_sample",                    method: "telemetered", hz: 1,     bps: 50  },
  FLCDRA: { stream: "flcd_a_dcl_instrument",           method: "telemetered", hz: 1,     bps: 50  },
  FLNTUA: { stream: "flntu_sample",                    method: "telemetered", hz: 1,     bps: 50  },
  FLORDD: { stream: "flord_l_wfp_instrument",          method: "telemetered", hz: 1,     bps: 50  },
  VELPTD: { stream: "velpt_ab_dcl_instrument",         method: "telemetered", hz: 1,     bps: 50  },
  VEL3DA: { stream: "vel3d_b_wfp_instrument",          method: "telemetered", hz: 1,     bps: 50  },
  VEL3DB: { stream: "vel3d_b_wfp_instrument",          method: "telemetered", hz: 1,     bps: 50  },
  THSPHA: { stream: "thsph_sample",                   method: "streamed",   hz: 1,     bps: 50  },
  TRHPHA: { stream: "trhph_sample",                   method: "streamed",   hz: 1,     bps: 50  },
  TMPSFA: { stream: "tmpsf_a_dcl_instrument",          method: "streamed",   hz: 1,     bps: 50  },
  HPIESA: { stream: "hpies_b_dcl_instrument",          method: "telemetered", hz: 0.002, bps: 200 },
  ADCPTD: { stream: "adcp_velocity_glider",            method: "telemetered", hz: 0.017, bps: 500 },
  ADCPSK: { stream: "adcp_velocity_glider",            method: "telemetered", hz: 0.017, bps: 500 },
  ADCPTE: { stream: "adcp_velocity_earth",             method: "telemetered", hz: 0.017, bps: 500 },
  VADCPA: { stream: "vadcp_b_dcl_instrument",          method: "telemetered", hz: 0.017, bps: 500 },
  VADCPB: { stream: "vadcp_b_dcl_instrument",          method: "telemetered", hz: 0.017, bps: 500 },
};

// EarthScope channel codes by instrument type
const ES_CHANNELS = {
  seismometer: { channel: "BH?", hz: 25,  bps: 4 },
  tiltmeter:   { channel: "BN?", hz: 1,   bps: 4 },
  hydrophone:  { channel: "BH?", hz: 25,  bps: 4 },
};

function extractDates(query) {
  const q = query || "";
  const months = ['january','february','march','april','may','june','july','august','september','october','november','december'];
  const mshort = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];

  // Named events
  if (/2015.{0,25}eruption|eruption.{0,25}2015/i.test(q))
    return { start: "2015-04-24", end: "2015-05-09", days: 15 };

  // ISO dates: 2021-01-15
  const iso = q.match(/(\d{4}-\d{2}-\d{2})/g);
  if (iso?.length >= 2) {
    const days = Math.round((new Date(iso[1]) - new Date(iso[0])) / 86400000);
    return { start: iso[0], end: iso[1], days };
  }

  // Season + year
  const seasons = { spring: ["03-01","05-31"], summer: ["06-01","08-31"], fall: ["09-01","11-30"], autumn: ["09-01","11-30"], winter: ["12-01","02-28"] };
  for (const [name, [s, e]] of Object.entries(seasons)) {
    const m = q.match(new RegExp(`${name}\\s+(\\d{4})`, 'i'));
    if (m) return { start: `${m[1]}-${s}`, end: `${m[1]}-${e}`, days: 92 };
  }

  // "two weeks", "N weeks/days/months after/following"
  const relMatch = q.match(/(\w+)\s+(week|day|month)s?\s+(?:after|following)/i);
  if (relMatch) {
    const words = { one:1,two:2,three:3,four:4,five:5,six:6,seven:7,eight:8,nine:9,ten:10,two:2 };
    const n = parseInt(relMatch[1]) || words[relMatch[1].toLowerCase()] || 2;
    const unit = relMatch[2].toLowerCase();
    const days = unit === 'day' ? n : unit === 'week' ? n * 7 : n * 30;
    if (/2015.{0,15}eruption|eruption.{0,15}2015/i.test(q))
      return { start: "2015-04-24", end: "2015-05-" + String(24 + days).padStart(2,"0"), days };
    return { start: "START_DATE", end: "END_DATE", days };
  }

  // Month + year: "January 2021" or "Jan–Mar 2021"
  for (let i = 0; i < 12; i++) {
    const pat = new RegExp(`(${months[i]}|${mshort[i]})(?:[^\\w].*?)?\\s*(\\d{4})`, 'i');
    const m = q.match(pat);
    if (m) {
      const yr = m[2], mo = String(i + 1).padStart(2, '0');
      const lastDay = new Date(+yr, i + 1, 0).getDate();
      return { start: `${yr}-${mo}-01`, end: `${yr}-${mo}-${lastDay}`, days: lastDay };
    }
  }

  // "last N days/weeks"
  const last = q.match(/last\s+(\d+)\s+(day|week|month)s?/i);
  if (last) {
    const n = parseInt(last[1]);
    const unit = last[2].toLowerCase();
    const days = unit === 'day' ? n : unit === 'week' ? n * 7 : n * 30;
    const end = new Date(), start = new Date();
    start.setDate(start.getDate() - days);
    return { start: start.toISOString().slice(0,10), end: end.toISOString().slice(0,10), days };
  }

  // Default: last 30 days
  const end = new Date(), start = new Date();
  start.setDate(start.getDate() - 30);
  return { start: start.toISOString().slice(0,10), end: end.toISOString().slice(0,10), days: 30 };
}

function fmtBytes(bytes) {
  if (bytes < 1e6)  return `~${Math.round(bytes / 1e3)} KB`;
  if (bytes < 1e9)  return `~${(bytes / 1e6).toFixed(1)} MB`;
  return `~${(bytes / 1e9).toFixed(2)} GB`;
}

function estimateSize(instruments, days) {
  let totalBytes = 0;
  const seen = new Set();

  for (const c of instruments) {
    const baseId = c.id.replace(/::.*$/, "");
    if (seen.has(baseId)) continue;
    seen.add(baseId);

    if (c.source === "earthscope") {
      const cfg = ES_CHANNELS[c.type] || ES_CHANNELS.seismometer;
      // 3 channels, compressed MiniSEED ~50% of raw
      totalBytes += cfg.hz * cfg.bps * 3 * 86400 * days * 0.5;

    } else if (c.source === "ooi_api") {
      const cls = baseId.split("-").pop().replace(/\d+$/, "");
      const cfg = OOI_STREAMS[cls];
      if (cfg) totalBytes += cfg.hz * cfg.bps * 86400 * days;
      else     totalBytes += 86400 * days * 50; // fallback: 50 bytes/sec

    } else if (c.source === "pi_html") {
      totalBytes += days * 5e6; // rough: 5 MB/day for PI portal data
    }
  }

  return totalBytes;
}

function generateScript(instruments, query) {
  const { start, end, days } = extractDates(query);
  const lines = [];
  const instr = instruments.slice(0, 2);

  const needsObspy = instr.some(c => c.source === "earthscope");
  const needsOoi   = instr.some(c => c.source === "ooi_api");
  const needsPi    = instr.some(c => c.source === "pi_html");

  lines.push(`# aRCADA — auto-generated data pull script`);
  lines.push(`# ${instr.map(c => c.title).join(" | ")}`);
  lines.push(``);
  lines.push(`import os, requests`);
  if (needsObspy) lines.push(`from obspy.clients.fdsn import Client as FDSNClient`);
  if (needsObspy) lines.push(`from obspy import UTCDateTime`);
  if (needsPi)    lines.push(`from bs4 import BeautifulSoup`);
  lines.push(``);
  lines.push(`START = "${start}T00:00:00"`);
  lines.push(`END   = "${end}T23:59:59"`);
  lines.push(``);

  if (needsOoi) {
    lines.push(`OOI_USER  = os.environ["OOI_USERNAME"]`);
    lines.push(`OOI_TOKEN = os.environ["OOI_TOKEN"]`);
    lines.push(`BASE      = "https://ooinet.oceanobservatories.org/api/m2m/12576/sensor/inv"`);
    lines.push(``);
  }

  for (const c of instr) {
    const id = c.id.replace(/::.*$/, "");
    lines.push(`# ── ${c.title} (${c.location || id}) ──`);

    if (c.source === "earthscope") {
      const station = id.replace("EARTHSCOPE-OO-", "");
      const cfg = ES_CHANNELS[c.type] || ES_CHANNELS.seismometer;
      lines.push(`client = FDSNClient("IRIS")`);
      lines.push(`st = client.get_waveforms(`);
      lines.push(`    network="OO", station="${station}", location="*",`);
      lines.push(`    channel="${cfg.channel}",`);
      lines.push(`    starttime=UTCDateTime(START), endtime=UTCDateTime(END)`);
      lines.push(`)`);
      lines.push(`st.write("${station}.mseed", format="MSEED")`);
      lines.push(`print(f"Saved {len(st)} traces — ${station}")`);

    } else if (c.source === "ooi_api") {
      const segs = id.split("-");
      const subsite = segs[0];
      const node    = segs[1];
      const sensor  = segs.slice(2).join("-");
      const cls     = segs[segs.length - 1].replace(/\d+$/, "");
      const info    = OOI_STREAMS[cls] || { stream: "streamed_auto", method: "streamed" };
      lines.push(`url = (BASE`);
      lines.push(`    + f"/${subsite}/${node}/${sensor}"`);
      lines.push(`    + f"/${info.method}/${info.stream}"`);
      lines.push(`    + f"?beginDT={START}&endDT={END}"`);
      lines.push(`)`);
      lines.push(`r = requests.get(url, auth=(OOI_USER, OOI_TOKEN), timeout=60)`);
      lines.push(`r.raise_for_status()`);
      lines.push(`with open("${id}.json", "w") as f: f.write(r.text)`);
      lines.push(`print(f"Saved {len(r.json())} records — ${id}")`);

    } else if (c.source === "pi_html") {
      const base = c.pi_base_url;
      if (base) {
        lines.push(`base_url = "${base}"`);
        lines.push(`r = requests.get(base_url, timeout=30)`);
        lines.push(`soup = BeautifulSoup(r.text, "html.parser")`);
        lines.push(`files = [`);
        lines.push(`    base_url + a["href"] for a in soup.find_all("a", href=True)`);
        lines.push(`    if not a["href"].startswith(("?", "/", "http"))`);
        lines.push(`]`);
        lines.push(`print(f"Found {len(files)} files at {base_url}")`);
        lines.push(`for f in files:`);
        lines.push(`    name = f.split("/")[-1]`);
        lines.push(`    r2 = requests.get(f, timeout=60)`);
        lines.push(`    open(name, "wb").write(r2.content)`);
        lines.push(`    print("  saved", name)`);
      } else {
        lines.push(`# No programmatic URL for this instrument — access manually.`);
      }
    }
    lines.push(``);
  }

  return lines.join("\n");
}

function highlight(code) {
  return code
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/(#[^\n]*)/g, `<span class="tok-comment">$1</span>`)
    .replace(/\b(import|from|as|def|return|for|in|if|with|print|open|raise)\b/g,
             `<span class="tok-keyword">$1</span>`)
    .replace(/("""[\s\S]*?"""|"[^"\n]*"|'[^'\n]*')/g, `<span class="tok-string">$1</span>`)
    .replace(/\b(\d+)\b/g, `<span class="tok-number">$1</span>`);
}

// When top BM25 results are EarthScope seismometers, expand to include all
// seismometers at the same broad location (e.g. all Axial caldera stations).
function expandSeismometersByLocation(context, catalog) {
  const instrMatches = context.filter(c =>
    c.type !== "paper" && c.type !== "site-context" && c.type !== "script"
  );
  const topSeismic = instrMatches.slice(0, 4).filter(c => c.source === "earthscope");
  if (!topSeismic.length) return context;

  // Extract the first word of each matched location (e.g. "axial", "hydrate")
  const locRoots = new Set(
    topSeismic.map(c => (c.location || "").toLowerCase().split(/[\s,]+/)[0]).filter(w => w.length > 3)
  );

  const seenIds = new Set(context.map(c => c.id.replace(/::.*$/, "")));
  const additions = catalog.filter(c => {
    if (c.source !== "earthscope") return false;
    if (seenIds.has(c.id)) return false;
    const loc = (c.location || "").toLowerCase();
    return [...locRoots].some(root => loc.startsWith(root));
  });

  return [...context, ...additions];
}

function extractCodeBlock(text) {
  const match = text.match(/```python\n([\s\S]*?)```/);
  if (!match) return { explanation: text, code: null };
  const code = match[1].trimEnd();
  const explanation = text.slice(0, text.indexOf("```python")).trimEnd();
  return { explanation, code };
}

function renderScriptInChat(chunks, query, prebuiltCode = null) {
  const seen = new Set();
  const instr = chunks
    .filter(c => c.type !== "paper" && c.type !== "site-context" && c.type !== "script")
    .filter(c => { const base = c.id.replace(/::.*$/, ""); return !seen.has(base) && seen.add(base); })
    .slice(0, 2);
  if (!instr.length && !prebuiltCode) return;

  const { days } = extractDates(query);
  const filename = instr.length === 1
    ? `fetch_${instr[0].id.replace(/::.*$/, "").replace(/[^a-z0-9]/gi, "_").toLowerCase()}.py`
    : "fetch_data.py";
  const code = prebuiltCode || generateScript(instr, query);
  const sizeText = `Est. download: ${fmtBytes(estimateSize(instr, days))} over ${days} day${days !== 1 ? "s" : ""}`;

  const contentEl = addMessage("assistant", "");
  contentEl.innerHTML = `
    <div class="code-card">
      <div class="code-card-header">
        <div class="code-card-dots">
          <span class="term-dot"></span>
          <span class="term-dot"></span>
          <span class="term-dot"></span>
        </div>
        <span class="code-card-filename">${filename}</span>
        <button class="code-copy-btn" type="button">
          <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true">
            <rect x="3.5" y="0.5" width="7" height="7.5" rx="1.5" stroke="currentColor" stroke-width="1.2"/>
            <path d="M1 3.5H.5a.5.5 0 0 0-.5.5V10a.5.5 0 0 0 .5.5H7a.5.5 0 0 0 .5-.5V10" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>
          </svg>
          Copy
        </button>
      </div>
      <pre class="code-card-pre">${highlight(code)}</pre>
      <div class="code-card-footer">
        <a class="code-download-btn" download="${filename}" href="#">
          <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true">
            <path d="M5.5 1v7M2.5 6l3 3 3-3M1 10h9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          Download
        </a>
        <span class="code-size-hint">${sizeText}</span>
      </div>
    </div>`;

  const copyBtn = contentEl.querySelector(".code-copy-btn");
  const origInner = copyBtn.innerHTML;
  copyBtn.addEventListener("click", () => {
    navigator.clipboard.writeText(code).then(() => {
      copyBtn.textContent = "Copied!";
      setTimeout(() => { copyBtn.innerHTML = origInner; }, 1500);
    });
  });

  const dlBtn = contentEl.querySelector(".code-download-btn");
  const blob = new Blob([code], { type: "text/x-python" });
  dlBtn.href = URL.createObjectURL(blob);
}

// ── URL helpers ───────────────────────────────────────────────────────────────

// PI instrument data pages — exact URLs from catalog/pi-pages.json
const PI_PAGES = {
  "PI-OVRSRA101":    "https://oceanobservatories.org/pi-instrument/marum-southern-hydrate-ridge-overview-sonar-ovrsra101/",
  "PI-QNTSRA101":    "https://oceanobservatories.org/pi-instrument/marum-quantification-sonar-southern-hydrate-ridge/",
  "PI-RASSP":        "http://piweb.ooirsn.uw.edu/marum/data/RASSP/",
  "PI-CTDPFA110":    "http://piweb.ooirsn.uw.edu/marum/data/CTDPFA110/",
  "PI-CAMPIA101":    "http://piweb.ooirsn.uw.edu/marum/data/CAMPIA101/",
  "PI-A0ABPA301":    "https://oceanobservatories.org/pi-instrument/a-0-a-calibrated-pressure-instrument/",
  "PI-COVIS":        "https://oceanobservatories.org/pi-instrument/cabled-array-vent-imaging-sonar-covis/",
  "PI-DAS-OPTASENSE":"http://piweb.ooirsn.uw.edu/das/data/Optasense/",
  "PI-DAS24":        "https://oceanobservatories.org/pi-instrument/rapid-multiplexed-distributed-acoustic-sensing-das-at-the-ocean-observatory-initiative-ooi-regional-cabled-array-rca/",
  "PI-DAS25":        "https://oceanobservatories.org/pi-instrument/multi-span-distributed-fiber-sensing-on-the-ocean-observatories-initiative-regional-cabled-array/",
};

// OOI instrument class page by instrument type.
// Only map types where the generic class slug matches all variants.
// Types with diverse class codes (adcp, fluorometer, hpies, thermistor_array)
// are intentionally omitted — the ref-designator fallback extracts the exact class.
const OOI_CLASS_BY_TYPE = {
  dissolved_oxygen: "dosta",
  pco2:             "pco2w",
  thermistor:       "thsph",
  nitrate:          "nutnr",
  ph:               "phsen",
  pressure:         "botpt",
};

function getInstrumentUrl(chunk) {
  const id = chunk.id.replace(/::.*$/, "");

  // PI instruments: exact lookup, fall back to ooi_page if no piweb URL
  if (chunk.source === "pi_html") return PI_PAGES[id] || chunk.ooi_page || null;

  // EarthScope instruments: station-specific IRIS MDA URL
  if (chunk.source === "earthscope") return chunk.fdsn_url || "https://ds.iris.edu/mda/OO/";

  // OOI API: prefer explicit ooi_page from catalog, then type-based mapping
  if (chunk.ooi_page) return chunk.ooi_page;
  const typeSlug = OOI_CLASS_BY_TYPE[chunk.type];
  if (typeSlug) return `https://oceanobservatories.org/instrument-class/${typeSlug}/`;

  // Fallback: extract class code from ref designator (5–6 alphanumeric chars, e.g. VEL3DA, CTDPFL)
  const segs = id.split("-");
  if (segs.length >= 4) {
    const m = segs[segs.length - 1].match(/^([A-Z][A-Z0-9]{4,5})/);
    if (m) return `https://oceanobservatories.org/instrument-class/${m[1].toLowerCase()}/`;
  }
  return null;
}

function getPaperUrl(chunk) {
  // Prefer the explicit doi field (set for both abstract and PDF chunks)
  if (chunk.doi) return `https://doi.org/${chunk.doi}`;
  // Strip paper:: prefix and ::chunkN suffix from ID
  const raw = chunk.id.replace(/^paper::/, "").replace(/::chunk\d+$/, "");
  if (raw.startsWith("10.")) return `https://doi.org/${raw}`;
  // Last resort: extract DOI from the text body (PDF chunks without matched metadata)
  const m = (chunk.text || "").match(/https?:\/\/doi\.org\/(10\.[^\s,)\]]+)/);
  return m ? `https://doi.org/${m[1]}` : null;
}

// ── Instrument / paper panel ──────────────────────────────────────────────────

function renderInstruments(chunks) {
  const instrList  = document.getElementById("instrumentList");
  const paperList  = document.getElementById("paperList");
  const instrHint  = document.getElementById("instrumentHint");
  const papersHint = document.getElementById("papersHint");

  instrList.innerHTML = "";
  paperList.innerHTML = "";

  const instruments = chunks.filter(c => c.type !== "paper" && c.type !== "site-context" && c.type !== "script");
  const papers      = chunks.filter(c => c.type === "paper");

  if (instrHint)  instrHint.style.display  = instruments.length ? "none" : "";
  if (papersHint) papersHint.style.display = papers.length      ? "none" : "";

  const seenInstr = new Set();
  let instrCount = 0;
  instruments.forEach(c => {
    const baseId = c.id.replace(/::.*$/, "");
    if (seenInstr.has(baseId)) return;
    seenInstr.add(baseId);
    const url  = getInstrumentUrl(c);
    const card = document.createElement(url ? "a" : "div");
    card.className = `instrument-card ${instrCount < 2 ? "primary" : "secondary"}`;
    instrCount++;
    if (url) { card.href = url; card.target = "_blank"; card.rel = "noopener noreferrer"; }
    card.innerHTML = `
      <div class="instrument-card-name">${c.title}</div>
      <div class="instrument-card-meta">${c.location || ""}</div>
      <span class="instrument-card-badge badge-${c.source}">${c.source}</span>
    `;
    instrList.appendChild(card);
  });

  const seenPaper = new Set();
  papers.forEach(c => {
    const basePaperId = c.id.replace(/::chunk\d+$/, "");
    if (seenPaper.has(basePaperId)) return;
    seenPaper.add(basePaperId);
    const url  = getPaperUrl(c);
    const card = document.createElement(url ? "a" : "div");
    card.className = "paper-card";
    if (url) { card.href = url; card.target = "_blank"; card.rel = "noopener noreferrer"; }
    card.innerHTML = `
      <div class="paper-card-title">${c.title}</div>
      <span class="paper-card-citation">${buildCitation(c)}</span>
    `;
    paperList.appendChild(card);
  });
}

function buildCitation(chunk) {
  const parts = [];
  if (chunk.first_author) parts.push(chunk.first_author);
  if (chunk.journal)      parts.push(abbreviateJournal(chunk.journal));
  if (chunk.year)         parts.push(chunk.year);
  if (parts.length)       return parts.join(" · ");

  // PDF-only chunks: parse "Authors - Year - Title" from the chunk ID
  const idMatch = chunk.id.match(/paper::pdf::(.+?) - (\d{4}) - /);
  if (idMatch) {
    const rawAuthors = idMatch[1]; // e.g. "Doran and Crawford" or "Smith et al."
    const year = idMatch[2];
    // Normalise: first token before " and " or "," or " et al"
    const firstLast = rawAuthors.split(/ and | et al\.?/i)[0].split(",")[0].trim();
    const rest = rawAuthors.includes(" and ") ? rawAuthors.split(" and ").slice(1).join(" and ").trim() : null;
    const authorStr = rest ? `${firstLast} & ${rest.split(",")[0].trim()}` : firstLast;
    const doiMatch = (chunk.text || "").match(/https?:\/\/doi\.org\/(10\.[^\s,)\]]+)/);
    const fb = [authorStr, year];
    if (doiMatch) fb.push(`doi:${doiMatch[1].slice(0, 30)}`);
    return fb.join(" · ");
  }

  // Final fallback: extract year/DOI from text
  const text = chunk.text || "";
  const yearMatch = text.match(/\b(20[0-2]\d|199\d)\b/);
  const doiMatch  = text.match(/https?:\/\/doi\.org\/(10\.[^\s,)\]]+)/);
  const fb = [];
  if (doiMatch)       fb.push(`doi:${doiMatch[1].slice(0, 35)}`);
  else if (yearMatch) fb.push(yearMatch[1]);
  return fb.join(" · ") || "PDF";
}

const JOURNAL_ABBREVS = {
  "journal of geophysical research": "JGR",
  "journal of geophysical research: solid earth": "JGR Solid Earth",
  "journal of geophysical research: oceans": "JGR Oceans",
  "geophysical research letters": "GRL",
  "earth and planetary science letters": "EPSL",
  "annual review of earth and planetary sciences": "Annu. Rev. Earth Planet. Sci.",
  "perspectives of earth and space scientists": "Persp. Earth Space Sci.",
  "jasa express letters": "JASA Express Lett.",
  "the journal of the acoustical society of america": "J. Acoust. Soc. Am.",
  "journal of the acoustical society of america": "J. Acoust. Soc. Am.",
  "frontiers in marine science": "Front. Mar. Sci.",
  "visual intelligence": "Vis. Intell.",
  "nature communications": "Nat. Commun.",
  "nature geoscience": "Nat. Geosci.",
  "science": "Science",
  "nature": "Nature",
  "seismological research letters": "Seismol. Res. Lett.",
  "bulletin of the seismological society of america": "Bull. Seismol. Soc. Am.",
  "geochemistry, geophysics, geosystems": "G-Cubed",
  "oceanography": "Oceanography",
  "deep-sea research": "Deep-Sea Res.",
  "deep-sea research part i": "Deep-Sea Res. I",
  "deep-sea research part ii": "Deep-Sea Res. II",
  "journal of marine systems": "J. Mar. Syst.",
  "earth science reviews": "Earth-Sci. Rev.",
};

function abbreviateJournal(journal) {
  return JOURNAL_ABBREVS[journal.toLowerCase().trim()] || journal;
}

// ── Status bar ────────────────────────────────────────────────────────────────

function setStatus(text) {
  const bar = document.getElementById("statusBar");
  document.getElementById("statusText").textContent = text;
  bar.hidden = !text;
}

// ── UI: add message bubble ────────────────────────────────────────────────────

function addMessage(role, content, { html = false } = {}) {
  const list  = document.getElementById("messageList");
  const div   = document.createElement("div");
  div.className = `message ${role}`;
  const label = role === "user" ? "You" : role === "assistant" ? "aRCADA" : "Error";
  div.innerHTML = `<div class="message-label">${label}</div><div class="message-content"></div>`;
  const contentEl = div.querySelector(".message-content");
  if (html)         contentEl.innerHTML  = content;
  else if (content) contentEl.textContent = content;
  list.appendChild(div);
  div.scrollIntoView({ behavior: "smooth", block: "nearest" });
  return contentEl;
}

// ── Intent classification (client-side heuristic) ─────────────────────────────

function classifyIntent(query) {
  const q = query.trim().toLowerCase();

  // Strong data-request signals
  const dataPatterns = [
    /^(get|fetch|pull|download|retrieve|give me|show me data|i need data)\b/,
    /\bdata\s+(from|for|at|between|since|after|before)\b/,
    /\b(time series|records|measurements|observations|readings)\s+(from|at|for|between)\b/,
    /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s+\d{4}\b/,
    /\b\d{4}[-/]\d{2}[-/]\d{2}\b/,
    /\b(last|past)\s+\d+\s+(day|week|month|year)s?\b/,
  ];
  if (dataPatterns.some(p => p.test(q))) return "DATA_REQUEST";

  // Literature / paper questions — before general QUESTION check so they get paper-boosted retrieval
  const literaturePatterns = [
    /\b(paper|papers|publication|publications|article|articles|study|studies|literature|journal)\b/,
    /what (has been|have been|was|were) (published|written|found|studied)/,
    /what (research|work|studies) (exist|are there|has been done)/,
    /\b(cite|citation|reference|bibliography|findings|results)\b/,
  ];
  if (literaturePatterns.some(p => p.test(q))) return "LITERATURE";

  // Capability questions
  const capabilityPatterns = /^(what can you|what do you|what are you|what is arcada|tell me what you|how do you work|what are your capabilities)/;
  if (capabilityPatterns.test(q)) return "CAPABILITY";

  // Strong question signals
  if (q.endsWith("?")) return "QUESTION";
  const questionStarters = /^(what|why|how|when|where|who|which|is |are |can you|could you|explain|tell me about|what's|what is|does |do )/;
  if (questionStarters.test(q)) return "QUESTION";

  return "AMBIGUOUS";
}

function responseHasQuestion(text) {
  // Check if the AI's response ends with a question (last 300 chars)
  return text.slice(-300).trim().includes("?");
}

// ── Streaming helper ──────────────────────────────────────────────────────────

async function streamChatToElement(query, context, contentEl, history = []) {
  const resp = await streamChat(query, context, history);
  if (!resp.ok) {
    if (resp.status === 429) sessionStorage.setItem(RL_KEY, String(Date.now() + 15000));
    const body = await resp.json().catch(() => ({}));
    throw new Error(body.error || `Chat stream failed: ${resp.status}`);
  }

  contentEl.innerHTML = '<span class="thinking-indicator">Thinking<span class="thinking-dots"></span></span>';

  const reader  = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer   = "";
  let fullText = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      const raw = line.slice(6).trim();
      if (raw === "[DONE]") break;
      try {
        const chunk = JSON.parse(raw);
        const parts = chunk?.candidates?.[0]?.content?.parts ?? [];
        const text  = parts.filter(p => !p.thought).map(p => p.text ?? "").join("");
        fullText   += text;
        if (fullText) contentEl.innerHTML = renderMarkdown(fullText);
      } catch { /* partial JSON — skip */ }
    }
  }

  if (!fullText) contentEl.innerHTML = '<span class="error-text">No response received. Please try again.</span>';
  contentEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
  return fullText;
}

// ── Main submit flow ──────────────────────────────────────────────────────────

async function onSubmit(e) {
  e.preventDefault();
  const query = document.getElementById("queryInput").value.trim();
  if (!query) return;

  const submitBtn = document.getElementById("submitBtn");
  submitBtn.disabled = true;
  document.getElementById("queryInput").value = "";
  addMessage("user", query);

  try {
    await handleNewQuery(query);
  } catch (err) {
    setStatus("");
    addMessage("error", `Error: ${err.message}`);
    console.error(err);
  } finally {
    submitBtn.disabled = false;
  }
}

const CAPABILITY_RESPONSE = `**aRCADA** is your data assistant for the OOI Regional Cabled Array and EarthScope seafloor networks on the Cascadia margin. Here's what I can do:

**Answer questions** about instruments, sites, and research — ask me anything about Axial Seamount, Hydrate Ridge, the ASHES vent field, or the Endurance Array.

**Summarize published research** — switch to Literature Review mode and ask "What papers have been published on Axial seismicity?" or "What research exists on methane seeps?" I'll draw from a curated library of open-access papers.

**Generate data pull scripts** — switch to Access Data mode and describe what you need. I'll identify the right instruments and produce a ready-to-run Python script you can copy or download directly from the chat.

**Instruments I can access:**
- Ocean bottom seismometers (OBS) at Axial Seamount and Hydrate Ridge via EarthScope FDSN
- Seafloor pressure sensors (BOTPT) for deformation and slow-slip via OOI M2M API
- CTD profilers (temperature, salinity, pressure) via OOI M2M API
- Hydrophones (acoustic signals, whale calls, bubble plumes) via OOI M2M API
- pCO2 sensors near methane seep fields via OOI M2M API
- PI-operated sonar, cameras, and mass spectrometers via the UW piweb portal

What would you like to explore?`;

async function handleNewQuery(query) {
  let intent = classifyIntent(query);
  if (CURRENT_MODE === "literature") intent = "LITERATURE";
  else if (CURRENT_MODE === "data")  intent = "DATA_REQUEST";

  // Capability questions: static response, no retrieval needed
  if (intent === "CAPABILITY") {
    const contentEl = addMessage("assistant", "");
    contentEl.innerHTML = renderMarkdown(CAPABILITY_RESPONSE);
    HISTORY.push({ role: "user",  parts: [{ text: query }] });
    HISTORY.push({ role: "model", parts: [{ text: CAPABILITY_RESPONSE }] });
    HISTORY = pruneHistory(HISTORY);
    return;
  }

  // BM25 retrieval across all chunks
  // Retrieve instruments and papers from separate indexes so every paper
  // has equal weight regardless of chunk count.
  setStatus("Searching catalog…");
  const instrChunks = bm25Search(query, 8).map(({ idx }) => CHUNKS[idx]).filter(Boolean);
  const paperChunks = paperBm25Search(query, 4);

  // Lead with papers for literature mode, instruments otherwise
  const context = intent === "LITERATURE"
    ? [...paperChunks, ...instrChunks]
    : [...instrChunks, ...paperChunks];

  // For data requests, expand seismometer results to cover all stations at the matched location
  const displayContext = intent === "DATA_REQUEST"
    ? expandSeismometersByLocation(context, INSTRUMENT_CATALOG)
    : context;

  renderInstruments(displayContext);

  // Gemini response
  setStatus("Generating response…");
  const contentEl = addMessage("assistant", "");
  const historySnapshot = pruneHistory([...HISTORY]);
  const fullText = await streamChatToElement(query, trimContext(context), contentEl, historySnapshot);
  setStatus("");

  // For data requests, extract any ```python block Gemini produced.
  // Re-render just the explanation text in the bubble, then show code card.
  let scriptCode = null;
  if (intent === "DATA_REQUEST") {
    const { explanation, code } = extractCodeBlock(fullText);
    if (code) {
      scriptCode = code;
      contentEl.innerHTML = renderMarkdown(explanation);
    }
  }

  HISTORY.push({ role: "user",  parts: [{ text: query    }] });
  HISTORY.push({ role: "model", parts: [{ text: fullText }] });
  HISTORY = pruneHistory(HISTORY);

  // Render data pull script inline after the assistant response
  if (intent === "DATA_REQUEST") renderScriptInChat(displayContext, query, scriptCode);
}


// ── Theme ─────────────────────────────────────────────────────────────────────

function initTheme() {
  const saved = localStorage.getItem('arcada-theme');
  if (saved === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
  updateThemeIcon();
  document.getElementById('themeToggle')?.addEventListener('click', toggleTheme);
}

function toggleTheme() {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  if (isDark) {
    document.documentElement.removeAttribute('data-theme');
    localStorage.setItem('arcada-theme', 'light');
  } else {
    document.documentElement.setAttribute('data-theme', 'dark');
    localStorage.setItem('arcada-theme', 'dark');
  }
  updateThemeIcon();
}

function updateThemeIcon() {
  const btn = document.getElementById('themeToggle');
  if (!btn) return;
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  btn.setAttribute('aria-label', isDark ? 'Switch to light mode' : 'Switch to dark mode');
  btn.querySelector('.icon-sun').hidden = !isDark;
  btn.querySelector('.icon-moon').hidden = isDark;
}

boot().catch(console.error);
