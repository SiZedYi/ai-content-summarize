const MAX_INPUT_CHARS = 65000;
const MAX_INLINE_PDF_BYTES = 18 * 1024 * 1024;
const BUILD_ID = "2026-07-06-log-v3";

chrome.runtime.onMessage.addListener((message) => {
  if (!message || message.type !== "AI_SUMMARIZER_OFFSCREEN_RUN") {
    return false;
  }

  runSummary(message.job);

  return false;
});

async function runSummary(job) {
  const { jobId, apiKey, model, length, summaryLanguage, page } = job;
  await appendLog(jobId, "offscreen", "Offscreen worker received job", {
    offscreenBuildId: BUILD_ID,
    backgroundBuildId: job.buildId || "[missing]",
    model,
    length,
    summaryLanguage,
    sourceType: page.sourceType,
    textLength: page.text ? page.text.length : 0
  });
  const debug = [{
    time: Date.now(),
    message: "Offscreen worker received job",
    data: {
      model,
      length,
      summaryLanguage,
      offscreenBuildId: BUILD_ID,
      backgroundBuildId: job.buildId || "[missing]",
      sourceType: page.sourceType,
      textLength: page.text ? page.text.length : 0
    }
  }];
  try {
    let documentPart = null;

    if (page.sourceType === "PDF document") {
      await reportProgress(jobId, "Downloading PDF...");
      documentPart = await fetchPdfDocument(page.url);
      await appendLog(jobId, "pdf", "PDF loaded for inline request", {
        mimeType: documentPart.mime_type,
        base64Length: documentPart.data.length
      });
      debug.push({
        time: Date.now(),
        message: "PDF loaded",
        data: {
          base64Length: documentPart.data.length
        }
      });
    }

    await reportProgress(jobId, `Summarizing ${page.sourceType.toLowerCase()}...`);

    const summary = await callGemini({
      jobId,
      apiKey,
      model,
      length,
      summaryLanguage,
      page,
      documentPart,
      debug
    });

    await sendRuntimeMessage({
      type: "AI_SUMMARIZER_OFFSCREEN_COMPLETE",
      jobId,
      summary,
      debug
    }, jobId, debug);
  } catch (error) {
    await reportError(jobId, error.message || String(error), debug);
  }
}

async function callGemini({ jobId, apiKey, model, length, summaryLanguage, page, documentPart, debug }) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const prompt = buildPrompt({ length, summaryLanguage, page, hasDocument: Boolean(documentPart) });
  const parts = [{ text: prompt }];

  if (documentPart) {
    parts.push({
      inline_data: {
        mime_type: documentPart.mime_type,
        data: documentPart.data
      }
    });
  }

  debug.push({
    time: Date.now(),
    message: "Sending Gemini request",
    data: {
      endpoint: endpoint.replace(encodeURIComponent(model), "{model}"),
      model,
      summaryLanguage,
      promptLength: prompt.length,
      hasDocument: Boolean(documentPart),
      parts: parts.map((part) => Object.keys(part)[0])
    }
  });

  const requestBody = {
    contents: [
      {
        role: "user",
        parts
      }
    ],
    generationConfig: {
      temperature: 0.2,
      topP: 0.8
    }
  };
  const requestStartedAt = Date.now();

  await appendLog(jobId, "request", "Sending Gemini request", {
    method: "POST",
    endpoint,
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": "[redacted]"
    },
    body: sanitizeRequestBody(requestBody)
  });

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey
    },
    body: JSON.stringify(requestBody)
  });

  const responseText = await response.text();
  let payload = {};
  try {
    payload = responseText ? JSON.parse(responseText) : {};
  } catch (_error) {
    payload = {};
  }

  await appendLog(jobId, "response", "Gemini response received", {
    ok: response.ok,
    status: response.status,
    statusText: response.statusText,
    durationMs: Date.now() - requestStartedAt,
    headers: Object.fromEntries(response.headers.entries()),
    bodyText: responseText
  });

  debug.push({
    time: Date.now(),
    message: "Gemini response received",
    data: {
      ok: response.ok,
      status: response.status,
      topLevelKeys: Object.keys(payload),
      candidateCount: Array.isArray(payload.candidates) ? payload.candidates.length : 0,
      firstCandidateFinishReason: payload.candidates && payload.candidates[0] ? payload.candidates[0].finishReason : null,
      errorMessage: payload.error && payload.error.message ? payload.error.message : null,
      rawPreview: safePreview(payload)
    }
  });

  if (!response.ok) {
    const message = payload.error && payload.error.message ? payload.error.message : "Gemini request failed.";
    throw new Error(message);
  }

  const text = extractGeminiText(payload);
  if (!text) {
    throw new Error("Gemini returned an empty summary. Open Debug to inspect the raw response preview.");
  }

  return text;
}

function safePreview(payload) {
  return JSON.stringify(payload)
    .replace(/"data":"[^"]+"/g, "\"data\":\"[base64 omitted]\"")
    .slice(0, 1800);
}

