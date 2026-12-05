// Ad Copy AI Assistant - side panel logic V2.4 (HLS extraction)

let currentPageContent = null;
let selectedImages = new Set();
let apiKey = '';
let selectedModel = 'qwen3.5-flash';
let apiBaseUrl = 'https://api.openai.com/v1'; 
let promptTemplates = [];
let abortController = null;
let editingTemplateIndex = -1; // Index of the template being edited
let localAttachments = []; // Attachments [{id, type:'image'|'video', name, dataUrl?, url?, mime}]
let attachmentSeq = 0;
let videoPageUrl = ''; // Page URL captured with the video, used as a spoofed Referer
let videoPageTabId = null; // Tab id used to read the video with the page's cookies and cache
let refererRuleSeq = 9000; // Starting id for dynamic header rules (above the static rules)

// Bailian requires inline Base64 under 10MB, about 7MB of raw bytes
// For larger files use + Link (qwen3.7-plus accepts a video URL up to 2GB)
const MAX_LOCAL_FILE_SIZE = 7 * 1024 * 1024;
const MAX_ENCODED_SIZE = 10 * 1024 * 1024;
// Bailian temporary storage hard cap is 1GB; the live limit comes from getPolicy max_file_size_mb
const OSS_UPLOAD_HARD_CAP = 1024 * 1024 * 1024;
const OSS_UPLOAD_DEFAULT = 100 * 1024 * 1024;
let maxOssUploadSize = OSS_UPLOAD_DEFAULT;
const VIDEO_EXT_RE = /\.(mp4|mov|m4v|avi|webm|mkv|flv|wmv|mpeg|mpg|3gp)(\?|#|$)/i;
// Shared cap for page extraction and the API request
const MAX_PAGE_IMAGES = 50;

// DOM elements
const elements = {
  settingsBtn: document.getElementById('settingsBtn'),
  settingsPanel: document.getElementById('settingsPanel'),
  baseUrl: document.getElementById('baseUrl'),
  apiKey: document.getElementById('apiKey'),
  modelSelect: document.getElementById('modelSelect'),
  saveSettings: document.getElementById('saveSettings'),
  closeSettings: document.getElementById('closeSettings'),
  readPage: document.getElementById('readPage'),
  addSelection: document.getElementById('addSelection'),
  statusText: document.getElementById('statusText'),
  contentEmpty: document.getElementById('contentEmpty'),
  contentArea: document.getElementById('contentArea'),
  contentBadge: document.getElementById('contentBadge'),
  pageTitle: document.getElementById('pageTitle'),
  pageText: document.getElementById('pageText'),
  imageCount: document.getElementById('imageCount'),
  imageGallery: document.getElementById('imageGallery'),
  clearContent: document.getElementById('clearContent'),
  deleteSelectedImages: document.getElementById('deleteSelectedImages'),
  chatArea: document.getElementById('chatArea'),
  messages: document.getElementById('messages'),
  userInput: document.getElementById('userInput'),
  sendBtn: document.getElementById('sendBtn'),
  stopBtn: document.getElementById('stopBtn'),
  templateBtn: document.getElementById('templateBtn'),
  templatePanel: document.getElementById('templatePanel'),
  closeTemplate: document.getElementById('closeTemplate'),
  templateList: document.getElementById('templateList'),
  templateName: document.getElementById('templateName'),
  templateText: document.getElementById('templateText'),
  saveTemplate: document.getElementById('saveTemplate'),
  clearChat: document.getElementById('clearChat'),
  attachBtn: document.getElementById('attachBtn'),
  localFileInput: document.getElementById('localFileInput'),
  attachmentBar: document.getElementById('attachmentBar'),
  urlBtn: document.getElementById('urlBtn'),
  urlBar: document.getElementById('urlBar'),
  urlType: document.getElementById('urlType'),
  urlInput: document.getElementById('urlInput'),
  urlAddBtn: document.getElementById('urlAddBtn'),
  extractVideos: document.getElementById('extractVideos'),
  videoPickPanel: document.getElementById('videoPickPanel'),
  videoPickList: document.getElementById('videoPickList'),
  closeVideoPick: document.getElementById('closeVideoPick'),
  exportSettings: document.getElementById('exportSettings'),
  importSettings: document.getElementById('importSettings'),
  importSettingsFile: document.getElementById('importSettingsFile'),
  inputResizeHandle: document.getElementById('inputResizeHandle')
};

const INPUT_HEIGHT_MIN = 60;
const INPUT_HEIGHT_MAX = 400;

// Startup
document.addEventListener('DOMContentLoaded', async () => {
  await loadSettings();
  await loadTemplates();
  setupEventListeners();
  setupInputResize();
  updateContentFromStorage();
});

// Drop blank lines
function cleanEmptyLines(text) {
  if (!text) return '';
  return text.split('\n')
             .map(line => line.trim())
             .filter(line => line.length > 0)
             .join('\n');
}

// Load settings: browser storage first, then config.json in the extension folder
async function loadSettings() {
  const stored = await new Promise((resolve) => {
    chrome.storage.local.get(['apiKey', 'model', 'baseUrl', 'promptTemplates', 'maxOssUploadSize', 'maxOssUploadModel'], resolve);
  });

  // If storage is empty (for example after an extension id change), read config.json
  let fileConfig = {};
  if (!stored.apiKey || !stored.baseUrl || !stored.model || !stored.promptTemplates) {
    fileConfig = await loadConfigFile();
  }

  apiKey = stored.apiKey || fileConfig.apiKey || '';
  selectedModel = stored.model || fileConfig.model || 'qwen3.5-flash';
  apiBaseUrl = stored.baseUrl || fileConfig.baseUrl || 'https://api.openai.com/v1';

  elements.apiKey.value = apiKey;
  elements.modelSelect.value = selectedModel;
  elements.baseUrl.value = apiBaseUrl;

  // Reuse the last probed upload limit when the model is unchanged
  if (stored.maxOssUploadModel === selectedModel && stored.maxOssUploadSize > 0) {
    maxOssUploadSize = Math.min(stored.maxOssUploadSize, OSS_UPLOAD_HARD_CAP);
  }

  let restored = false;
  // Write model settings recovered from the file back into storage
  if (apiKey && !stored.apiKey) {
    await chrome.storage.local.set({ apiKey, model: selectedModel, baseUrl: apiBaseUrl });
    restored = true;
  }
  // Restore prompt templates only when storage has none
  if (!stored.promptTemplates && Array.isArray(fileConfig.promptTemplates) && fileConfig.promptTemplates.length > 0) {
    await chrome.storage.local.set({ promptTemplates: fileConfig.promptTemplates });
    restored = true;
  }
  if (restored) showStatus('Restored settings from config.json', 'success');

  // Quietly refresh the temporary upload limit for the current model
  refreshOssUploadLimit({ silent: true }).catch(() => {});
}

// Read config.json from the extension folder; ignore a missing or invalid file
async function loadConfigFile() {
  try {
    const resp = await fetch(chrome.runtime.getURL('config.json'));
    if (!resp.ok) return {};
    const cfg = await resp.json();
    return (cfg && typeof cfg === 'object') ? cfg : {};
  } catch (e) {
    return {};
  }
}

function ossLimitLabel() {
  return Math.round(maxOssUploadSize / 1024 / 1024) + 'MB';
}

function isBailianEndpoint() {
  return !!(apiBaseUrl && apiBaseUrl.includes('aliyuncs.com'));
}

/**
 * Probe getPolicy and keep min(model limit, 1GB)
 * @returns {Promise<number>} size in bytes
 */
async function refreshOssUploadLimit(options = {}) {
  const silent = !!options.silent;
  if (!apiKey) {
    if (!silent) showStatus('Enter an API key before checking the upload limit', 'error');
    return maxOssUploadSize;
  }
  if (!isBailianEndpoint()) {
    maxOssUploadSize = OSS_UPLOAD_DEFAULT;
    if (!silent) showStatus('Not a Bailian endpoint. Temporary upload limit stays at the default of ' + ossLimitLabel(), 'info');
    return maxOssUploadSize;
  }

  const policyResp = await fetch(
    `https://dashscope.aliyuncs.com/api/v1/uploads?action=getPolicy&model=${encodeURIComponent(selectedModel)}`,
    { headers: { 'Authorization': `Bearer ${apiKey}` } }
  );
  if (!policyResp.ok) {
    const errText = await policyResp.text().catch(() => '');
    throw new Error(`Upload-limit check failed HTTP ${policyResp.status}${errText ? ': ' + errText.slice(0, 120) : ''}`);
  }
  const policyJson = await policyResp.json();
  const p = policyJson && policyJson.data;
  if (!p) throw new Error('Upload-limit check failed: unexpected credential response');

  let mb = parseInt(p.max_file_size_mb, 10);
  if (!Number.isFinite(mb) || mb <= 0) mb = Math.round(OSS_UPLOAD_DEFAULT / 1024 / 1024);
  // Official hard cap is 1GB; a larger credential is clamped to 1GB
  const bytes = Math.min(mb * 1024 * 1024, OSS_UPLOAD_HARD_CAP);
  maxOssUploadSize = bytes;
  await chrome.storage.local.set({
    maxOssUploadSize: bytes,
    maxOssUploadModel: selectedModel
  });
  if (!silent) {
    showStatus(`Temporary upload limit for this model: ${ossLimitLabel()} (platform cap 1GB)`, 'success');
  }
  return maxOssUploadSize;
}

// Load prompt templates
async function loadTemplates() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['promptTemplates'], (result) => {
      if (result.promptTemplates) {
        promptTemplates = result.promptTemplates;
        renderTemplateList();
      }
      resolve();
    });
  });
}

