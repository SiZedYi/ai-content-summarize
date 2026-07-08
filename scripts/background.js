const DEFAULT_MODEL = "gemini-3.1-flash-lite";
const STATE_KEY = "summaryState";
const LOG_KEY = "summaryLogs";
const OFFSCREEN_PATH = "offscreen.html";
const MAX_LOG_EVENTS = 300;
const BUILD_ID = "2026-07-06-log-v3";

let activeJobId = null;
let creatingOffscreen;

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) {
    return false;
  }

  if (message.type === "AI_SUMMARIZER_START") {
    startSummary(message)
      .then((state) => sendResponse({ ok: true, state }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message.type === "AI_SUMMARIZER_GET_STATE") {
    getState()
      .then((state) => sendResponse({ ok: true, state }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message.type === "AI_SUMMARIZER_CLEAR") {
    clearState()
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message.type === "AI_SUMMARIZER_LOG") {
    appendLog(message.event)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message.type === "AI_SUMMARIZER_OFFSCREEN_PROGRESS") {
    patchStateWithDebug(message.jobId, { step: message.step || "Summarizing in background..." }, "Progress", {
      step: message.step
    })
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message.type === "AI_SUMMARIZER_OFFSCREEN_COMPLETE") {
    completeSummary(message.jobId, message.summary, message.debug)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message.type === "AI_SUMMARIZER_OFFSCREEN_ERROR") {
    failSummary(message.jobId, message.error, message.debug)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  return false;
});

async function startSummary(message) {
  const settings = await chrome.storage.sync.get(["geminiApiKey", "geminiModel"]);
  const apiKey = (settings.geminiApiKey || message.apiKey || "").trim();
  const model = normalizeModel(message.model || settings.geminiModel || DEFAULT_MODEL);
  const length = message.length || "short";
  const summaryLanguage = normalizeSummaryLanguage(message.summaryLanguage || settings.summaryLanguage || "vi");
  const tab = message.tab;

  if (!apiKey) {
    throw new Error("Add a Gemini API key first.");
  }

  if (!tab || !tab.id || !tab.url) {
    throw new Error("No active tab found.");
  }

  const jobId = message.popupJobId || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  activeJobId = jobId;
  await appendLog({
    jobId,
    phase: "start",
    message: "Summary job started",
    data: {
      buildId: BUILD_ID,
      model,
      length,
      summaryLanguage,
      tabTitle: tab.title || "Current tab",
      tabUrl: redactUrl(tab.url)
    }
  });

  await setState({
    jobId,
    status: "running",
    buildId: BUILD_ID,
    step: "Extracting page text...",
    length,
    summaryLanguage,
    tabTitle: tab.title || "Current tab",
    tabUrl: tab.url,
    sourceType: "",
    summary: "",
    error: "",
    debug: [{
      time: Date.now(),
      message: "Summary job started",
      data: {
        buildId: BUILD_ID,
        model,
        length,
        summaryLanguage,
        tabUrl: redactUrl(tab.url)
      }
    }],
    startedAt: Date.now(),
    completedAt: null
  });

  runSummaryJob({ jobId, tab, apiKey, model, length, summaryLanguage })
    .catch(async (error) => {
      await appendLog({
        jobId,
        phase: "background-error",
        message: "Background runSummaryJob failed",
        data: {
          buildId: BUILD_ID,
          error: error.message || String(error)
        }
      });
      await failSummary(jobId, error.message || String(error));
    });
  return getState();
}

async function runSummaryJob({ jobId, tab, apiKey, model, length, summaryLanguage }) {
  const isPdf = isLikelyPdfTab(tab);
  const page = isPdf ? createPdfPage(tab) : await extractFromTab(tab.id);
  await appendLog({
    jobId,
    phase: "extract",
    message: "Page content extracted",
    data: {
      sourceType: page.sourceType,
      title: page.title || "",
      url: redactUrl(page.url || tab.url),
      textLength: page.text ? page.text.length : 0,
      textPreview: page.text ? page.text.slice(0, 1200) : ""
    }
  });

  if (!(await isCurrentJob(jobId))) {
    return;
  }

  if (!isPdf && (!page.text || page.text.length < 500)) {
    throw new Error("Not enough readable text was found on this page.");
  }

  await patchState(jobId, {
    step: "Handing off to background worker...",
    sourceType: page.sourceType,
    debug: await mergeDebug(jobId, [{
      time: Date.now(),
      message: "Extracted page content",
      data: {
        sourceType: page.sourceType,
        textLength: page.text ? page.text.length : 0
      }
    }])
  });

  await setupOffscreenDocument();
  await appendLog({
    jobId,
    phase: "handoff",
    message: "Sending job to offscreen worker",
    data: {
      sourceType: page.sourceType,
      model,
      length,
      summaryLanguage
    }
  });
  await chrome.runtime.sendMessage({
    type: "AI_SUMMARIZER_OFFSCREEN_RUN",
    job: {
      jobId,
      apiKey,
      model,
      length,
      summaryLanguage,
      buildId: BUILD_ID,
      page
    }
  });
}

async function extractFromTab(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["scripts/content.js"]
    });
  } catch (_error) {
    throw new Error("Chrome blocked text extraction on this page.");
  }

  const response = await chrome.tabs.sendMessage(tabId, { type: "AI_SUMMARIZER_EXTRACT" });
  if (response && response.error) {
    throw new Error(response.error);
  }

  return response;
}

