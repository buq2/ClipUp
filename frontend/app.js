// FFmpeg is loaded from the self-hosted UMD bundle. In production the large
// core/wasm payload is fetched from a CDN because Workers static assets cap
// individual files at 25 MiB.

async function fetchFile(file) {
  return new Uint8Array(await file.arrayBuffer());
}

// --- State ---
let ffmpeg = null;
let ffmpegLoaded = false;
let sourceFile = null;
let remoteFfmpegAssets = null;

// --- DOM ---
const dropZone = document.getElementById('dropZone');
const fileInput = document.getElementById('fileInput');
const editor = document.getElementById('editor');
const video = document.getElementById('videoPlayer');
const rangeStart = document.getElementById('rangeStart');
const rangeEnd = document.getElementById('rangeEnd');
const rangeHighlight = document.getElementById('rangeHighlight');
const startLabel = document.getElementById('startLabel');
const endLabel = document.getElementById('endLabel');
const durationLabel = document.getElementById('durationLabel');
const setStartBtn = document.getElementById('setStart');
const setEndBtn = document.getElementById('setEnd');
const previewBtn = document.getElementById('previewTrim');
const clipNameInput = document.getElementById('clipName');
const trimUploadBtn = document.getElementById('trimUpload');
const status = document.getElementById('status');
const statusText = document.getElementById('statusText');
const progressFill = document.getElementById('progressFill');
const result = document.getElementById('result');
const resultLink = document.getElementById('resultLink');
const uploadAnotherBtn = document.getElementById('uploadAnother');
const configSection = document.querySelector('.config-section');
const workerUrlInput = document.getElementById('workerUrl');
const uploadTokenInput = document.getElementById('uploadToken');
const saveConfigBtn = document.getElementById('saveConfig');
const copyLinkBtn = document.getElementById('copyLink');
const shareableLinkInfo = document.getElementById('shareableLinkInfo');

// --- Config ---
// URL hash can contain base64-encoded JSON config.
// Config format: { "worker": "https://...", "token": "shared-secret" }.
const WORKER_URL_KEY = 'clipup_worker_url';
const UPLOAD_TOKEN_KEY = 'clipup_upload_token';
const DEFAULT_UPLOAD_PATH = '/api/upload';
const REMOTE_FFMPEG_BASE_URL = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd';
const hashConfig = window.location.hash.slice(1);

const savedWorkerUrl = isLocalOrigin()
  ? normalizeWorkerUrl(localStorage.getItem(WORKER_URL_KEY) || '')
  : '';

if (isLocalOrigin() && savedWorkerUrl) {
  localStorage.setItem(WORKER_URL_KEY, savedWorkerUrl);
} else {
  localStorage.removeItem(WORKER_URL_KEY);
}
workerUrlInput.value = savedWorkerUrl;
uploadTokenInput.value = localStorage.getItem(UPLOAD_TOKEN_KEY) || '';

if (hashConfig) {
  try {
    const config = JSON.parse(atob(hashConfig));
    if (isLocalOrigin() && config.worker) {
      const url = normalizeWorkerUrl(config.worker);
      if (url) {
        localStorage.setItem(WORKER_URL_KEY, url);
        workerUrlInput.value = url;
      }
    }

    if (typeof config.token === 'string') {
      const token = config.token.trim();
      if (token) {
        localStorage.setItem(UPLOAD_TOKEN_KEY, token);
        uploadTokenInput.value = token;
      } else {
        localStorage.removeItem(UPLOAD_TOKEN_KEY);
        uploadTokenInput.value = '';
      }
    }

    history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  } catch (e) {
    console.warn('Invalid config in URL hash:', e);
  }
}