// Render the template list
function renderTemplateList() {
  if (promptTemplates.length === 0) {
    elements.templateList.innerHTML = '<div class="empty-tip">No templates yet. Add one below, or import a config in Settings.</div>';
    return;
  }

  elements.templateList.innerHTML = promptTemplates.map((template, index) => 
    `<div class="template-item" data-index="${index}">
      <div class="template-item-info">
        <div class="template-item-name">${escapeHtml(template.name)}</div>
      </div>
      <div class="template-item-actions">
        <button class="t-btn use" data-index="${index}">Use</button>
        <button class="t-btn edit" data-index="${index}">Edit</button>
        <button class="t-btn del" data-index="${index}">Delete</button>
      </div>
    </div>`
  ).join('');

  // Bind Use (inline handlers are blocked by CSP)
  elements.templateList.querySelectorAll('.t-btn.use').forEach(btn => {
    btn.addEventListener('click', function(e) {
      e.stopPropagation();
      elements.userInput.value = promptTemplates[parseInt(this.dataset.index)].text;
      elements.userInput.focus();
      elements.templatePanel.classList.add('hidden');
    });
  });

  // Bind Edit
  elements.templateList.querySelectorAll('.t-btn.edit').forEach(btn => {
    btn.addEventListener('click', function(e) {
      e.stopPropagation();
      const idx = parseInt(this.dataset.index);
      editingTemplateIndex = idx;
      elements.templateName.value = promptTemplates[idx].name;
      elements.templateText.value = promptTemplates[idx].text;
      elements.saveTemplate.textContent = "Update this template";
    });
  });

  // Bind Delete
  elements.templateList.querySelectorAll('.t-btn.del').forEach(btn => {
    btn.addEventListener('click', async function(e) {
      e.stopPropagation();
      promptTemplates.splice(parseInt(this.dataset.index), 1);
      await chrome.storage.local.set({ promptTemplates });
      renderTemplateList();
    });
  });
}

// Switch tabs
function switchTab(tabName) {
  document.querySelectorAll('.tab-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.tab === tabName));
  document.querySelectorAll('.tab-panel').forEach(panel => panel.classList.toggle('active', panel.id === tabName + 'Tab'));
}

// Restore collected page content from storage
function updateContentFromStorage() {
  chrome.storage.local.get(['pageContent'], (result) => {
    if (result.pageContent) {
      currentPageContent = result.pageContent;
      displayPageContent(currentPageContent);
    }
  });
}

// Drag the input taller; the height is remembered
function setupInputResize() {
  const handle = elements.inputResizeHandle;
  const textarea = elements.userInput;
  if (!handle || !textarea) return;

  chrome.storage.local.get(['inputHeight'], (result) => {
    if (result.inputHeight) {
      const h = Math.min(INPUT_HEIGHT_MAX, Math.max(INPUT_HEIGHT_MIN, result.inputHeight));
      textarea.style.height = h + 'px';
    }
  });

  let startY = 0;
  let startHeight = 0;

  const onMove = (e) => {
    const delta = startY - e.clientY;
    const h = Math.min(INPUT_HEIGHT_MAX, Math.max(INPUT_HEIGHT_MIN, startHeight + delta));
    textarea.style.height = h + 'px';
  };

  const onUp = () => {
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    chrome.storage.local.set({ inputHeight: textarea.offsetHeight });
  };

  handle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    startY = e.clientY;
    startHeight = textarea.offsetHeight;
    document.body.style.cursor = 'ns-resize';
    document.body.style.userSelect = 'none';
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}

// Bind events
function setupEventListeners() {
  // Settings
  elements.settingsBtn.addEventListener('click', () => elements.settingsPanel.classList.toggle('hidden'));
  elements.closeSettings.addEventListener('click', () => elements.settingsPanel.classList.add('hidden'));
  elements.saveSettings.addEventListener('click', async () => {
    apiKey = elements.apiKey.value.trim();
    selectedModel = elements.modelSelect.value.trim() || 'qwen3.5-flash';
    apiBaseUrl = elements.baseUrl.value.trim() || 'https://api.openai.com/v1';
    if (!apiKey) { showStatus('Enter an API key', 'error'); return; }
    await chrome.storage.local.set({ apiKey, model: selectedModel, baseUrl: apiBaseUrl });
    showStatus('Settings saved. Checking the temporary upload limit...', 'loading');
    try {
      await refreshOssUploadLimit({ silent: false });
    } catch (e) {
      showStatus('Settings saved, but the upload-limit check failed: ' + e.message, 'error');
      return;
    }
    setTimeout(() => elements.settingsPanel.classList.add('hidden'), 1200);
  });

  // Read page and add selection
  elements.readPage.addEventListener('click', readCurrentPage);
  elements.addSelection.addEventListener('click', addSelectedContent);

  // Clear collected content
  elements.clearContent.addEventListener('click', () => {
    currentPageContent = null;
    selectedImages.clear();
    chrome.storage.local.remove(['pageContent']);
    elements.contentEmpty.classList.remove('hidden');
    elements.contentArea.classList.add('hidden');
    updateImageCounters();
    showStatus('Library cleared', 'info');
  });

  // Delete selected images
  elements.deleteSelectedImages.addEventListener('click', () => {
    if (!currentPageContent || selectedImages.size === 0) return;
    currentPageContent.images = currentPageContent.images.filter((_, i) => !selectedImages.has(i));
    selectedImages.clear();
    savePageContent();
    renderImageGallery();
    updateImageCounters();
    showStatus('Selected images deleted', 'success');
  });

  // Clear chat
  if (elements.clearChat) {
    elements.clearChat.addEventListener('click', () => {
      elements.messages.innerHTML = '<div class="message system"><div class="message-content">Ready. You can send text, images, and video together.</div></div>';
    });
  }

  // Switch tabs
  document.querySelectorAll('.tab-btn').forEach(btn => btn.addEventListener('click', function() { switchTab(this.dataset.tab); }));

  // Save edits
  if(elements.pageTitle) elements.pageTitle.addEventListener('input', () => { if (currentPageContent) { currentPageContent.title = elements.pageTitle.value; savePageContent(); }});
  if(elements.pageText) elements.pageText.addEventListener('input', () => { if (currentPageContent) { currentPageContent.text = elements.pageText.value; savePageContent(); }});

  // Send chat
  elements.sendBtn.addEventListener('click', sendMessage);
  elements.userInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }});
  elements.stopBtn.addEventListener('click', () => { if (abortController) { abortController.abort(); }});

  // Template panel
  elements.templateBtn.addEventListener('click', () => elements.templatePanel.classList.toggle('hidden'));
  elements.closeTemplate.addEventListener('click', () => {
    elements.templatePanel.classList.add('hidden');
    editingTemplateIndex = -1;
    elements.saveTemplate.textContent = "Save / update template";
    elements.templateName.value = "";
    elements.templateText.value = "";
  });
  
  // Add or update a template
  elements.saveTemplate.addEventListener('click', async () => {
    var name = elements.templateName.value.trim();
    var text = elements.templateText.value.trim();
    if (!name || !text) { showStatus('Enter a name and the prompt text', 'error'); return; }

    if (editingTemplateIndex > -1) {
      promptTemplates[editingTemplateIndex] = { name, text };
      editingTemplateIndex = -1;
      elements.saveTemplate.textContent = "Save / update template";
    } else {
      promptTemplates.push({ name, text });
    }
    await chrome.storage.local.set({ promptTemplates });
    renderTemplateList();
    elements.templateName.value = '';
    elements.templateText.value = '';
    showStatus('Template saved', 'success');
  });

  // Local image or video upload
  if (elements.attachBtn) {
    elements.attachBtn.addEventListener('click', () => elements.localFileInput.click());
  }
  if (elements.localFileInput) {
    elements.localFileInput.addEventListener('change', handleLocalFiles);
  }

  // Public image or video URL
  if (elements.urlBtn) {
    elements.urlBtn.addEventListener('click', () => {
      elements.urlBar.classList.toggle('hidden');
      if (!elements.urlBar.classList.contains('hidden')) elements.urlInput.focus();
    });
  }
  if (elements.urlAddBtn) {
    elements.urlAddBtn.addEventListener('click', addUrlAttachment);
  }
  if (elements.urlInput) {
    elements.urlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); addUrlAttachment(); }
    });
  }

  // Extract video from the page
  if (elements.extractVideos) {
    elements.extractVideos.addEventListener('click', extractVideosFromPage);
  }
  if (elements.closeVideoPick) {
    elements.closeVideoPick.addEventListener('click', () => elements.videoPickPanel.classList.add('hidden'));
  }

  // Export model settings and prompt templates as config.json
  if (elements.exportSettings) {
    elements.exportSettings.addEventListener('click', () => {
      const cfg = {
        '_note': 'Sample config: model settings and prompt templates. The extension reads this file when storage is empty. Copy it to config.json and fill in your own API key. Do not commit that file.',
        baseUrl: apiBaseUrl,
        apiKey: apiKey,
        model: selectedModel,
        promptTemplates: promptTemplates
      };
      const blob = new Blob([JSON.stringify(cfg, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'config.json';
      a.click();
      URL.revokeObjectURL(url);
      showStatus('Config exported (model settings and prompt templates)', 'success');
    });
  }

  // Import a full config, including the old template-array backup
  if (elements.importSettings) {
    elements.importSettings.addEventListener('click', () => elements.importSettingsFile.click());
  }
  if (elements.importSettingsFile) {
    elements.importSettingsFile.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async (event) => {
        try {
          const cfg = JSON.parse(event.target.result);
          if (Array.isArray(cfg)) {
            // Old prompts_backup_*.json format: templates only
            mergeTemplates(cfg);
            await chrome.storage.local.set({ promptTemplates });
            renderTemplateList();
            showStatus('Imported prompt templates (legacy format)', 'success');
          } else if (cfg && typeof cfg === 'object') {
            if (cfg.apiKey) { apiKey = cfg.apiKey; elements.apiKey.value = apiKey; }
            if (cfg.model) { selectedModel = cfg.model; elements.modelSelect.value = selectedModel; }
            if (cfg.baseUrl) { apiBaseUrl = cfg.baseUrl; elements.baseUrl.value = apiBaseUrl; }
            if (Array.isArray(cfg.promptTemplates)) mergeTemplates(cfg.promptTemplates);
            await chrome.storage.local.set({ apiKey, model: selectedModel, baseUrl: apiBaseUrl, promptTemplates });
            renderTemplateList();
            showStatus('Config imported. Checking the temporary upload limit...', 'loading');
            try {
              await refreshOssUploadLimit({ silent: false });
            } catch (e) {
              showStatus('Config imported, but the upload-limit check failed: ' + e.message, 'error');
            }
          } else {
            throw new Error('Invalid format');
          }
        } catch (err) {
          showStatus('Import failed. The JSON is invalid.', 'error');
        }
        elements.importSettingsFile.value = '';
      };
      reader.readAsText(file);
    });
  }
}