function buildPrompt({ length, summaryLanguage, page, hasDocument }) {
  const lengthProfiles = {
    short: "Create a 3-bullet digest. Keep each bullet under 22 words.",
    medium: "Create 5-7 bullets plus a short action-items section.",
    deep: "Create a detailed summary with sections for TL;DR, key points, insights, caveats, and action items."
  };
  const languageProfiles = {
    vi: "Write the entire summary in Vietnamese. Translate the takeaways naturally, but keep proper nouns, product names, numbers, URLs, and technical terms accurate.",
    en: "Write the entire summary in English.",
    zh: "Write the entire summary in Simplified Chinese. Translate the takeaways naturally, but keep proper nouns, product names, numbers, URLs, and technical terms accurate."
  };

  return [
    "You are an expert research assistant for busy professionals and students.",
    "Summarize the provided content into useful takeaways without inventing facts.",
    lengthProfiles[length] || lengthProfiles.short,
    languageProfiles[summaryLanguage] || languageProfiles.vi,
    "Use clear Markdown headings and bullets. Preserve named entities, numbers, and claims when they matter.",
    "",
    `Title: ${page.title || "Untitled"}`,
    `URL: ${page.url || ""}`,
    `Source type: ${page.sourceType || "Webpage"}`,
    "",
    hasDocument ? "The document is attached as a PDF. Summarize the attached document." : "Content:",
    hasDocument ? "" : trimInputText(page.text || "")
  ].filter((line) => line !== "").join("\n");
}

function trimInputText(text) {
  if (text.length <= MAX_INPUT_CHARS) {
    return text;
  }

  const head = text.slice(0, Math.floor(MAX_INPUT_CHARS * 0.7));
  const tail = text.slice(-Math.floor(MAX_INPUT_CHARS * 0.3));
  return `${head}\n\n[Middle content trimmed for length]\n\n${tail}`;
}

function extractGeminiText(payload) {
  if (typeof payload.output_text === "string") {
    return payload.output_text.trim();
  }

  if (Array.isArray(payload.output)) {
    const outputText = payload.output
      .flatMap((item) => item.content || [])
      .map((content) => content.text || "")
      .join("\n")
      .trim();

    if (outputText) {
      return outputText;
    }
  }

  return (payload.candidates || [])
    .flatMap((candidate) => candidate.content && candidate.content.parts ? candidate.content.parts : [])
    .map((part) => part.text || "")
    .join("\n")
    .trim();
}

async function fetchPdfDocument(url) {
  const response = await fetch(url, { credentials: "include" });
  if (!response.ok) {
    throw new Error("Could not download this PDF.");
  }

  const blob = await response.blob();
  if (blob.size > MAX_INLINE_PDF_BYTES) {
    throw new Error("This PDF is too large for inline summarization.");
  }

  if (blob.type && !blob.type.toLowerCase().includes("pdf")) {
    throw new Error("The current URL did not return a PDF document.");
  }

  const buffer = await blob.arrayBuffer();
  return {
    type: "document",
    data: arrayBufferToBase64(buffer),
    mime_type: "application/pdf"
  };
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";

  for (let index = 0; index < bytes.length; index += chunkSize) {
    const chunk = bytes.subarray(index, index + chunkSize);
    binary += String.fromCharCode.apply(null, chunk);
  }

  return btoa(binary);
}

async function reportProgress(jobId, step) {
  await appendLog(jobId, "progress", step, { step });
  await sendRuntimeMessage({
    type: "AI_SUMMARIZER_OFFSCREEN_PROGRESS",
    jobId,
    step
  }, jobId, [{
    time: Date.now(),
    message: "Progress message fallback",
    data: { step }
  }]);
}

async function reportError(jobId, error, debug = []) {
  await appendLog(jobId, "error", "Offscreen worker caught error", { error });
  await sendRuntimeMessage({
    type: "AI_SUMMARIZER_OFFSCREEN_ERROR",
    jobId,
    error,
    debug: [
      ...debug,
      {
      time: Date.now(),
      message: "Offscreen worker caught error",
      data: {
        error
      }
    }]
  }, jobId, debug);
}

async function sendRuntimeMessage(message, jobId, debug = []) {
  try {
    await chrome.runtime.sendMessage(message);
  } catch (error) {
    await appendLog(jobId, "message-error", "Runtime message failed", {
      messageType: message.type,
      error: error.message || String(error)
    });
    await writeDebugFallback(jobId, [
      ...debug,
      {
        time: Date.now(),
        message: "Runtime message failed",
        data: {
          error: error.message || String(error),
          messageType: message.type
        }
      }
    ]);
  }
}

async function appendLog(jobId, phase, message, data) {
  try {
    await chrome.runtime.sendMessage({
      type: "AI_SUMMARIZER_LOG",
      event: {
        jobId,
        phase,
        message,
        data
      }
    });
  } catch (_error) {
    await appendLogFallback(jobId, phase, message, data);
  }
}

async function appendLogFallback(jobId, phase, message, data) {
  const stored = await chrome.storage.local.get("summaryLogs");
  const logs = Array.isArray(stored.summaryLogs) ? stored.summaryLogs : [];
  await chrome.storage.local.set({
    summaryLogs: [
      ...logs,
      {
        time: Date.now(),
        jobId,
        phase,
        message,
        data: sanitizeForLocalLog(data)
      }
    ].slice(-300)
  });
}

function sanitizeRequestBody(body) {
  return sanitizeForLocalLog(body);
}

function sanitizeForLocalLog(value) {
  if (Array.isArray(value)) {
    return value.map(sanitizeForLocalLog);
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
      sanitized[key] = sanitizeForLocalLog(item);
    }
  }

  return sanitized;
}

async function writeDebugFallback(jobId, debug) {
  const stored = await chrome.storage.local.get("summaryState");
  const state = stored.summaryState || {
    status: "error",
    step: "Failed",
    summary: "",
    error: "Background message failed.",
    debug: []
  };

  if (state.jobId && state.jobId !== jobId) {
    return;
  }

  await chrome.storage.local.set({
    summaryState: {
      ...state,
      status: state.status === "complete" ? state.status : "error",
      step: state.status === "complete" ? state.step : "Failed",
      error: state.error || "Background message failed.",
      debug: [
        ...(state.debug || []),
        ...debug
      ].slice(-40),
      completedAt: Date.now()
    }
  });
}
