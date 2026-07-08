const DEFAULT_MODEL = "gemini-3.1-flash-lite";
const LOG_KEY = "summaryLogs";
const MAX_LOG_EVENTS = 300;
const BUILD_ID = "2026-07-06-log-v3";

const elements = {
  pageContext: document.getElementById("pageContext"),
  apiPanel: document.getElementById("apiPanel"),
  apiKey: document.getElementById("apiKey"),
  model: document.getElementById("model"),
  summaryLanguage: document.getElementById("summaryLanguage"),
  saveKey: document.getElementById("saveKey"),
  summarize: document.getElementById("summarize"),
  openOptions: document.getElementById("openOptions"),
  statusDot: document.getElementById("statusDot"),
  statusText: document.getElementById("statusText"),
  emptyState: document.getElementById("emptyState"),
  result: document.getElementById("result"),
  copySummary: document.getElementById("copySummary"),
  clearSummary: document.getElementById("clearSummary"),
  toggleDebug: document.getElementById("toggleDebug"),
  openLogs: document.getElementById("openLogs"),
  copyDebug: document.getElementById("copyDebug"),
  debugPanel: document.getElementById("debugPanel"),
  debugLog: document.getElementById("debugLog")
};

let latestSummaryText = "";
let currentState = null;
let popupDebugEntries = [];

init();

async function init() {
  const settings = await chrome.storage.sync.get(["geminiApiKey", "geminiModel", "summaryLanguage"]);
  if (settings.geminiApiKey) {
    elements.apiKey.value = settings.geminiApiKey;
  } else {
    elements.apiPanel.classList.remove("hidden");
  }
  elements.summaryLanguage.value = settings.summaryLanguage || "vi";
  elements.model.value = settings.geminiModel || DEFAULT_MODEL;

  const tab = await getActiveTab();
  elements.pageContext.textContent = tab && tab.title ? tab.title : "Current tab";

  elements.saveKey.addEventListener("click", saveApiKey);
  elements.summarize.addEventListener("click", startSummary);
  elements.openOptions.addEventListener("click", () => chrome.runtime.openOptionsPage());
  elements.copySummary.addEventListener("click", copySummary);
  elements.clearSummary.addEventListener("click", clearSummary);
  elements.summaryLanguage.addEventListener("change", saveSummaryLanguage);
  elements.model.addEventListener("change", saveModel);
  elements.toggleDebug.addEventListener("click", toggleDebug);
  elements.openLogs.addEventListener("click", openLogs);
  elements.copyDebug.addEventListener("click", copyDebug);

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && changes.summaryState) {
      renderState(changes.summaryState.newValue);
    }
  });

  await refreshState();
}

async function saveApiKey() {
  const apiKey = elements.apiKey.value.trim();
  if (!apiKey) {
    setStatus("Enter a Gemini API key.", "error");
    return;
  }

  await chrome.storage.sync.set({ geminiApiKey: apiKey });
  elements.apiPanel.classList.add("hidden");
  setStatus("API key saved.", "ready");
}

async function saveSummaryLanguage() {
  await chrome.storage.sync.set({ summaryLanguage: elements.summaryLanguage.value || "vi" });
  setStatus("Language saved.", "ready");
}

async function saveModel() {
  await chrome.storage.sync.set({ geminiModel: elements.model.value || DEFAULT_MODEL });
  setStatus("Model saved.", "ready");
}