// Merge templates: an imported template replaces one with the same name
function mergeTemplates(imported) {
  imported.forEach(t => {
    if (!t || !t.name || !t.text) return;
    const idx = promptTemplates.findIndex(p => p.name === t.name);
    if (idx > -1) {
      promptTemplates[idx] = { name: t.name, text: t.text };
    } else {
      promptTemplates.push({ name: t.name, text: t.text });
    }
  });
}

// ------------------------
// Local image and video attachments
// ------------------------

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Failed to read the file'));
    reader.readAsDataURL(file);
  });
}

async function handleLocalFiles(e) {
  const files = Array.from(e.target.files || []);
  if (files.length === 0) return;

  let added = 0;
  for (const file of files) {
    const isImage = file.type.startsWith('image/');
    const isVideo = file.type.startsWith('video/');
    if (!isImage && !isVideo) {
      showStatus(`Skipped an unsupported file: ${file.name}`, 'error');
      continue;
    }
    if (file.size > MAX_LOCAL_FILE_SIZE) {
      showStatus(`${file.name} exceeds 7MB (inline file limit). For a larger file, use + Link with a public URL.`, 'error');
      continue;
    }
    try {
      showStatus(`Loading ${file.name}...`, 'loading');
      const dataUrl = await fileToDataUrl(file);
      // The API requires Base64 under 10MB
      if (dataUrl.length > MAX_ENCODED_SIZE) {
        showStatus(`${file.name} exceeds 10MB after encoding. Skipped. Compress it or use + Link.`, 'error');
        continue;
      }
      localAttachments.push({
        id: ++attachmentSeq,
        type: isVideo ? 'video' : 'image',
        name: file.name,
        mime: file.type,
        dataUrl: dataUrl
      });
      added++;
    } catch (err) {
      showStatus(`Failed to load ${file.name}`, 'error');
    }
  }

  elements.localFileInput.value = '';
  renderAttachmentBar();
  if (added > 0) showStatus(`Added ${added} local file(s)`, 'success');
}

// Add a public URL (qwen3.7-plus accepts a video URL up to 2GB / 2 hours)
function addUrlAttachment() {
  const url = elements.urlInput.value.trim();
  if (!url) return;
  if (!/^https?:\/\//i.test(url)) {
    showStatus('Enter a public URL that starts with http:// or https://', 'error');
    return;
  }
  let type = elements.urlType.value;
  if (type === 'auto') type = VIDEO_EXT_RE.test(url) ? 'video' : 'image';

  localAttachments.push({
    id: ++attachmentSeq,
    type: type,
    name: url,
    mime: '',
    url: url
  });
  elements.urlInput.value = '';
  elements.urlType.value = 'auto';
  elements.urlBar.classList.add('hidden');
  renderAttachmentBar();
  showStatus(type === 'video' ? 'Video link added' : 'Image link added', 'success');
}

// ------------------------
// Extract page video, including signed-in files and HLS segment merge
// ------------------------

