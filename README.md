# AI Content Summarizer

A dependency-free Chrome extension that summarizes long webpages with the Gemini API. It extracts readable page text, selected text, or available YouTube captions, then returns concise Markdown takeaways.

## Features

- One-click TL;DR for the current tab
- Short, medium, and deep-dive summary lengths
- Output language selection: Vietnamese, English, or Chinese
- Model selector with `gemini-3.1-flash-lite` as the default high-volume option
- Key points, insights, and action items through Gemini prompts
- Article, blog, research page, accessible PDF URL, and YouTube transcript support
- Stored Gemini API key and configurable model
- Background summarization keeps running after the popup closes

## How The Code Works

The main pieces are:

- `manifest.json` declares the extension permissions, popup, options page, background service worker, host access, and Gemini API access.
- `popup.html` and `scripts/popup.js` render the main extension UI. The popup loads saved settings, lets the user choose summary length, model, and output language, then sends a summary job to the background service worker.
- `scripts/background.js` owns the current summary job state. It validates the Gemini API key, detects PDF tabs, injects the content script for normal webpages, stores progress in `chrome.storage.local`, and hands long-running work to the offscreen document.
- `scripts/content.js` runs inside the active tab only when requested. It extracts YouTube captions when available, otherwise prefers selected text, then readable article-like content, and finally visible page text as a fallback.
- `offscreen.html` and `scripts/offscreen.js` run the Gemini request outside the popup lifecycle. This lets summarization continue even if the popup closes. The offscreen worker also downloads small accessible PDFs and sends them to Gemini as inline PDF data.
- `options.html` and `scripts/options.js` provide persistent settings for the API key, default model, and default output language.
- `logs.html` and `scripts/logs.js` display local request, response, progress, and error events for debugging.

Runtime flow:

1. The user opens the popup, chooses settings, and clicks `Summarize`.
2. The popup sends `AI_SUMMARIZER_START` to the background service worker with the active tab metadata and selected options.
3. The background worker creates a job record in `chrome.storage.local` under `summaryState`.
4. For PDF URLs, the background worker creates a PDF source payload directly. For other pages, it injects `scripts/content.js` and asks it to extract readable content.
5. The background worker creates or reuses the offscreen document, then sends it `AI_SUMMARIZER_OFFSCREEN_RUN`.
6. The offscreen worker builds a Gemini prompt from the selected length, language, page metadata, and extracted text or PDF attachment.
7. The offscreen worker calls `https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent` with the saved API key.
8. The offscreen worker sends progress, success, or error messages back to the background worker.
9. The background worker updates `summaryState`; the popup listens for storage changes and re-renders the latest status, debug data, and Markdown summary.
10. Debug events are also stored in `summaryLogs`, capped to the latest 300 events. API keys are redacted and large PDF base64 payloads are omitted from logs.

## Load In Chrome

1. Open `chrome://extensions`.
2. Enable `Developer mode`.
3. Choose `Load unpacked`.
4. Select this project folder: `D:\ai-content-summarize`.
5. Open the extension popup and save your Gemini API key.

After code or manifest changes, click the extension's reload button in `chrome://extensions`.

## Notes

- Default model: `gemini-3.1-flash-lite`.
- Accessible PDF URLs are sent to Gemini as inline PDF documents. Very large PDFs should use a backend and the Gemini Files API.
- Summaries run in an offscreen background document, so closing the popup does not cancel the current request.
- Some protected browser pages and embedded PDF viewers block extension text extraction.
- For best YouTube results, use videos with captions or transcripts available.
- API keys are stored in Chrome sync storage. For team or production distribution, proxy Gemini requests through a backend instead of shipping direct key usage in the browser.

## Debugging

- Open the popup and click `Debug` to inspect the latest job events.
- Open the popup and click `Logs` to inspect the full local request/response event log.
- The debug log includes the selected model, extracted text length, Gemini response status, finish reason, and a redacted raw response preview.
- Use `Copy` inside the debug panel when reporting API or parsing issues.
- The Logs page stores full local request/response events in `chrome.storage.local`. API keys are redacted and inline PDF base64 is omitted.