saveConfigBtn.addEventListener('click', () => {
  const rawUrl = workerUrlInput.value;
  const url = normalizeWorkerUrl(rawUrl);
  if (rawUrl.trim() && !url) {
    alert('Enter a valid upload endpoint.');
    return;
  }

  workerUrlInput.value = url;

  if (url) {
    localStorage.setItem(WORKER_URL_KEY, url);
    saveConfigBtn.textContent = 'Saved!';
  } else {
    localStorage.removeItem(WORKER_URL_KEY);
    saveConfigBtn.textContent = 'Auto';
  }

  const uploadToken = uploadTokenInput.value.trim();
  if (uploadToken) {
    localStorage.setItem(UPLOAD_TOKEN_KEY, uploadToken);
  } else {
    localStorage.removeItem(UPLOAD_TOKEN_KEY);
  }

  setTimeout(() => saveConfigBtn.textContent = 'Save', 1500);
});

copyLinkBtn.addEventListener('click', () => {
  const rawUrl = workerUrlInput.value;
  const url = normalizeWorkerUrl(rawUrl);
  const uploadToken = uploadTokenInput.value.trim();
  if (rawUrl.trim() && !url) {
    alert('Enter a valid upload endpoint.');
    return;
  }

  if (!url && isLocalOrigin()) {
    alert('Set a Worker URL first when using the local frontend dev server.');
    return;
  }

  const config = {};
  if (url) config.worker = url;
  if (uploadToken) config.token = uploadToken;

  const link = Object.keys(config).length > 0
    ? `${window.location.origin}${window.location.pathname}#${btoa(JSON.stringify(config))}`
    : `${window.location.origin}${window.location.pathname}`;

  navigator.clipboard.writeText(link).then(() => {
    copyLinkBtn.textContent = 'Copied!';
    setTimeout(() => copyLinkBtn.textContent = 'Copy shareable link', 1500);
  });
  shareableLinkInfo.textContent = link;
  shareableLinkInfo.classList.remove('hidden');
});

// --- Helpers ---
function formatTime(seconds) {
  const m = Math.floor(seconds / 60).toString().padStart(2, '0');
  const s = (seconds % 60).toFixed(1).padStart(4, '0');
  return `${m}:${s}`;
}

function getExtension(filename) {
  const dot = filename.lastIndexOf('.');
  return dot >= 0 ? filename.substring(dot) : '.mp4';
}

function isLocalOrigin() {
  return ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
}

if (!isLocalOrigin()) {
  configSection.classList.add('hidden');
}

function normalizeWorkerUrl(value) {
  const trimmed = value.trim();

  if (!trimmed) return '';
  if (trimmed.startsWith('/')) {
    return trimmed === '/' ? DEFAULT_UPLOAD_PATH : trimmed;
  }

  let url;
  try {
    url = new URL(
      trimmed.startsWith('http://') || trimmed.startsWith('https://')
        ? trimmed
        : `https://${trimmed}`
    );
  } catch {
    return '';
  }

  if (url.pathname === '/' || !url.pathname) {
    url.pathname = DEFAULT_UPLOAD_PATH;
  }

  return url.toString();
}

function getUploadUrl() {
  const configuredUrl = localStorage.getItem(WORKER_URL_KEY) || '';
  if (configuredUrl) {
    return configuredUrl;
  }

  return isLocalOrigin() ? '' : DEFAULT_UPLOAD_PATH;
}

function getUploadToken() {
  return (localStorage.getItem(UPLOAD_TOKEN_KEY) || '').trim();
}

async function toBlobUrl(url, mimeType) {
  const response = await fetch(url, { mode: 'cors', credentials: 'omit' });
  if (!response.ok) {
    throw new Error(`Failed to load ffmpeg asset: ${url}`);
  }

  const data = await response.arrayBuffer();
  return URL.createObjectURL(new Blob([data], { type: mimeType }));
}

async function getFfmpegAssets() {
  if (isLocalOrigin()) {
    return {
      coreURL: '/lib/ffmpeg-core.js',
      wasmURL: '/lib/ffmpeg-core.wasm',
    };
  }

  if (!remoteFfmpegAssets) {
    remoteFfmpegAssets = {
      coreURL: await toBlobUrl(`${REMOTE_FFMPEG_BASE_URL}/ffmpeg-core.js`, 'text/javascript'),
      wasmURL: await toBlobUrl(`${REMOTE_FFMPEG_BASE_URL}/ffmpeg-core.wasm`, 'application/wasm'),
    };
  }

  return remoteFfmpegAssets;
}