// In-page script: scan the DOM, player instances, resource timing, and source for video URLs
function findVideoUrlsInPage() {
  const found = new Map(); // url -> source label
  const VIDEO_RE = /\.(mp4|mov|m4v|webm|flv|mkv|m3u8)(\?|#|$)/i;
  const MEDIA_URL_RE = /https?:\/\/[^"'\s<>\\]+?\.(?:mp4|mov|m4v|webm|m3u8)(?:\?[^"'\s<>\\]*)?/gi;

  const add = (u, from) => {
    if (!u || typeof u !== 'string') return;
    if (u.startsWith('blob:')) { if (!found.has(u)) found.set(u, from); return; }
    try { u = new URL(u, location.href).href; } catch (e) { return; }
    if (!/^https?:/i.test(u)) return;
    if (!found.has(u)) found.set(u, from);
  };

  // 1. video / source elements
  document.querySelectorAll('video').forEach(v => {
    if (v.currentSrc) add(v.currentSrc, v.currentSrc.startsWith('blob:') ? 'Player (MSE)' : 'Player');
    if (v.src && v.src !== v.currentSrc) add(v.src, v.src.startsWith('blob:') ? 'Player (MSE)' : 'Player');
    v.querySelectorAll('source').forEach(s => add(s.src, 'Player'));
    // hls.js may keep the original playlist on the video element
    try {
      if (v.hls && v.hls.url) add(v.hls.url, 'HLS player');
      if (v._hls && v._hls.url) add(v._hls.url, 'HLS player');
    } catch (e) {}
  });

  // 2. Real source on video.js / TCPlayer (often m3u8 while the DOM only has blob:)
  try {
    document.querySelectorAll('.video-js, [id*="tcplayer"], [id*="player"]').forEach(el => {
      const id = el.id;
      let player = el.player;
      if (!player && id && window.videojs && typeof window.videojs.getPlayer === 'function') {
        try { player = window.videojs.getPlayer(id); } catch (e) {}
      }
      if (!player) return;
      try {
        if (typeof player.currentSource === 'function') {
          const srcObj = player.currentSource();
          if (srcObj && srcObj.src) add(srcObj.src, 'Player source');
        }
      } catch (e) {}
      try {
        if (typeof player.currentSrc === 'function') {
          const cs = player.currentSrc();
          if (cs) add(cs, 'Player source');
        }
      } catch (e) {}
      try {
        if (typeof player.src === 'function') {
          const s = player.src();
          if (typeof s === 'string') add(s, 'Player source');
          else if (s && s.src) add(s.src, 'Player source');
        }
      } catch (e) {}
      try {
        const cacheSrc = player.cache_ && player.cache_.src;
        if (cacheSrc) add(cacheSrc, 'Player source');
        const sources = player.cache_ && player.cache_.sources;
        if (Array.isArray(sources)) sources.forEach(s => s && s.src && add(s.src, 'Player source'));
      } catch (e) {}
    });
  } catch (e) {}

  // Scan common global TCPlayer variables
  try {
    Object.keys(window).forEach(k => {
      if (!/^tcplayer/i.test(k)) return;
      const p = window[k];
      if (!p || typeof p !== 'object') return;
      try {
        if (typeof p.currentSource === 'function') {
          const s = p.currentSource();
          if (s && s.src) add(s.src, 'TCPlayer');
        }
      } catch (e) {}
      try {
        if (typeof p.currentSrc === 'function') {
          const s = p.currentSrc();
          if (s) add(s, 'TCPlayer');
        }
      } catch (e) {}
    });
  } catch (e) {}

  // 3. Resource timing (m3u8/mp4 fetched by XHR or fetch)
  try {
    performance.getEntriesByType('resource').forEach(e => {
      if (VIDEO_RE.test(e.name) || e.initiatorType === 'video' || e.initiatorType === 'media') {
        add(e.name, 'Network');
      }
    });
  } catch (e) {}

  // 4. Video URLs embedded in the page source
  const html = document.documentElement.innerHTML
    .replace(/\\u002F/gi, '/')
    .replace(/\\\//g, '/');
  let m, count = 0;
  MEDIA_URL_RE.lastIndex = 0;
  while ((m = MEDIA_URL_RE.exec(html)) !== null && count < 300) {
    add(m[0], 'Page source');
    count++;
  }

  return Array.from(found, ([url, from]) => ({ url, from })).slice(0, 40);
}

// Prefer m3u8 over blob, drop lone .ts segments, and drop variant playlists when a Tencent adp master exists
function refineVideoCandidates(candidates) {
  const isM3u8 = (u) => /\.m3u8(\?|#|$)/i.test(u);
  const isTsSeg = (u) => /\.ts(\?|#|$)/i.test(u) && !isM3u8(u);
  const isBlob = (u) => u.startsWith('blob:');
  const isVariant = (u) => /video_\d+_\d+\.m3u8/i.test((u.split('?')[0] || ''));
  const isAdpMaster = (u) => /adp\./i.test(u);

  let list = (candidates || []).filter(c => c && c.url && !isTsSeg(c.url));
  if (list.some(c => isM3u8(c.url))) {
    list = list.filter(c => !isBlob(c.url));
  }
  if (list.some(c => isAdpMaster(c.url))) {
    list = list.filter(c => !isVariant(c.url));
  }
  return list.slice(0, 30);
}

async function extractVideosFromPage() {
  showStatus('Scanning the page for video...', 'loading');
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    videoPageUrl = tab.url || '';
    videoPageTabId = tab.id;
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: findVideoUrlsInPage
    });
    let candidates = refineVideoCandidates((results && results[0] && results[0].result) || []);
    if (candidates.length === 0) {
      elements.videoPickPanel.classList.add('hidden');
      showStatus('No video URL found. If this is a stream, press play, then extract again.', 'error');
      return;
    }

    showStatus(`Found ${candidates.length} URL(s). Checking access...`, 'loading');
    await Promise.all(candidates.map(async c => {
      c.isBlob = c.url.startsWith('blob:');
      c.isM3u8 = /\.m3u8(\?|#|$)/i.test(c.url);
      if (c.isBlob) { c.access = 'cache'; return; }
      // m3u8 URLs are usually signed, so they are downloaded and merged locally
      if (c.isM3u8) { c.access = 'm3u8'; return; }
      c.access = await probeAnonymousAccess(c.url);
    }));

    renderVideoPickList(candidates);
    showStatus('Choose a video from the list', 'success');
  } catch (error) {
    showStatus('Extract failed: ' + error.message, 'error');
  }
}

// A cookie-less request that succeeds means the model server can fetch the URL too
async function probeAnonymousAccess(url) {
  try {
    const resp = await fetch(url, {
      method: 'HEAD',
      credentials: 'omit',
      redirect: 'follow'
    });
    if (resp.ok) return 'public';
    if (resp.status === 405 || resp.status === 501) {
      const getResp = await fetch(url, {
        method: 'GET',
        credentials: 'omit',
        headers: { 'Range': 'bytes=0-0' }
      });
      return getResp.ok ? 'public' : 'private';
    }
    return 'private';
  } catch (e) {
    return 'private';
  }
}

function renderVideoPickList(candidates) {
  const labelMap = {
    public: '<span class="vp-tag vp-public">Direct</span>',
    private: '<span class="vp-tag vp-private">Login required</span>',
    cache: '<span class="vp-tag vp-cache">MSE cache</span>',
    m3u8: '<span class="vp-tag vp-m3u8">HLS</span>'
  };
  let html = '';
  candidates.forEach((c, i) => {
    const shortUrl = c.url.length > 60 ? c.url.substring(0, 60) + '...' : c.url;
    const unsupportedBlob = c.isBlob;
    const btn = unsupportedBlob
      ? '<span class="vp-unsupported">Play first, then retry</span>'
      : `<button class="btn-link-small vp-add" data-index="${i}">Add</button>`;
    html += `<div class="video-pick-item" title="${escapeHtml(c.url)}">
      <div class="vp-info">
        ${labelMap[c.access] || ''}<span class="vp-from">${escapeHtml(c.from)}</span>
        <div class="vp-url">${escapeHtml(shortUrl)}</div>
      </div>
      ${btn}
    </div>`;
  });
  elements.videoPickList.innerHTML = html;
  elements.videoPickPanel.classList.remove('hidden');

  elements.videoPickList.querySelectorAll('.vp-add').forEach(btn => {
    btn.addEventListener('click', function() {
      this.disabled = true;
      addPageVideo(candidates[parseInt(this.dataset.index)], this);
    });
  });
}

async function attachVideoBlob(blob, displayName, btnEl, successMsg) {
  // Merged HLS is often MPEG-TS. Sending it as MP4 makes Bailian return HTTP 400.
  blob = await ensureMp4Blob(blob);
  const mime = blob.type || 'video/mp4';
  if (blob.size <= MAX_LOCAL_FILE_SIZE) {
    const dataUrl = await fileToDataUrl(blob);
    if (dataUrl.length <= MAX_ENCODED_SIZE) {
      localAttachments.push({
        id: ++attachmentSeq, type: 'video', name: displayName,
        mime: mime, dataUrl: dataUrl
      });
      renderAttachmentBar();
      if (btnEl) btnEl.textContent = 'Added';
      showStatus(successMsg || 'Video downloaded and added', 'success');
      return;
    }
  }

  if (blob.size > maxOssUploadSize) {
    throw new Error(`Video ${Math.round(blob.size / 1024 / 1024)}MB exceeds the temporary storage limit of ${ossLimitLabel()}`);
  }
  if (!isBailianEndpoint()) {
    throw new Error('Large-video relay requires an Alibaba Cloud Bailian endpoint');
  }

  // Probe again so a model change cannot leave a stale limit
  try { await refreshOssUploadLimit({ silent: true }); } catch (e) {}
  if (blob.size > maxOssUploadSize) {
    throw new Error(`Video ${Math.round(blob.size / 1024 / 1024)}MB exceeds this model's temporary storage limit of ${ossLimitLabel()}`);
  }

  showStatus(`Uploading to Bailian temporary storage (${Math.round(blob.size / 1024 / 1024)}MB)...`, 'loading');
  const fileName = `video_${Date.now()}.mp4`;
  const ossUrl = await uploadToBailianOSS(blob, fileName);
  localAttachments.push({
    id: ++attachmentSeq, type: 'video', name: displayName,
    mime: mime, ossUrl: ossUrl
  });
  renderAttachmentBar();
  if (btnEl) btnEl.textContent = 'Added';
  showStatus('Video uploaded (cloud relay, valid for 48 hours)', 'success');
}

async function addPageVideo(candidate, btnEl) {
  if (candidate.access === 'public') {
    localAttachments.push({
      id: ++attachmentSeq, type: 'video', name: candidate.url, mime: '', url: candidate.url
    });
    renderAttachmentBar();
    if (btnEl) btnEl.textContent = 'Added';
    showStatus('Video link added (the model can fetch it directly)', 'success');
    return;
  }

  try {
    let blob = null;

    // HLS: download and merge segments in the page (cookies, Referer, and URL signature)
    if (candidate.isM3u8) {
      showStatus('Downloading and merging HLS segments...', 'loading');
      blob = await downloadHlsViaPage(candidate.url);
      if (!blob) {
        showStatus('In-page merge failed. Downloading segments from the extension...', 'loading');
        blob = await downloadHlsWithReferer(candidate.url, videoPageUrl);
      }
      await attachVideoBlob(blob, candidate.url, btnEl, 'HLS video merged and added');
      return;
    }

    if (candidate.isBlob) {
      throw new Error('This video is playing from memory (MSE). Press play, extract again, and choose the HLS address.');
    }

    showStatus('Reading the video with the page cookies and cache...', 'loading');
    blob = await downloadViaPageCache(candidate.url);
    if (!blob) {
      showStatus('Cache read failed. Downloading with a spoofed Referer...', 'loading');
      blob = await downloadWithReferer(candidate.url, videoPageUrl);
    }
    await attachVideoBlob(blob, candidate.url, btnEl, 'Video downloaded and added');
  } catch (error) {
    if (btnEl) { btnEl.disabled = false; }
    showStatus('Failed: ' + error.message, 'error');
  }
}

// Detect MPEG-TS produced by concatenating HLS segments
function isMpegTsBuffer(u8) {
  if (!u8 || u8.byteLength < 188) return false;
  // Require the sync byte, then spot-check later packets
  if (u8[0] !== 0x47) return false;
  let hits = 0;
  const checks = Math.min(8, Math.floor(u8.byteLength / 188));
  for (let i = 0; i < checks; i++) {
    if (u8[i * 188] === 0x47) hits++;
  }
  return hits >= Math.max(2, Math.ceil(checks * 0.7));
}

/**
 * Make sure Bailian receives a recognizable MP4.
 * Uploading concatenated MPEG-TS as MP4 often returns HTTP 400.
 */
async function ensureMp4Blob(blob) {
  if (!blob) return blob;
  const buf = await blob.arrayBuffer();
  const u8 = new Uint8Array(buf);
  const looksTs = isMpegTsBuffer(u8) || /mp2t|mpegts|\.ts/i.test(blob.type || '');
  if (!looksTs) {
    // Already a container; normalize an empty MIME type
    if (!blob.type || blob.type === 'application/octet-stream') {
      return new Blob([u8], { type: 'video/mp4' });
    }
    return blob;
  }

  if (typeof muxjs === 'undefined' || !muxjs.mp4 || !muxjs.mp4.Transmuxer) {
    throw new Error('mux.js is missing, so HLS/TS cannot be remuxed to MP4. Reload the extension.');
  }

  showStatus('Remuxing HLS/TS to MP4...', 'loading');
  const parts = [];
  await new Promise((resolve, reject) => {
    try {
      const transmuxer = new muxjs.mp4.Transmuxer({ keepOriginalTimestamps: true });
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      transmuxer.on('data', (segment) => {
        if (segment.initSegment && segment.initSegment.byteLength) {
          parts.push(new Uint8Array(segment.initSegment));
        }
        if (segment.data && segment.data.byteLength) {
          parts.push(new Uint8Array(segment.data));
        }
      });
      transmuxer.on('done', finish);
      // Some builds have no done event; finish shortly after flush
      transmuxer.push(u8);
      transmuxer.flush();
      setTimeout(finish, 50);
    } catch (e) {
      reject(e);
    }
  });

  if (!parts.length) {
    throw new Error('TS to MP4 produced no output. Use a local MP4 or a public URL.');
  }
  const mp4 = new Blob(parts, { type: 'video/mp4' });
  if (mp4.size < 1000) {
    throw new Error('TS to MP4 output is unexpectedly small. Upload a local MP4 instead.');
  }
  return mp4;
}

// ------------------------
// HLS (m3u8) download and merge
// ------------------------

function resolvePlaylistUrl(baseUrl, ref) {
  if (!ref) return '';
  try { return new URL(ref, baseUrl).href; } catch (e) { return ''; }
}

function parseM3u8(text, baseUrl) {
  const lines = String(text || '').split(/\r?\n/);
  const isMaster = /#EXT-X-STREAM-INF/i.test(text);
  const variants = [];
  const segments = [];
  let mediaSequence = 0;
  let keyInfo = null;
  let pendingBandwidth = 0;
  let pendingStream = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    if (/^#EXT-X-MEDIA-SEQUENCE:/i.test(line)) {
      mediaSequence = parseInt(line.split(':')[1], 10) || 0;
      continue;
    }

    if (/^#EXT-X-KEY:/i.test(line)) {
      const method = (line.match(/METHOD=([^,\s]+)/i) || [])[1] || 'NONE';
      const uri = (line.match(/URI="([^"]+)"/i) || [])[1] || '';
      const ivMatch = line.match(/IV=0x([0-9a-fA-F]+)/i);
      keyInfo = {
        method: method.toUpperCase(),
        uri: uri ? resolvePlaylistUrl(baseUrl, uri) : '',
        ivHex: ivMatch ? ivMatch[1] : null
      };
      continue;
    }

    if (/^#EXT-X-STREAM-INF/i.test(line)) {
      pendingStream = true;
      pendingBandwidth = parseInt((line.match(/BANDWIDTH=(\d+)/i) || [])[1] || '0', 10);
      continue;
    }

    if (line.startsWith('#')) continue;

    if (pendingStream) {
      variants.push({
        bandwidth: pendingBandwidth,
        url: resolvePlaylistUrl(baseUrl, line)
      });
      pendingStream = false;
      pendingBandwidth = 0;
      continue;
    }

    segments.push({
      url: resolvePlaylistUrl(baseUrl, line),
      sequence: mediaSequence + segments.length,
      keyInfo: keyInfo
    });
  }

  return { isMaster: isMaster || variants.length > 0, variants, segments };
}

function hexToBytes(hex) {
  const clean = String(hex || '').replace(/^0x/i, '');
  const out = new Uint8Array(Math.ceil(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.substr(i * 2, 2), 16) || 0;
  }
  return out;
}

function sequenceIv(seq) {
  const iv = new Uint8Array(16);
  const view = new DataView(iv.buffer);
  view.setUint32(12, seq >>> 0);
  return iv;
}

// In-page script: parse m3u8, download every segment, and decrypt AES-128 when present
async function mergeHlsInPage(playlistUrl, maxBytes) {
  function resolveUrl(base, ref) {
    if (!ref) return '';
    try { return new URL(ref, base).href; } catch (e) { return ''; }
  }
  function hexToU8(hex) {
    const clean = String(hex || '').replace(/^0x/i, '');
    const out = new Uint8Array(Math.ceil(clean.length / 2));
    for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16) || 0;
    return out;
  }
  function seqIv(seq) {
    const iv = new Uint8Array(16);
    new DataView(iv.buffer).setUint32(12, seq >>> 0);
    return iv;
  }
  function parse(text, baseUrl) {
    const lines = String(text || '').split(/\r?\n/);
    const variants = [];
    const segments = [];
    let mediaSequence = 0;
    let keyInfo = null;
    let pendingBandwidth = 0;
    let pendingStream = false;
    const masterHint = /#EXT-X-STREAM-INF/i.test(text);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      if (/^#EXT-X-MEDIA-SEQUENCE:/i.test(line)) {
        mediaSequence = parseInt(line.split(':')[1], 10) || 0;
        continue;
      }
      if (/^#EXT-X-KEY:/i.test(line)) {
        const method = ((line.match(/METHOD=([^,\s]+)/i) || [])[1] || 'NONE').toUpperCase();
        const uri = (line.match(/URI="([^"]+)"/i) || [])[1] || '';
        const ivMatch = line.match(/IV=0x([0-9a-fA-F]+)/i);
        keyInfo = { method, uri: uri ? resolveUrl(baseUrl, uri) : '', ivHex: ivMatch ? ivMatch[1] : null };
        continue;
      }
      if (/^#EXT-X-STREAM-INF/i.test(line)) {
        pendingStream = true;
        pendingBandwidth = parseInt((line.match(/BANDWIDTH=(\d+)/i) || [])[1] || '0', 10);
        continue;
      }
      if (line.startsWith('#')) continue;
      if (pendingStream) {
        variants.push({ bandwidth: pendingBandwidth, url: resolveUrl(baseUrl, line) });
        pendingStream = false;
        pendingBandwidth = 0;
        continue;
      }
      segments.push({ url: resolveUrl(baseUrl, line), sequence: mediaSequence + segments.length, keyInfo });
    }
    return { isMaster: masterHint || variants.length > 0, variants, segments };
  }

  async function getText(url) {
    let resp;
    try { resp = await fetch(url, { credentials: 'include', cache: 'force-cache' }); }
    catch (e) { resp = await fetch(url, { credentials: 'include' }); }
    if (!resp.ok) resp = await fetch(url, { credentials: 'omit' });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    return await resp.text();
  }
  async function getBuf(url) {
    let resp;
    try { resp = await fetch(url, { credentials: 'include', cache: 'force-cache' }); }
    catch (e) { resp = await fetch(url, { credentials: 'include' }); }
    if (!resp.ok) resp = await fetch(url, { credentials: 'omit' });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    return await resp.arrayBuffer();
  }

  function readAsDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(new Error('FileReader failed'));
      r.readAsDataURL(blob);
    });
  }

  try {
    let listUrl = playlistUrl;
    let text = await getText(listUrl);
    let parsed = parse(text, listUrl);
    if (parsed.isMaster) {
      if (!parsed.variants.length) return { ok: false, error: 'Master playlist has no variants' };
      parsed.variants.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
      listUrl = parsed.variants[0].url;
      text = await getText(listUrl);
      parsed = parse(text, listUrl);
    }
    if (!parsed.segments.length) return { ok: false, error: 'Playlist has no segments' };

    const keyCache = new Map();
    const cryptoKeyCache = new Map();
    async function getAesKey(uri) {
      if (cryptoKeyCache.has(uri)) return cryptoKeyCache.get(uri);
      let raw;
      if (keyCache.has(uri)) raw = keyCache.get(uri);
      else {
        raw = await getBuf(uri);
        keyCache.set(uri, raw);
      }
      const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt']);
      cryptoKeyCache.set(uri, key);
      return key;
    }

    const parts = new Array(parsed.segments.length);
    let total = 0;
    const concurrency = 4;
    let next = 0;

    async function worker() {
      while (next < parsed.segments.length) {
        const idx = next++;
        const seg = parsed.segments[idx];
        let buf = await getBuf(seg.url);
        const ki = seg.keyInfo;
        if (ki && ki.method && ki.method !== 'NONE') {
          if (ki.method !== 'AES-128') {
            throw new Error('Unsupported encryption: ' + ki.method + ' (DRM cannot be exported)');
          }
          if (!ki.uri) throw new Error('AES-128 key URL is missing');
          const key = await getAesKey(ki.uri);
          const iv = ki.ivHex ? hexToU8(ki.ivHex) : seqIv(seg.sequence);
          buf = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, buf);
        }
        const u8 = new Uint8Array(buf);
        total += u8.byteLength;
        if (maxBytes && total > maxBytes) {
          throw new Error('TOO_LARGE:' + total);
        }
        parts[idx] = u8;
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, parsed.segments.length) }, () => worker()));
    // Concatenated MPEG-TS. ensureMp4Blob remuxes it before upload.
    const blob = new Blob(parts, { type: 'video/mp2t' });
    if (maxBytes && blob.size > maxBytes) return { ok: false, tooLarge: true, size: blob.size };
    const dataUrl = await readAsDataUrl(blob);
    return { ok: true, dataUrl: dataUrl, size: blob.size, mime: 'video/mp2t', segments: parsed.segments.length };
  } catch (e) {
    const msg = (e && e.message) || 'Merge failed';
    if (/^TOO_LARGE:/.test(msg)) {
      return { ok: false, tooLarge: true, size: parseInt(msg.split(':')[1], 10) || 0 };
    }
    return { ok: false, error: msg };
  }
}