async function startSummary() {
  try {
    const settings = await chrome.storage.sync.get(["geminiApiKey", "geminiModel", "summaryLanguage"]);
    const apiKey = (settings.geminiApiKey || elements.apiKey.value || "").trim();
    const model = elements.model.value || settings.geminiModel || DEFAULT_MODEL;
    const summaryLanguage = elements.summaryLanguage.value || settings.summaryLanguage || "vi";

    if (!apiKey) {
      elements.apiPanel.classList.remove("hidden");
      throw new Error("Add a Gemini API key first.");
    }

    const tab = await getActiveTab();
    if (!tab || !tab.id) {
      throw new Error("No active tab found.");
    }

    const popupJobId = `popup-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    setBusy(true);
    setStatus("Starting background summary...", "loading");
    await appendPopupLog({
      jobId: popupJobId,
      phase: "popup-start",
      message: "Popup summarize clicked",
      data: {
        buildId: BUILD_ID,
        model,
        length: getSelectedLength(),
        summaryLanguage,
        tabTitle: tab.title || "Current tab",
        tabUrl: redactUrl(tab.url),
        hasApiKey: Boolean(apiKey)
      }
    });
    addPopupDebug("Popup started summary", {
      length: getSelectedLength(),
      tabUrl: redactUrl(tab.url)
    });

    const response = await chrome.runtime.sendMessage({
      type: "AI_SUMMARIZER_START",
      apiKey,
      model,
      length: getSelectedLength(),
      summaryLanguage,
      popupJobId,
      tab: {
        id: tab.id,
        url: tab.url,
        title: tab.title
      }
    });

    if (!response || !response.ok) {
      await appendPopupLog({
        jobId: popupJobId,
        phase: "popup-error",
        message: "Background start returned error",
        data: {
          error: response && response.error ? response.error : "Could not start background summary."
        }
      });
      throw new Error(response && response.error ? response.error : "Could not start background summary.");
    }

    await appendPopupLog({
      jobId: response.state && response.state.jobId ? response.state.jobId : popupJobId,
      phase: "popup-started",
      message: "Background accepted summary job",
      data: {
        popupBuildId: BUILD_ID,
        backgroundBuildId: response.state ? response.state.buildId || "[missing]" : null,
        requestedJobId: popupJobId,
        acceptedJobId: response.state ? response.state.jobId || null : null,
        jobIdMatches: Boolean(response.state && response.state.jobId === popupJobId),
        stateStatus: response.state ? response.state.status : null,
        stateStep: response.state ? response.state.step : null
      }
    });

    if (response.state && response.state.jobId !== popupJobId) {
      await appendPopupLog({
        jobId: popupJobId,
        phase: "version-warning",
        message: "Background did not return the popup job id. Reload the extension or restart Chrome.",
        data: {
          popupBuildId: BUILD_ID,
          backgroundBuildId: response.state.buildId || "[missing]",
          requestedJobId: popupJobId,
          acceptedJobId: response.state.jobId || null
        }
      });
    }
    renderState(response.state);
  } catch (error) {
    await appendPopupLog({
      jobId: "",
      phase: "popup-error",
      message: "Popup caught error",
      data: {
        error: error.message || String(error)
      }
    });
    addPopupDebug("Popup caught error before state update", {
      error: error.message || String(error)
    });
    setStatus(error.message || String(error), "error");
    setBusy(false);
  }
}

function renderSummary(markdown) {
  elements.emptyState.classList.add("hidden");
  elements.result.classList.remove("hidden");
  elements.result.innerHTML = markdownToHtml(markdown);
  elements.copySummary.disabled = false;
  elements.clearSummary.disabled = false;
}

function markdownToHtml(markdown) {
  const lines = markdown.split(/\r?\n/);
  let html = "";
  let inList = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (!trimmed) {
      if (inList) {
        html += "</ul>";
        inList = false;
      }
      continue;
    }

    if (trimmed.startsWith("## ")) {
      if (inList) {
        html += "</ul>";
        inList = false;
      }
      html += `<h2>${escapeHtml(trimmed.slice(3))}</h2>`;
    } else if (trimmed.startsWith("# ")) {
      if (inList) {
        html += "</ul>";
        inList = false;
      }
      html += `<h2>${escapeHtml(trimmed.slice(2))}</h2>`;
    } else if (/^[-*]\s+/.test(trimmed)) {
      if (!inList) {
        html += "<ul>";
        inList = true;
      }
      html += `<li>${formatInlineMarkdown(trimmed.replace(/^[-*]\s+/, ""))}</li>`;
    } else {
      if (inList) {
        html += "</ul>";
        inList = false;
      }
      html += `<p>${formatInlineMarkdown(trimmed)}</p>`;
    }
  }

  if (inList) {
    html += "</ul>";
  }

  return html;
}

function formatInlineMarkdown(text) {
  return escapeHtml(text).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

async function copySummary() {
  if (!latestSummaryText) {
    return;
  }

  await navigator.clipboard.writeText(latestSummaryText);
  setStatus("Copied summary.", "ready");
}

async function clearSummary() {
  latestSummaryText = "";
  elements.result.innerHTML = "";
  elements.result.classList.add("hidden");
  elements.emptyState.classList.remove("hidden");
  elements.copySummary.disabled = true;
  elements.clearSummary.disabled = true;
  await chrome.runtime.sendMessage({ type: "AI_SUMMARIZER_CLEAR" });
  setStatus("Ready", "idle");
}

async function refreshState() {
  try {
    const response = await chrome.runtime.sendMessage({ type: "AI_SUMMARIZER_GET_STATE" });
    if (response && response.ok) {
      renderState(response.state);
    } else {
      addPopupDebug("Could not read background state", {
        error: response && response.error ? response.error : "No response"
      });
    }
  } catch (error) {
    addPopupDebug("Could not connect to background", {
      error: error.message || String(error)
    });
  }
}

function renderState(state) {
  currentState = state || { status: "idle", step: "Ready", summary: "", error: "" };
  latestSummaryText = currentState.summary || "";
  renderDebug([...(currentState.debug || []), ...popupDebugEntries]);

  if (currentState.status === "running") {
    setBusy(true);
    setStatus(currentState.step || "Summarizing in background...", "loading");
    if (latestSummaryText) {
      renderSummary(latestSummaryText);
    }
    return;
  }

  setBusy(false);

  if (currentState.status === "complete") {
    renderSummary(latestSummaryText);
    setStatus(currentState.step || "Summary ready.", "ready");
    return;
  }

  if (currentState.status === "error") {
    setStatus(currentState.error || "Summary failed.", "error");
    return;
  }

  if (!latestSummaryText) {
    elements.result.innerHTML = "";
    elements.result.classList.add("hidden");
    elements.emptyState.classList.remove("hidden");
    elements.copySummary.disabled = true;
    elements.clearSummary.disabled = true;
  }
  setStatus(currentState.step || "Ready", "idle");
}

async function toggleDebug() {
  elements.debugPanel.classList.toggle("hidden");
  if (!elements.debugPanel.classList.contains("hidden")) {
    await refreshState();
  }
}

async function copyDebug() {
  await navigator.clipboard.writeText(elements.debugLog.textContent || "");
  setStatus("Copied debug log.", "ready");
}

function openLogs() {
  chrome.tabs.create({ url: chrome.runtime.getURL("logs.html") });
}

function renderDebug(debugEntries) {
  if (!Array.isArray(debugEntries) || debugEntries.length === 0) {
    elements.debugLog.textContent = "No debug events yet.";
    return;
  }

  elements.debugLog.textContent = debugEntries
    .map((entry) => {
      const time = entry.time ? new Date(entry.time).toLocaleTimeString() : "";
      const data = entry.data ? `\n${JSON.stringify(entry.data, null, 2)}` : "";
      return `[${time}] ${entry.message}${data}`;
    })
    .join("\n\n");
}

function addPopupDebug(message, data) {
  popupDebugEntries = [
    ...popupDebugEntries,
    {
      time: Date.now(),
      message,
      data
    }
  ].slice(-20);

  renderDebug([...(currentState && currentState.debug ? currentState.debug : []), ...popupDebugEntries]);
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

async function appendPopupLog(event) {
  try {
    const stored = await chrome.storage.local.get(LOG_KEY);
    const logs = Array.isArray(stored[LOG_KEY]) ? stored[LOG_KEY] : [];
    await chrome.storage.local.set({
      [LOG_KEY]: [
        ...logs,
        {
          time: Date.now(),
          jobId: event.jobId || "",
          phase: event.phase || "popup",
          message: event.message || "",
          data: event.data || {}
        }
      ].slice(-MAX_LOG_EVENTS)
    });
  } catch (error) {
    addPopupDebug("Could not write popup log", {
      error: error.message || String(error)
    });
  }
}

function getSelectedLength() {
  const selected = document.querySelector("input[name='length']:checked");
  return selected ? selected.value : "short";
}

function setBusy(isBusy) {
  elements.summarize.disabled = isBusy;
}

function setStatus(message, state) {
  elements.statusText.textContent = message;
  elements.statusDot.className = `status-dot ${state || "idle"}`;
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0] || null;
}