function updateRangeHighlight() {
  const max = parseFloat(rangeStart.max) || 1;
  const startPct = (parseFloat(rangeStart.value) / max) * 100;
  const endPct = (parseFloat(rangeEnd.value) / max) * 100;
  rangeHighlight.style.left = startPct + '%';
  rangeHighlight.style.width = (endPct - startPct) + '%';
}

function updateLabels() {
  const s = parseFloat(rangeStart.value);
  const e = parseFloat(rangeEnd.value);
  startLabel.textContent = formatTime(s);
  endLabel.textContent = formatTime(e);
  const trimDuration = Math.max(0, e - s);
  durationLabel.textContent = `Duration: ${formatTime(trimDuration)}`;
  updateRangeHighlight();
}

function showStatus(msg, progress) {
  status.classList.remove('hidden');
  result.classList.add('hidden');
  statusText.textContent = msg;
  if (progress !== undefined) {
    progressFill.style.width = progress + '%';
  }
}

function hideStatus() {
  status.classList.add('hidden');
}

// --- Drop zone ---
dropZone.addEventListener('click', () => fileInput.click());

dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('drag-over');
});

dropZone.addEventListener('dragleave', () => {
  dropZone.classList.remove('drag-over');
});

dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropZone.classList.remove('drag-over');
  const file = e.dataTransfer.files[0];
  if (file) {
    loadVideo(file);
  }
});

fileInput.addEventListener('change', () => {
  if (fileInput.files[0]) {
    loadVideo(fileInput.files[0]);
  }
});

// --- Video loading ---
function loadVideo(file) {
  sourceFile = file;
  const url = URL.createObjectURL(file);
  video.src = url;
  editor.classList.remove('hidden');
  dropZone.classList.add('hidden');
  result.classList.add('hidden');
  hideStatus();

  video.addEventListener('loadedmetadata', () => {
    const dur = video.duration;
    rangeStart.max = dur;
    rangeEnd.max = dur;
    rangeStart.value = 0;
    rangeEnd.value = dur;
    rangeStart.step = 0.1;
    rangeEnd.step = 0.1;
    updateLabels();
  }, { once: true });
}

// --- Range sliders ---
rangeStart.addEventListener('input', () => {
  const s = parseFloat(rangeStart.value);
  const e = parseFloat(rangeEnd.value);
  if (s >= e) rangeStart.value = Math.max(0, e - 0.1);
  updateLabels();
});

rangeEnd.addEventListener('input', () => {
  const s = parseFloat(rangeStart.value);
  const e = parseFloat(rangeEnd.value);
  if (e <= s) rangeEnd.value = Math.min(parseFloat(rangeEnd.max), s + 0.1);
  updateLabels();
});

// --- Trim buttons ---
setStartBtn.addEventListener('click', () => {
  rangeStart.value = video.currentTime;
  const e = parseFloat(rangeEnd.value);
  if (video.currentTime >= e) rangeEnd.value = Math.min(parseFloat(rangeEnd.max), video.currentTime + 0.1);
  updateLabels();
});

setEndBtn.addEventListener('click', () => {
  rangeEnd.value = video.currentTime;
  const s = parseFloat(rangeStart.value);
  if (video.currentTime <= s) rangeStart.value = Math.max(0, video.currentTime - 0.1);
  updateLabels();
});

previewBtn.addEventListener('click', () => {
  const s = parseFloat(rangeStart.value);
  video.currentTime = s;
  video.play();
  const checkEnd = () => {
    if (video.currentTime >= parseFloat(rangeEnd.value)) {
      video.pause();
      video.removeEventListener('timeupdate', checkEnd);
    }
  };
  video.addEventListener('timeupdate', checkEnd);
});