async function downloadHlsViaPage(playlistUrl) {
  if (videoPageTabId == null || !chrome.scripting) return null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: videoPageTabId },
      func: mergeHlsInPage,
      args: [playlistUrl, maxOssUploadSize]
    });
    const r = results && results[0] && results[0].result;
    if (!r) return null;
    if (r.tooLarge) throw new Error(`Video ${Math.round(r.size / 1024 / 1024)}MB exceeds the temporary storage limit of ${ossLimitLabel()}`);
    if (!r.ok || !r.dataUrl) {
      if (r && r.error) console.warn('In-page HLS merge failed:', r.error);
      return null;
    }
    return dataUrlToBlob(r.dataUrl);
  } catch (e) {
    if (e && /exceeds/i.test(e.message)) throw e;
    console.warn('downloadHlsViaPage:', e);
    return null;
  }
}

// Extension fallback: fetch and merge HLS with a spoofed Referer (segment URLs are often signed)
async function downloadHlsWithReferer(playlistUrl, pageUrl) {
  let referer = pageUrl || playlistUrl;
  let origin = '';
  try { origin = new URL(referer).origin; } catch (e) {}

  let hostFilter = '';
  try {
    const u = new URL(playlistUrl);
    hostFilter = u.hostname;
  } catch (e) {
    hostFilter = playlistUrl;
  }

  const ruleId = ++refererRuleSeq;
  let ruleAdded = false;
  if (chrome.declarativeNetRequest && origin && hostFilter) {
    try {
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: [ruleId],
        addRules: [{
          id: ruleId,
          priority: 100,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [
              { header: 'Referer', operation: 'set', value: referer },
              { header: 'Origin', operation: 'set', value: origin }
            ]
          },
          condition: {
            urlFilter: hostFilter,
            resourceTypes: ['xmlhttprequest', 'media', 'image', 'other']
          }
        }]
      });
      ruleAdded = true;
    } catch (e) {
      ruleAdded = false;
    }
  }

  async function getResp(url) {
    let resp = await fetch(url, { credentials: 'include', cache: 'force-cache' });
    if (resp.status === 403 || resp.status === 401) {
      resp = await fetch(url, { credentials: 'omit', cache: 'force-cache' });
    }
    if (!resp.ok) throw new Error(`Download failed HTTP ${resp.status}`);
    return resp;
  }
  async function getText(url) { return await (await getResp(url)).text(); }
  async function getBuf(url) { return await (await getResp(url)).arrayBuffer(); }

  try {
    let listUrl = playlistUrl;
    let text = await getText(listUrl);
    let parsed = parseM3u8(text, listUrl);
    if (parsed.isMaster) {
      if (!parsed.variants.length) throw new Error('Master playlist has no variants');
      parsed.variants.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
      listUrl = parsed.variants[0].url;
      text = await getText(listUrl);
      parsed = parseM3u8(text, listUrl);
    }
    if (!parsed.segments.length) throw new Error('Playlist has no segments');

    const keyCache = new Map();
    const cryptoKeyCache = new Map();
    async function getAesKey(uri) {
      if (cryptoKeyCache.has(uri)) return cryptoKeyCache.get(uri);
      let raw = keyCache.get(uri);
      if (!raw) {
        raw = await getBuf(uri);
        keyCache.set(uri, raw);
      }
      const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt']);
      cryptoKeyCache.set(uri, key);
      return key;
    }

    const parts = new Array(parsed.segments.length);
    let total = 0;
    const concurrency = 3;
    let next = 0;
    let workerError = null;

    async function worker() {
      while (!workerError && next < parsed.segments.length) {
        const idx = next++;
        const seg = parsed.segments[idx];
        try {
          let buf = await getBuf(seg.url);
          const ki = seg.keyInfo;
          if (ki && ki.method && ki.method !== 'NONE') {
            if (ki.method !== 'AES-128') throw new Error('Unsupported encryption: ' + ki.method);
            if (!ki.uri) throw new Error('AES-128 key URL is missing');
            const key = await getAesKey(ki.uri);
            const iv = ki.ivHex ? hexToBytes(ki.ivHex) : sequenceIv(seg.sequence);
            buf = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, buf);
          }
          const u8 = new Uint8Array(buf);
          total += u8.byteLength;
          if (total > maxOssUploadSize) {
            throw new Error(`Video ${Math.round(total / 1024 / 1024)}MB exceeds the temporary storage limit of ${ossLimitLabel()}`);
          }
          parts[idx] = u8;
          if (idx % 3 === 0 || idx === parsed.segments.length - 1) {
            showStatus(`Merging HLS segment ${idx + 1}/${parsed.segments.length}...`, 'loading');
          }
        } catch (e) {
          workerError = e;
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, parsed.segments.length) }, () => worker()));
    if (workerError) throw workerError;
    // Concatenated MPEG-TS; ensureMp4Blob remuxes it before upload
    return new Blob(parts, { type: 'video/mp2t' });
  } finally {
    if (ruleAdded) {
      try { await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [ruleId] }); } catch (e) {}
    }
  }
}