function isLikelyPdfTab(tab) {
  const url = tab && tab.url ? tab.url : "";
  const title = tab && tab.title ? tab.title : "";
  return /^https?:/i.test(url) && (/\.pdf($|[?#])/i.test(url) || /\.pdf$/i.test(title));
}

function createPdfPage(tab) {
  return {
    title: tab.title || "PDF document",
    url: tab.url || "",
    site: tab.url ? new URL(tab.url).hostname.replace(/^www\./, "") : "",
    sourceType: "PDF document",
    text: ""
  };
}

async function getState() {
  const stored = await chrome.storage.local.get(STATE_KEY);
  return stored[STATE_KEY] || {
    status: "idle",
    buildId: BUILD_ID,
    step: "Ready",
    summary: "",
    error: "",
    debug: []
  };
}

async function setState(state) {
  await chrome.storage.local.set({ [STATE_KEY]: state });
  return state;
}

async function patchState(jobId, patch) {
  const state = await getState();
  if (state.jobId !== jobId) {
    return appendOrphanDebug("Ignored stale state patch", {
      jobId,
      currentJobId: state.jobId || null,
      patchKeys: Object.keys(patch || {})
    });
  }

  return setState({ ...state, ...patch });
}

async function patchStateWithDebug(jobId, patch, message, data) {
  const state = await getState();
  if (state.jobId !== jobId) {
    return appendOrphanDebug(message, {
      ...(data || {}),
      jobId,
      currentJobId: state.jobId || null,
      ignored: true
    });
  }

  const debug = [
    ...(state.debug || []),
    {
      time: Date.now(),
      message,
      data
    }
  ].slice(-40);

  return setState({ ...state, ...patch, debug });
}

async function clearState() {
  activeJobId = null;
  await setState({
    status: "idle",
    buildId: BUILD_ID,
    step: "Ready",
    summary: "",
    error: "",
    debug: []
  });
}

async function isCurrentJob(jobId) {
  const state = await getState();
  return state.jobId === jobId;
}

async function appendOrphanDebug(message, data) {
  const state = await getState();
  const debug = [
    ...(state.debug || []),
    {
      time: Date.now(),
      message,
      data
    }
  ].slice(-40);

  return setState({ ...state, debug });
}

async function setupOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_PATH);
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [offscreenUrl]
  });

  if (existingContexts.length > 0) {
    return;
  }

  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }

  try {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: ["BLOBS"],
      justification: "Run background summarization requests and process PDF blobs after the popup closes."
    });

    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }
}

