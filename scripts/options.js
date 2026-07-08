const DEFAULT_MODEL = "gemini-3.1-flash-lite";

const form = document.getElementById("settingsForm");
const apiKeyInput = document.getElementById("apiKey");
const modelInput = document.getElementById("model");
const summaryLanguageInput = document.getElementById("summaryLanguage");
const clearKeyButton = document.getElementById("clearKey");
const openLogsButton = document.getElementById("openLogs");
const status = document.getElementById("status");

loadSettings();

form.addEventListener("submit", async (event) => {
  event.preventDefault();

  const geminiApiKey = apiKeyInput.value.trim();
  const geminiModel = modelInput.value.trim() || DEFAULT_MODEL;
  const summaryLanguage = summaryLanguageInput.value || "vi";

  await chrome.storage.sync.set({ geminiApiKey, geminiModel, summaryLanguage });
  setStatus("Settings saved.");
});

clearKeyButton.addEventListener("click", async () => {
  await chrome.storage.sync.remove("geminiApiKey");
  apiKeyInput.value = "";
  setStatus("API key cleared.");
});

openLogsButton.addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("logs.html") });
});

async function loadSettings() {
  const settings = await chrome.storage.sync.get(["geminiApiKey", "geminiModel", "summaryLanguage"]);
  apiKeyInput.value = settings.geminiApiKey || "";
  modelInput.value = settings.geminiModel || DEFAULT_MODEL;
  summaryLanguageInput.value = settings.summaryLanguage || "vi";
}

function setStatus(message, isError = false) {
  status.textContent = message;
  status.classList.toggle("error", isError);
}