// In-page script: read video bytes in the tab
// This sends the page cookies and Referer, and prefers the tab cache (force-cache)
async function fetchVideoBytesInPage(url, maxBytes) {
  function readAsDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(new Error('FileReader failed'));
      r.readAsDataURL(blob);
    });
  }
  try {
    let resp;
    try {
      // Prefer cache when the video has already played
      resp = await fetch(url, { credentials: 'include', cache: 'force-cache' });
    } catch (e) {
      resp = await fetch(url, { credentials: 'include' });
    }
    if (!resp || !resp.ok) return { ok: false, error: resp ? ('HTTP ' + resp.status) : 'Request failed' };
    const blob = await resp.blob();
    if (!blob || blob.size === 0) return { ok: false, error: 'Empty response (possibly unreadable cross-origin)' };
    if (maxBytes && blob.size > maxBytes) return { ok: false, tooLarge: true, size: blob.size };
    const dataUrl = await readAsDataUrl(blob);
    return { ok: true, dataUrl: dataUrl, size: blob.size, mime: blob.type };
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'Read failed' };
  }
}

// Read the video in the tab. Returns a Blob, or null so the caller can fall back.
async function downloadViaPageCache(url) {
  if (videoPageTabId == null || !chrome.scripting) return null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: videoPageTabId },
      func: fetchVideoBytesInPage,
      args: [url, maxOssUploadSize]
    });
    const r = results && results[0] && results[0].result;
    if (!r) return null;
    if (r.tooLarge) throw new Error(`Video ${Math.round(r.size / 1024 / 1024)}MB exceeds the temporary storage limit of ${ossLimitLabel()}`);
    if (!r.ok || !r.dataUrl) return null;
    return dataUrlToBlob(r.dataUrl);
  } catch (e) {
    if (e && /exceeds/i.test(e.message)) throw e;
    return null;
  }
}

// dataURL -> Blob
function dataUrlToBlob(dataUrl) {
  const comma = dataUrl.indexOf(',');
  const head = dataUrl.substring(0, comma);
  const b64 = dataUrl.substring(comma + 1);
  const mime = (head.match(/data:(.*?);base64/) || [])[1] || 'video/mp4';
  const bin = atob(b64);
  const len = bin.length;
  const arr = new Uint8Array(len);
  for (let i = 0; i < len; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mime });
}

// Download with a dynamic rule that sets Referer and Origin to get past hotlink checks (403)
// Optional host filter so HLS segments share one rule
async function downloadWithReferer(targetUrl, pageUrl, urlFilterOverride) {
  let referer = pageUrl || targetUrl;
  let origin;
  try { origin = new URL(referer).origin; } catch (e) { origin = ''; }

  let urlFilter = urlFilterOverride || '';
  if (!urlFilter) {
    try {
      const u = new URL(targetUrl);
      // A full URL with a query often fails in DNR; use host plus path prefix
      urlFilter = u.origin + u.pathname.split('/').slice(0, -1).join('/') + '/';
      if (urlFilter.length < 12) urlFilter = u.hostname;
    } catch (e) {
      urlFilter = targetUrl;
    }
  }

  const ruleId = ++refererRuleSeq;
  let ruleAdded = false;
  if (chrome.declarativeNetRequest && origin) {
    try {
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: [ruleId],
        addRules: [{
          id: ruleId,
          priority: 100,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [
              { header: 'Referer', operation: 'set', value: referer },
              { header: 'Origin', operation: 'set', value: origin }
            ]
          },
          condition: {
            urlFilter: urlFilter,
            resourceTypes: ['xmlhttprequest', 'media', 'image', 'other']
          }
        }]
      });
      ruleAdded = true;
    } catch (e) {
      ruleAdded = false;
    }
  }

  try {
    let resp = await fetch(targetUrl, { credentials: 'include', cache: 'force-cache' });
    if (resp.status === 403 || resp.status === 401) {
      resp = await fetch(targetUrl, { credentials: 'omit', cache: 'force-cache' });
    }
    if (!resp.ok) throw new Error(`Download failed HTTP ${resp.status} (possible hotlink restriction)`);
    return await resp.blob();
  } finally {
    if (ruleAdded) {
      try { await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [ruleId] }); } catch (e) {}
    }
  }
}

// Upload to Bailian temporary storage and return an oss:// URL (bound to the API key, valid 48 hours)
async function uploadToBailianOSS(blob, fileName) {
  const policyResp = await fetch(
    `https://dashscope.aliyuncs.com/api/v1/uploads?action=getPolicy&model=${encodeURIComponent(selectedModel)}`,
    { headers: { 'Authorization': `Bearer ${apiKey}` } }
  );
  if (!policyResp.ok) throw new Error(`Failed to get an upload credential HTTP ${policyResp.status}`);
  const policyJson = await policyResp.json();
  const p = policyJson.data;
  if (!p || !p.upload_host) throw new Error('Unexpected upload-credential response');
  if (p.max_file_size_mb && blob.size > p.max_file_size_mb * 1024 * 1024) {
    throw new Error(`File exceeds this model's ${p.max_file_size_mb}MB upload limit`);
  }
  // Refresh the in-memory cap: min(credential, 1GB)
  const mb = parseInt(p.max_file_size_mb, 10);
  if (Number.isFinite(mb) && mb > 0) {
    maxOssUploadSize = Math.min(mb * 1024 * 1024, OSS_UPLOAD_HARD_CAP);
    chrome.storage.local.set({ maxOssUploadSize, maxOssUploadModel: selectedModel }).catch(() => {});
  }

  const key = `${p.upload_dir}/${fileName}`;
  const fd = new FormData();
  fd.append('OSSAccessKeyId', p.oss_access_key_id);
  fd.append('Signature', p.signature);
  fd.append('policy', p.policy);
  fd.append('x-oss-object-acl', p.x_oss_object_acl);
  fd.append('x-oss-forbid-overwrite', p.x_oss_forbid_overwrite);
  fd.append('key', key);
  fd.append('success_action_status', '200');
  fd.append('file', blob, fileName);

  const uploadResp = await fetch(p.upload_host, { method: 'POST', body: fd });
  if (!uploadResp.ok) throw new Error(`Temporary storage upload failed HTTP ${uploadResp.status}`);
  return `oss://${key}`;
}

function removeAttachment(id) {
  localAttachments = localAttachments.filter(a => a.id !== id);
  renderAttachmentBar();
}

function clearAttachments() {
  localAttachments = [];
  renderAttachmentBar();
}

