const LOG_KEY = "summaryLogs";

const elements = {
  refresh: document.getElementById("refreshLogs"),
  copy: document.getElementById("copyLogs"),
  clear: document.getElementById("clearLogs"),
  summary: document.getElementById("summary"),
  output: document.getElementById("logOutput")
};

elements.refresh.addEventListener("click", renderLogs);
elements.copy.addEventListener("click", copyLogs);
elements.clear.addEventListener("click", clearLogs);
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && (changes[LOG_KEY] || changes.summaryState)) {
    renderLogs();
  }
});

renderLogs();

async function renderLogs() {
  const stored = await chrome.storage.local.get([LOG_KEY, "summaryState"]);
  const logs = Array.isArray(stored[LOG_KEY]) ? stored[LOG_KEY] : [];
  const fallbackLogs = logs.length ? [] : stateDebugToLogs(stored.summaryState);
  const visibleLogs = logs.length ? logs : fallbackLogs;

  elements.summary.textContent = `${visibleLogs.length} events${logs.length ? "" : " from fallback state"}`;
  elements.output.textContent = visibleLogs.length
    ? visibleLogs.map(formatEntry).join("\n\n")
    : "No logs yet. Reload the extension in chrome://extensions, run Summarize again, then click Refresh.";
}

function formatEntry(entry) {
  const time = entry.time ? new Date(entry.time).toISOString() : "";
  const payload = entry.data ? `\n${JSON.stringify(entry.data, null, 2)}` : "";
  return `[${time}] [${entry.jobId || "no-job"}] ${entry.phase || "event"}: ${entry.message}${payload}`;
}

async function copyLogs() {
  await navigator.clipboard.writeText(elements.output.textContent || "");
}

async function clearLogs() {
  await chrome.storage.local.set({ [LOG_KEY]: [] });
  await renderLogs();
}

function stateDebugToLogs(state) {
  if (!state || !Array.isArray(state.debug) || state.debug.length === 0) {
    return [];
  }

  return state.debug.map((entry) => ({
    time: entry.time,
    jobId: state.jobId || "summaryState",
    phase: "state-debug",
    message: entry.message,
    data: entry.data
  }));
}
