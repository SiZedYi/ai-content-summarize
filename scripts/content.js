(() => {
  if (window.__aiContentSummarizerLoaded) {
    return;
  }

  window.__aiContentSummarizerLoaded = true;

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== "AI_SUMMARIZER_EXTRACT") {
      return false;
    }

    extractPageContent()
      .then((payload) => sendResponse(payload))
      .catch((error) => sendResponse({ error: error.message || String(error) }));

    return true;
  });

  async function extractPageContent() {
    const metadata = {
      title: document.title || "",
      url: location.href,
      site: location.hostname.replace(/^www\./, "")
    };

    if (isYouTubeWatchPage()) {
      const transcript = await extractYouTubeTranscript();
      if (transcript.text.length > 500) {
        return {
          ...metadata,
          sourceType: "YouTube transcript",
          text: transcript.text
        };
      }
    }

    const selectedText = normalizeText(String(window.getSelection ? window.getSelection() : ""));
    if (selectedText.length > 500) {
      return {
        ...metadata,
        sourceType: "Selected text",
        text: selectedText
      };
    }

    const readableText = getReadablePageText();
    if (readableText.length < 500) {
      const fallbackText = normalizeText(document.body ? document.body.innerText : "");
      return {
        ...metadata,
        sourceType: "Visible page text",
        text: fallbackText
      };
    }

    return {
      ...metadata,
      sourceType: "Readable page text",
      text: readableText
    };
  }

  function getReadablePageText() {
    const candidates = Array.from(document.querySelectorAll("article, main, [role='main'], .post, .entry-content, .article, body"));
    const scored = candidates
      .map((node) => ({ node, score: scoreReadableNode(node) }))
      .sort((a, b) => b.score - a.score);

    const bestNode = scored[0] ? scored[0].node : document.body;
    return collectTextBlocks(bestNode || document.body);
  }

  function scoreReadableNode(node) {
    if (!node) {
      return 0;
    }

    const textLength = normalizeText(node.innerText || "").length;
    const paragraphs = node.querySelectorAll("p, li, blockquote").length;
    const headings = node.querySelectorAll("h1, h2, h3").length;
    return textLength + paragraphs * 120 + headings * 80;
  }

  function collectTextBlocks(root) {
    if (!root) {
      return "";
    }

    const selectors = [
      "h1",
      "h2",
      "h3",
      "p",
      "li",
      "blockquote",
      "pre",
      "td"
    ].join(",");

    const blocks = Array.from(root.querySelectorAll(selectors))
      .filter(isVisible)
      .map((node) => normalizeText(node.innerText || node.textContent || ""))
      .filter((text) => text.length > 30);

    const deduped = [];
    const seen = new Set();
    for (const block of blocks) {
      const key = block.toLowerCase().slice(0, 160);
      if (!seen.has(key)) {
        seen.add(key);
        deduped.push(block);
      }
    }

    return normalizeText(deduped.join("\n\n"));
  }

  function isVisible(node) {
    const style = window.getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
  }

  function isYouTubeWatchPage() {
    return location.hostname.includes("youtube.com") && location.pathname === "/watch";
  }

  async function extractYouTubeTranscript() {
    const playerResponse = findYouTubePlayerResponse();
    const tracks = playerResponse
      && playerResponse.captions
      && playerResponse.captions.playerCaptionsTracklistRenderer
      && playerResponse.captions.playerCaptionsTracklistRenderer.captionTracks;

    if (!Array.isArray(tracks) || tracks.length === 0) {
      return { text: "" };
    }

    const preferredTrack = tracks.find((track) => /^en\b/i.test(track.languageCode || ""))
      || tracks.find((track) => track.kind !== "asr")
      || tracks[0];

    const url = new URL(preferredTrack.baseUrl);
    url.searchParams.set("fmt", "json3");

    const response = await fetch(url.toString(), { credentials: "include" });
    if (!response.ok) {
      return { text: "" };
    }

    const rawText = await response.text();
    const transcriptText = rawText.trim().startsWith("{")
      ? parseYouTubeJsonTranscript(JSON.parse(rawText))
      : parseYouTubeXmlTranscript(rawText);

    return { text: transcriptText };
  }

  function findYouTubePlayerResponse() {
    const scripts = Array.from(document.scripts);
    for (const script of scripts) {
      const text = script.textContent || "";
      const markerIndex = text.indexOf("ytInitialPlayerResponse");
      if (markerIndex === -1) {
        continue;
      }

      const jsonText = extractJsonObjectAfter(text, markerIndex);
      if (!jsonText) {
        continue;
      }

      try {
        return JSON.parse(jsonText);
      } catch (_error) {
        continue;
      }
    }

    return null;
  }

  function extractJsonObjectAfter(source, startIndex) {
    const firstBrace = source.indexOf("{", startIndex);
    if (firstBrace === -1) {
      return "";
    }

    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let index = firstBrace; index < source.length; index += 1) {
      const char = source[index];

      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (char === "\\") {
          escaped = true;
        } else if (char === "\"") {
          inString = false;
        }
        continue;
      }

      if (char === "\"") {
        inString = true;
      } else if (char === "{") {
        depth += 1;
      } else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          return source.slice(firstBrace, index + 1);
        }
      }
    }

    return "";
  }

  function parseYouTubeJsonTranscript(payload) {
    const lines = [];
    for (const event of payload.events || []) {
      const text = (event.segs || [])
        .map((segment) => segment.utf8 || "")
        .join("")
        .replace(/\s+/g, " ")
        .trim();

      if (text) {
        lines.push(text);
      }
    }

    return normalizeText(lines.join(" "));
  }

  function parseYouTubeXmlTranscript(xmlText) {
    const documentXml = new DOMParser().parseFromString(xmlText, "text/xml");
    const lines = Array.from(documentXml.querySelectorAll("text"))
      .map((node) => normalizeText(node.textContent || ""))
      .filter(Boolean);

    return normalizeText(lines.join(" "));
  }

  function normalizeText(text) {
    return text
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
})();