function renderAttachmentBar() {
  if (!elements.attachmentBar) return;
  if (localAttachments.length === 0) {
    elements.attachmentBar.classList.add('hidden');
    elements.attachmentBar.innerHTML = '';
    return;
  }
  elements.attachmentBar.classList.remove('hidden');
  let html = '';
  localAttachments.forEach(att => {
    let preview;
    if (att.ossUrl) {
      // Cloud files cannot be previewed; show a placeholder
      preview = `<div class="att-cloud">☁<span>Cloud video</span></div>`;
    } else {
      const source = att.dataUrl || att.url;
      const linkBadge = att.url ? '<span class="att-badge att-badge-link">Link</span>' : '';
      preview = att.type === 'video'
        ? `<video src="${escapeHtml(source)}" muted></video><span class="att-badge">Video</span>${linkBadge}`
        : `<img src="${escapeHtml(source)}" alt="${escapeHtml(att.name)}">${linkBadge}`;
    }
    html += `<div class="attachment-item" data-id="${att.id}" title="${escapeHtml(att.name)}">
      ${preview}
      <button class="att-remove" data-id="${att.id}">×</button>
    </div>`;
  });
  elements.attachmentBar.innerHTML = html;

  elements.attachmentBar.querySelectorAll('.att-remove').forEach(btn => {
    btn.addEventListener('click', function(e) {
      e.stopPropagation();
      removeAttachment(parseInt(this.dataset.id));
    });
  });
}

// ------------------------
// Page and image extraction
// ------------------------

function savePageContent() { chrome.storage.local.set({ pageContent: currentPageContent }); }

async function readCurrentPage() {
  if (!apiKey) { showStatus('Set an API key first', 'error'); elements.settingsPanel.classList.remove('hidden'); return; }
  showStatus('Reading the page...', 'loading');

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractPageContent,
      args: [true]
    });

    if (results && results[0] && results[0].result) {
      currentPageContent = results[0].result;
      currentPageContent.text = cleanEmptyLines(currentPageContent.text); // drop blank lines
      
      if (currentPageContent.images && currentPageContent.images.length > 0) {
        showStatus(`Processing images (${currentPageContent.images.length})...`, 'loading');
        var convertResults = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: convertImagesToBase64InPage,
          args: [currentPageContent.images]
        });
        if (convertResults && convertResults[0] && convertResults[0].result) {
          currentPageContent.images = convertResults[0].result;
        }
      }
      
      selectedImages.clear();
      savePageContent();
      displayPageContent(currentPageContent);
      switchTab('content');
      showStatus('Page read', 'success');
    }
  } catch (error) { showStatus('Read failed: ' + error.message, 'error'); }
}

async function addSelectedContent() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: getSelectedContent
    });

    if (results && results[0] && results[0].result) {
      const selectedData = results[0].result;
      if (!selectedData.text && selectedData.images.length === 0) { showStatus('No selection detected', 'error'); return; }
      if (!currentPageContent) currentPageContent = { title: selectedData.title || tab.title || 'Untitled', url: selectedData.url || tab.url, text: '', images: [] };

      if (selectedData.text) {
        const cleanedText = cleanEmptyLines(selectedData.text);
        currentPageContent.text = currentPageContent.text ? currentPageContent.text + '\n\n--- Selected text ---\n' + cleanedText : cleanedText;
      }

      if (selectedData.images.length > 0) {
        const existingUrls = new Set(currentPageContent.images.map(img => img.src));
        selectedData.images.forEach(img => {
          if (!existingUrls.has(img.src)) {
            img.base64 = null; img.needsConversion = true;
            currentPageContent.images.push(img); existingUrls.add(img.src);
          }
        });

        var newImages = currentPageContent.images.filter(img => img.needsConversion);
        if (newImages.length > 0) {
          showStatus('Processing new images...', 'loading');
          var convertResults = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: convertImagesToBase64InPage, args: [newImages] });
          if (convertResults && convertResults[0] && convertResults[0].result) {
            var convertedMap = {}; convertResults[0].result.forEach(img => convertedMap[img.src] = img);
            currentPageContent.images.forEach((img, idx) => {
              if (img.needsConversion && convertedMap[img.src] && convertedMap[img.src].base64) currentPageContent.images[idx].base64 = convertedMap[img.src].base64;
              delete currentPageContent.images[idx].needsConversion;
            });
          }
        }
      }
      savePageContent();
      displayPageContent(currentPageContent);
      showStatus('Selection added', 'success');
    }
  } catch (error) { showStatus('Could not read the selection: ' + error.message, 'error'); }
}

// In-page script: extract the page
function extractPageContent(includeImages) {
  const result = { title: document.title || 'Untitled', url: window.location.href, text: '', images: [] };
  const articleSelectors = ['article', '[role="main"]', 'main', '.post-content', '.article-content', '.content', '#content'];
  let mainContent = null;
  for (const selector of articleSelectors) {
    const element = document.querySelector(selector);
    if (element && element.textContent.trim().length > 100) { mainContent = element; break; }
  }
  if (!mainContent) mainContent = document.body;

  const tempDiv = document.createElement('div');
  tempDiv.innerHTML = mainContent.innerHTML;
  ['script', 'style', 'noscript', 'iframe', 'nav', 'header', 'footer'].forEach(s => tempDiv.querySelectorAll(s).forEach(el => el.remove()));
  
  result.text = tempDiv.textContent || '';
  if (result.text.length > 15000) result.text = result.text.substring(0, 15000) + '...[truncated]';

  if (includeImages) {
    const maxPageImages = 50;
    const seenUrls = new Set();
    document.querySelectorAll('img').forEach(img => {
      let src = img.src || img.dataset.src || img.dataset.original || '';
      if (src && !src.startsWith('http') && !src.startsWith('data:') && !src.startsWith('//')) { try { src = new URL(src, window.location.href).href; } catch (e) { return; } }
      if (src.startsWith('//')) src = window.location.protocol + src;
      if (!src || seenUrls.has(src) || src.startsWith('data:') || src.includes('placeholder')) return;

      const width = img.naturalWidth || img.width || img.offsetWidth || 0;
      const height = img.naturalHeight || img.height || img.offsetHeight || 0;
      if ((width > 20 && height > 20) || (img.offsetWidth > 0 && img.offsetHeight > 0)) {
        seenUrls.add(src);
        result.images.push({ src: src, base64: null, alt: img.alt || '', width: width, height: height, needsConversion: true });
      }
    });
    if (result.images.length > maxPageImages) result.images = result.images.slice(0, maxPageImages);
  }
  return result;
}

// In-page script: extract the selection
function getSelectedContent() {
  const result = { title: document.title, url: window.location.href, text: '', images: [] };
  const selection = window.getSelection();
  if (selection && selection.toString().trim()) result.text = selection.toString().trim();
  if (selection && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0);
    const container = range.cloneContents();
    container.querySelectorAll('img').forEach(img => {
      let src = img.src || img.dataset.src || '';
      if (src && !src.startsWith('data:')) result.images.push({ src: src, alt: img.alt || ''});
    });
  }
  return result;
}

// In-page script: convert images to Base64
function convertImagesToBase64InPage(images) {
  function blobToBase64(blob) { return new Promise(resolve => { var reader = new FileReader(); reader.onloadend = () => resolve(reader.result); reader.readAsDataURL(blob); }); }
  function canvasToBase64(imgElement) { return new Promise(resolve => { try { var canvas = document.createElement('canvas'); canvas.width = imgElement.naturalWidth; canvas.height = imgElement.naturalHeight; var ctx = canvas.getContext('2d'); ctx.drawImage(imgElement, 0, 0); resolve(canvas.toDataURL('image/jpeg', 0.7)); } catch (e) { resolve(null); } }); }
  function reloadWithCors(url) { return new Promise(resolve => { var img = new Image(); img.crossOrigin = 'anonymous'; img.onload = () => canvasToBase64(img).then(resolve); img.onerror = () => resolve(null); img.src = url + (url.indexOf('?') > -1 ? '&' : '?') + '_cors=' + Date.now(); }); }
  
  var urlToImg = {}; document.querySelectorAll('img').forEach(img => { if (img.src) urlToImg[img.src] = img; });
  return Promise.all(images.map(async imgInfo => {
    var src = imgInfo.src; var imgElement = urlToImg[src];
    if (imgElement && imgElement.complete && imgElement.naturalWidth > 0) { var direct = await canvasToBase64(imgElement); if (direct) { imgInfo.base64 = direct; return imgInfo; } }
    var corsResult = await reloadWithCors(src); if (corsResult) imgInfo.base64 = corsResult;
    return imgInfo;
  }));
}

// ------------------------
// Library and chat rendering
// ------------------------

function displayPageContent(content) {
  elements.pageTitle.value = content.title || '';
  elements.pageText.value = content.text || '';
  updateImageCounters();
  renderImageGallery();
  elements.contentEmpty.classList.add('hidden');
  elements.contentArea.classList.remove('hidden');
}

function renderImageGallery() {
  if (!currentPageContent || !currentPageContent.images || currentPageContent.images.length === 0) {
    elements.imageGallery.innerHTML = '<div class="empty-tip">No images</div>';
    updateImageCounters();
    return;
  }
  var html = '';
  currentPageContent.images.forEach((img, i) => {
    var displaySrc = img.base64 || img.src;
    html += `<div class="image-item ${selectedImages.has(i) ? 'selected' : ''}" data-index="${i}">
      <input type="checkbox" class="image-checkbox" ${selectedImages.has(i) ? 'checked' : ''}>
      <img src="${escapeHtml(displaySrc)}" alt="img" loading="lazy">
      <div class="image-overlay"><button class="btn-icon btn-delete-image" data-index="${i}">×</button></div>
    </div>`;
  });
  elements.imageGallery.innerHTML = html;

  // Toggle image selection
  elements.imageGallery.querySelectorAll('.image-item').forEach(item => {
    item.addEventListener('click', function(e) {
      if (e.target.classList.contains('btn-delete-image')) return;
      var index = parseInt(item.dataset.index);
      selectedImages.has(index) ? selectedImages.delete(index) : selectedImages.add(index);
      updateImageSelectionUI();
    });
  });

  // Delete one image
  elements.imageGallery.querySelectorAll('.btn-delete-image').forEach(btn => {
    btn.addEventListener('click', function(e) {
      e.stopPropagation();
      currentPageContent.images.splice(parseInt(this.dataset.index), 1);
      selectedImages.clear(); savePageContent(); renderImageGallery();
      updateImageCounters();
    });
  });
}