async function completeSummary(jobId, summary, debug) {
  if (!(await isCurrentJob(jobId))) {
    await appendLog({
      jobId,
      phase: "stale-complete",
      message: "Ignored complete event for stale job",
      data: {
        activeJobId,
        stateJobId: (await getState()).jobId || null
      }
    });
    return;
  }

  await appendLog({
    jobId,
    phase: "complete",
    message: "Summary job completed",
    data: {
      summaryLength: summary ? summary.length : 0,
      summaryPreview: summary ? summary.slice(0, 2000) : ""
    }
  });

  await patchState(jobId, {
    status: "complete",
    step: "Summary ready.",
    summary,
    error: "",
    debug: await mergeDebug(jobId, debug, {
      time: Date.now(),
      message: "Summary completed",
      data: {
        summaryLength: summary ? summary.length : 0
      }
    }),
    completedAt: Date.now()
  });

  if (activeJobId === jobId) {
    activeJobId = null;
  }
}

async function failSummary(jobId, error, debug) {
  if (!(await isCurrentJob(jobId))) {
    await appendLog({
      jobId,
      phase: "stale-error",
      message: "Ignored error event for stale job",
      data: {
        error: error || "Summary failed.",
        activeJobId,
        stateJobId: (await getState()).jobId || null
      }
    });
    return;
  }

  await appendLog({
    jobId,
    phase: "error",
    message: "Summary job failed",
    data: {
      error: error || "Summary failed."
    }
  });

  await patchState(jobId, {
    status: "error",
    step: "Failed",
    error: error || "Summary failed.",
    debug: await mergeDebug(jobId, debug, {
      time: Date.now(),
      message: "Summary failed",
      data: {
        error: error || "Summary failed."
      }
    }),
    completedAt: Date.now()
  });

  if (activeJobId === jobId) {
    activeJobId = null;
  }
}

async function mergeDebug(jobId, ...debugGroups) {
  const state = await getState();
  const existing = state.jobId === jobId ? state.debug || [] : [];
  const incoming = debugGroups
    .flat()
    .filter(Boolean);

  return [
    ...existing,
    ...incoming
  ].slice(-40);
}

function redactUrl(url) {
  try {
    const parsed = new URL(url);
    parsed.search = parsed.search ? "?..." : "";
    parsed.hash = "";
    return parsed.toString();
  } catch (_error) {
    return "";
  }
}

function normalizeSummaryLanguage(language) {
  return ["vi", "en", "zh"].includes(language) ? language : "vi";
}

function normalizeModel(model) {
  const allowedModels = [
    "gemini-3.1-flash-lite",
    "gemini-2.0-flash-lite",
    "gemini-2.0-flash",
    "gemini-3.5-flash",
    "gemini-2.5-flash-lite",
    "gemini-2.5-flash",
    "gemini-2.5-pro"
  ];
  return allowedModels.includes(model) ? model : DEFAULT_MODEL;
}

async function appendLog(event) {
  const stored = await chrome.storage.local.get(LOG_KEY);
  const logs = Array.isArray(stored[LOG_KEY]) ? stored[LOG_KEY] : [];
  const nextEntry = {
    time: Date.now(),
    jobId: event && event.jobId ? event.jobId : "",
    phase: event && event.phase ? event.phase : "event",
    message: event && event.message ? event.message : "",
    data: sanitizeForLog(event && event.data ? event.data : {})
  };

  await chrome.storage.local.set({
    [LOG_KEY]: [...logs, nextEntry].slice(-MAX_LOG_EVENTS)
  });
}

function sanitizeForLog(value) {
  if (Array.isArray(value)) {
    return value.map(sanitizeForLog);
  }

  if (!value || typeof value !== "object") {
    return value;
  }

  const sanitized = {};
  for (const [key, item] of Object.entries(value)) {
    if (/api[-_]?key|x-goog-api-key|authorization/i.test(key)) {
      sanitized[key] = "[redacted]";
    } else if (/data|base64/i.test(key) && typeof item === "string" && item.length > 500) {
      sanitized[key] = `[omitted ${item.length} chars]`;
    } else if (typeof item === "string" && item.length > 70000) {
      sanitized[key] = `${item.slice(0, 70000)}\n[truncated ${item.length - 70000} chars]`;
    } else {
      sanitized[key] = sanitizeForLog(item);
    }
  }

  return sanitized;
}