// --- Upload another ---
uploadAnotherBtn.addEventListener('click', () => {
  editor.classList.add('hidden');
  dropZone.classList.remove('hidden');
  result.classList.add('hidden');
  hideStatus();
  video.src = '';
  sourceFile = null;
  fileInput.value = '';
});

// --- FFmpeg loading ---
async function loadFFmpeg() {
  if (ffmpegLoaded) return;
  showStatus('Loading video trimmer...', 0);

  const { FFmpeg } = FFmpegWASM;
  ffmpeg = new FFmpeg();
  ffmpeg.on('progress', ({ progress }) => {
    showStatus('Trimming...', Math.round(progress * 100));
  });

  await ffmpeg.load(await getFfmpegAssets());
  ffmpegLoaded = true;
}

// --- Trim & Upload ---
trimUploadBtn.addEventListener('click', async () => {
  const workerUrl = getUploadUrl();
  if (!workerUrl) {
    alert('Please set the upload endpoint in the Configuration section first.');
    return;
  }

  if (!sourceFile) return;

  trimUploadBtn.disabled = true;

  try {
    // Load ffmpeg
    await loadFFmpeg();

    // Trim
    const startTime = parseFloat(rangeStart.value);
    const endTime = parseFloat(rangeEnd.value);
    const duration = endTime - startTime;

    if (duration <= 0) {
      alert('Invalid trim range.');
      trimUploadBtn.disabled = false;
      return;
    }

    showStatus('Reading file...', 0);
    const ext = getExtension(sourceFile.name);
    const inputName = 'input' + ext;
    const outputName = 'output' + ext;

    await ffmpeg.writeFile(inputName, await fetchFile(sourceFile));

    showStatus('Trimming...', 0);
    await ffmpeg.exec([
      '-ss', startTime.toString(),
      '-i', inputName,
      '-t', duration.toString(),
      '-c', 'copy',
      '-avoid_negative_ts', 'make_zero',
      outputName,
    ]);

    const data = await ffmpeg.readFile(outputName);
    const blob = new Blob([data.buffer], { type: sourceFile.type || 'video/mp4' });

    // Clean up ffmpeg filesystem
    await ffmpeg.deleteFile(inputName);
    await ffmpeg.deleteFile(outputName);

    // Upload
    showStatus('Uploading...', 0);
    const baseName = sourceFile.name.replace(/\.[^.]+$/, '');
    const label = clipNameInput.value.trim();
    const clipName = label ? `${label}_${baseName}${ext}` : sourceFile.name;

    await uploadToWorker(workerUrl, blob, clipName, getUploadToken());

  } catch (err) {
    console.error(err);
    showStatus('Error: ' + err.message, 0);
  } finally {
    trimUploadBtn.disabled = false;
  }
});

function uploadToWorker(workerUrl, blob, filename, uploadToken) {
  return new Promise((resolve, reject) => {
    const formData = new FormData();
    formData.append('video', blob, filename);
    if (uploadToken) {
      formData.append('token', uploadToken);
    }

    const xhr = new XMLHttpRequest();

    xhr.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable) {
        const pct = Math.round((e.loaded / e.total) * 100);
        showStatus(`Uploading... ${pct}%`, pct);
      }
    });

    xhr.addEventListener('load', () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const resp = JSON.parse(xhr.responseText);
          hideStatus();
          result.classList.remove('hidden');
          if (resp.link) {
            resultLink.href = resp.link;
            resultLink.classList.remove('hidden');
          } else {
            resultLink.classList.add('hidden');
          }
          resolve(resp);
        } catch {
          reject(new Error('Invalid response from server'));
        }
      } else {
        reject(new Error(`Upload failed (${xhr.status}): ${xhr.responseText}`));
      }
    });

    xhr.addEventListener('error', () => reject(new Error('Network error during upload')));
    xhr.addEventListener('abort', () => reject(new Error('Upload aborted')));

    xhr.open('POST', workerUrl);
    xhr.send(formData);
  });
}