function updateImageSelectionUI() {
  elements.imageGallery.querySelectorAll('.image-item').forEach(item => {
    const isSelected = selectedImages.has(parseInt(item.dataset.index));
    item.classList.toggle('selected', isSelected);
    item.querySelector('.image-checkbox').checked = isSelected;
  });
}

function getEffectiveImageCount() {
  var total = currentPageContent?.images ? currentPageContent.images.length : 0;
  // Match the request: at most MAX_PAGE_IMAGES images
  return Math.min(total, MAX_PAGE_IMAGES);
}

function updateImageCounters() {
  var count = getEffectiveImageCount();
  if (elements.imageCount) elements.imageCount.textContent = count;
  updateContentBadge();
}

function updateContentBadge() {
  var count = getEffectiveImageCount();
  elements.contentBadge.textContent = count > 0 ? count + (count === 1 ? ' image' : ' images') : '';
  elements.contentBadge.classList.toggle('hidden', count === 0);
}

function showStatus(text, type = 'info') {
  elements.statusText.textContent = text;
  elements.statusText.className = 'status-text ' + type;
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// ---- Model API ----
async function formatApiError(response) {
  const status = response.status;
  let bodyText = '';
  try { bodyText = await response.text(); } catch (e) {}
  let err = {};
  try { err = bodyText ? JSON.parse(bodyText) : {}; } catch (e) {}
  const msg =
    (err.error && (err.error.message || err.error.msg)) ||
    err.message ||
    err.msg ||
    (typeof err.error === 'string' ? err.error : '') ||
    bodyText.slice(0, 300) ||
    '';
  const code = (err.error && err.error.code) || err.code || '';
  const parts = [`HTTP ${status}`];
  if (code) parts.push(String(code));
  if (msg) parts.push(String(msg));
  // Extra hint for common oss:// and video failures
  const lower = (msg + ' ' + code).toLowerCase();
  if (/ossresourceresolve|does not appear to be valid|datainspection|media format/i.test(lower)) {
    parts.push('(For a cloud video: the request needs X-DashScope-OssResourceResolve, and the file must be a real MP4. Remux HLS first.)');
  }
  return parts.join(' | ');
}

async function sendMessage() {
  const userMessage = elements.userInput.value.trim();
  if (!userMessage && localAttachments.length === 0) return;
  if (!apiKey) { showStatus('Set an API key first', 'error'); elements.settingsPanel.classList.remove('hidden'); return; }

  switchTab('chat');
  abortController = new AbortController();
  elements.sendBtn.classList.add('hidden');
  elements.stopBtn.classList.remove('hidden');
  elements.userInput.value = '';

  // Snapshot attachments and library images, show them on the user message, then clear the bar
  const attachmentsForThisMessage = localAttachments.slice();
  const pageImagesForPreview = (currentPageContent?.images || []).slice(0, MAX_PAGE_IMAGES).map(img => ({
    type: 'image',
    dataUrl: img.base64 || '',
    url: img.src || '',
    name: img.alt || 'Page image'
  }));
  addMessage(userMessage, 'user', attachmentsForThisMessage, pageImagesForPreview);
  clearAttachments();
  const aiMessageDiv = createStreamingMessage();

  try {
    await callQwenAPI(userMessage, attachmentsForThisMessage, (chunk, fullContent) => updateStreamingMessage(aiMessageDiv, fullContent), abortController.signal);
    finalizeStreamingMessage(aiMessageDiv);
    showStatus('Reply received', 'success');
  } catch (error) {
    if (error.name === 'AbortError') {
      finalizeStreamingMessage(aiMessageDiv);
      addMessage('(Stopped)', 'system');
    } else {
      aiMessageDiv.remove();
      addMessage('Error: ' + (error.message || 'Unknown error'), 'system');
      showStatus('API call failed', 'error');
    }
  } finally {
    elements.sendBtn.classList.remove('hidden');
    elements.stopBtn.classList.add('hidden');
    abortController = null;
    elements.userInput.focus();
  }
}

async function callQwenAPI(userMessage, attachments, onChunk, signal) {
  const endpoint = `${apiBaseUrl.replace(/\/$/, '')}/chat/completions`;
  let userContent = [];
  attachments = attachments || [];

  const pageImages = (currentPageContent?.images || []).slice(0, MAX_PAGE_IMAGES);
  const textContent = `Page:\nTitle: ${currentPageContent?.title || 'None'}\nBody: ${currentPageContent?.text || 'None'}\nImages: ${pageImages.length} (attached below in extraction order)\n\nInstruction: ${userMessage}`;
  userContent.push({ type: "text", text: textContent });

  pageImages.forEach(img => {
    var source = img.base64 || img.src;
    if (source && source.length > 10) userContent.push({ type: "image_url", image_url: { url: source } });
  });

  // Local base64, public URL, or Bailian oss:// image / video
  let needOssResolve = false;
  attachments.forEach(att => {
    const source = att.dataUrl || att.url || att.ossUrl;
    if (!source) return;
    if (att.ossUrl || String(source).startsWith('oss://')) needOssResolve = true;
    if (att.type === 'video') {
      // Compatible-mode video_url, with fps controlling frame sampling
      userContent.push({
        type: 'video_url',
        video_url: { url: source },
        fps: 2
      });
    } else {
      userContent.push({ type: 'image_url', image_url: { url: source } });
    }
  });

  const headers = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` };
  // oss:// URLs require this header or the server cannot resolve them
  if (needOssResolve) headers['X-DashScope-OssResourceResolve'] = 'enable';

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: headers,
    body: JSON.stringify({
      model: selectedModel,
      messages: [
        { role: 'system', content: 'You are a professional assistant. Follow the instruction using the extracted page text and images.' },
        { role: 'user', content: userContent }
      ],
      stream: true
    }),
    signal: signal
  });

  if (!response.ok) {
    throw new Error(await formatApiError(response));
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let fullContent = '', buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (let line of lines) {
      line = line.trim();
      if (!line || line.startsWith(':') || line === 'data: [DONE]') continue;
      if (line.startsWith('data:')) {
        try {
          const chunk = JSON.parse(line.substring(5)).choices?.[0]?.delta?.content;
          if (chunk) { fullContent += chunk; if (onChunk) onChunk(chunk, fullContent); }
        } catch (e) {}
      }
    }
  }
  return fullContent;
}

function createStreamingMessage() {
  const msg = document.createElement('div'); msg.className = 'message assistant';
  msg.innerHTML = '<div class="message-content streaming"><span class="streaming-cursor">▌</span></div>';
  elements.messages.appendChild(msg); scrollToBottom(); return msg;
}

function updateStreamingMessage(div, content) {
  const contentDiv = div.querySelector('.message-content');
  if (contentDiv) { contentDiv.innerHTML = escapeHtml(content) + '<span class="streaming-cursor">▌</span>'; scrollToBottom(); }
}

function finalizeStreamingMessage(div) {
  const contentDiv = div.querySelector('.message-content');
  if (contentDiv) {
    const cursor = contentDiv.querySelector('.streaming-cursor'); if (cursor) cursor.remove();
    contentDiv.classList.remove('streaming');
  }
  const actionsDiv = document.createElement('div'); actionsDiv.className = 'message-actions';
  const copyBtn = document.createElement('button'); copyBtn.className = 'btn-copy'; copyBtn.textContent = 'Copy';
  copyBtn.onclick = async () => { await navigator.clipboard.writeText(contentDiv.textContent); copyBtn.textContent = 'Copied'; setTimeout(()=>copyBtn.textContent='Copy', 2000); };
  actionsDiv.appendChild(copyBtn); div.appendChild(actionsDiv);
}

function addMessage(content, role, attachments, pageImages) {
  const msg = document.createElement('div'); msg.className = 'message ' + role;
  const c = document.createElement('div'); c.className = 'message-content';
  const hasAttach = attachments && attachments.length > 0;
  const hasPageImgs = pageImages && pageImages.length > 0;
  c.textContent = content || (hasAttach || hasPageImgs ? '[Media]' : '');

  if (hasAttach || hasPageImgs) {
    const media = document.createElement('div');
    media.className = 'message-attachments';

    // Library images, matching what the API receives
    (pageImages || []).forEach(img => {
      const source = img.dataUrl || img.url || img.base64 || img.src;
      if (!source) return;
      const i = document.createElement('img');
      i.src = source;
      i.alt = img.name || img.alt || 'Page image';
      i.className = 'message-media';
      i.title = i.alt;
      i.loading = 'lazy';
      i.onerror = function() {
        // Keep a placeholder when an http image fails inside the extension page
        this.classList.add('message-media-broken');
        this.alt = 'Image preview unavailable';
        this.removeAttribute('src');
      };
      media.appendChild(i);
    });

    // Local, link, and cloud attachments
    (attachments || []).forEach(att => {
      if (att.ossUrl) {
        const chip = document.createElement('div');
        chip.className = 'message-media message-cloud-chip';
        chip.textContent = att.type === 'image' ? 'Cloud image' : 'Cloud video';
        chip.title = att.name || '';
        media.appendChild(chip);
        return;
      }
      const source = att.dataUrl || att.url;
      if (!source) return;
      if (att.type === 'video') {
        const v = document.createElement('video');
        v.src = source; v.controls = true; v.className = 'message-media';
        media.appendChild(v);
      } else {
        const i = document.createElement('img');
        i.src = source; i.alt = att.name || 'image'; i.className = 'message-media';
        media.appendChild(i);
      }
    });

    if (media.childNodes.length) c.appendChild(media);
  }

  msg.appendChild(c); elements.messages.appendChild(msg); scrollToBottom(); return msg;
}

function scrollToBottom() { elements.chatArea.scrollTop = elements.chatArea.scrollHeight; }