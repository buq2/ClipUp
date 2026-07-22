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
let sourceMode = null;
let imageFiles = [];
let imagePreviewUrls = [];
let activeVideoUrl = '';
let remoteFfmpegAssets = null;
let ffmpegLoadPromise = null;
let timelineInteraction = null;
let ffmpegProgressLabel = 'Trimming...';

// Video queue: array of { file, status, link, error }
// status: 'pending' | 'trimming' | 'uploading' | 'done' | 'error'
let videoQueue = [];
let activeQueueIndex = -1;
let backgroundUploads = 0;
let activeTrims = 0;
let activeCaptures = 0;
let imagesUploading = false;
let photoCaptureMode = false;
let localMode = false;

const MIN_TRIM_DURATION = 0.1;
const TIMELINE_DRAG_THRESHOLD_PX = 4;
const SCRUB_PX_PER_FRAME = 3;
const SCRUB_FINE_GAIN = 0.25;
const DEFAULT_FRAME_DURATION = 1 / 30;

// --- DOM ---
const dropZone = document.getElementById('dropZone');
const addMoreZone = document.getElementById('addMoreZone');
const fileInput = document.getElementById('fileInput');
const editor = document.getElementById('editor');
const videoQueue$ = document.getElementById('videoQueue');
const videoQueueList = document.getElementById('videoQueueList');
const videoEditor = document.getElementById('videoEditor');
const imageEditor = document.getElementById('imageEditor');
const video = document.getElementById('videoPlayer');
const videoScrubOverlay = document.getElementById('videoScrubOverlay');
const imageSummary = document.getElementById('imageSummary');
const imageGrid = document.getElementById('imageGrid');
const trimTimeline = document.getElementById('trimTimeline');
const rangeStart = document.getElementById('rangeStart');
const rangeEnd = document.getElementById('rangeEnd');
const rangeHighlight = document.getElementById('rangeHighlight');
const rangeStartHandle = document.getElementById('rangeStartHandle');
const rangeEndHandle = document.getElementById('rangeEndHandle');
const playhead = document.getElementById('playhead');
const timelineScaleStops = Array.from(document.querySelectorAll('[data-scale-stop]'));
const startLabel = document.getElementById('startLabel');
const endLabel = document.getElementById('endLabel');
const durationLabel = document.getElementById('durationLabel');
const previewBtn = document.getElementById('previewTrim');
const captureFrameBtn = document.getElementById('captureFrame');
const photoModeBtn = document.getElementById('photoMode');
const enlargeViewBtn = document.getElementById('enlargeView');
const timelineHint = document.getElementById('timelineHint');
const clipNameInput = document.getElementById('clipName');
const trimUploadBtn = document.getElementById('trimUpload');
const fullUploadBtn = document.getElementById('fullUpload');
const localModeBtn = document.getElementById('localModeToggle');
const status = document.getElementById('status');
const statusText = document.getElementById('statusText');
const progressFill = document.getElementById('progressFill');
const result = document.getElementById('result');
const resultTitle = document.getElementById('resultTitle');
const resultList = document.getElementById('resultList');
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
const LOCAL_MODE_KEY = 'clipup_local_mode';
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
  const safeSeconds = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const m = Math.floor(safeSeconds / 60).toString().padStart(2, '0');
  const s = (safeSeconds % 60).toFixed(1).padStart(4, '0');
  return `${m}:${s}`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / (1024 ** exponent);
  return `${value >= 10 || exponent === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[exponent]}`;
}

function getExtension(filename) {
  const dot = filename.lastIndexOf('.');
  return dot >= 0 ? filename.substring(dot) : '.mp4';
}

function getFileKind(file) {
  if (!file) return 'unknown';

  const type = (file.type || '').toLowerCase();
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('image/')) return 'image';

  const name = (file.name || '').toLowerCase();
  if (/\.(mp4|mov|m4v|webm|avi|mkv)$/i.test(name)) return 'video';
  if (/\.(jpg|jpeg|png|gif|webp|bmp|heic|heif|avif)$/i.test(name)) return 'image';
  return 'unknown';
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

function parseJsonText(text) {
  if (!text) {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function extractErrorMessage(payload) {
  if (!payload) {
    return '';
  }

  if (typeof payload === 'string') {
    return payload;
  }

  if (typeof payload.error === 'string') {
    return payload.error;
  }

  if (payload.error && typeof payload.error.message === 'string') {
    return payload.error.message;
  }

  if (typeof payload.message === 'string') {
    return payload.message;
  }

  return '';
}

function buildDriveLink(fileId) {
  return fileId ? `https://drive.google.com/file/d/${fileId}/view` : '';
}

async function toBlobUrl(url, mimeType) {
  let response;

  if (typeof caches !== 'undefined') {
    const cache = await caches.open('ffmpeg-assets');
    response = await cache.match(url);
    if (!response) {
      response = await fetch(url, { mode: 'cors', credentials: 'omit' });
      if (!response.ok) {
        throw new Error(`Failed to load ffmpeg asset: ${url}`);
      }
      await cache.put(url, response.clone());
    }
  } else {
    response = await fetch(url, { mode: 'cors', credentials: 'omit' });
    if (!response.ok) {
      throw new Error(`Failed to load ffmpeg asset: ${url}`);
    }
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

function clearVideoSource() {
  stopVideoScrubInteraction();
  pendingScrubTime = null;
  scrubSeekInFlight = false;
  resetFrameDurationSampling();
  video.pause();
  video.removeAttribute('src');
  video.load();

  if (activeVideoUrl) {
    URL.revokeObjectURL(activeVideoUrl);
    activeVideoUrl = '';
  }
}

function clearImagePreviews() {
  imagePreviewUrls.forEach((url) => URL.revokeObjectURL(url));
  imagePreviewUrls = [];
}

function resetResultView() {
  result.classList.add('hidden');
  resultTitle.textContent = 'Upload complete!';
  resultList.innerHTML = '';
  resultList.classList.add('hidden');
}

function showUploadResult(title, uploads) {
  hideStatus();
  result.classList.remove('hidden');
  resultTitle.textContent = title;
  resultList.innerHTML = '';

  const entries = uploads.filter((upload) => upload && upload.name);
  const shouldShowList = entries.length > 1;

  if (shouldShowList || entries.length === 1) {
    entries.forEach((upload) => {
      const li = document.createElement('li');
      if (upload.link) {
        const link = document.createElement('a');
        link.href = upload.link;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = upload.name;
        li.appendChild(link);
      } else {
        li.textContent = upload.name;
      }
      resultList.appendChild(li);
    });
    resultList.classList.remove('hidden');
  } else {
    resultList.classList.add('hidden');
  }
}

function updatePrimaryActionLabel() {
  if (sourceMode === 'images') {
    const verb = localMode ? 'Download' : 'Upload';
    trimUploadBtn.textContent = imageFiles.length > 1 ? `${verb} ${imageFiles.length} Images` : `${verb} Image`;
    fullUploadBtn.classList.add('hidden');
    trimUploadBtn.disabled = imagesUploading;
  } else {
    trimUploadBtn.textContent = localMode ? 'Trim & Download' : 'Trim & Upload';
    fullUploadBtn.textContent = localMode ? 'Download Full Video' : 'Upload Full Video';
    fullUploadBtn.classList.remove('hidden');
    trimUploadBtn.disabled = false;
  }
}

function setSourceMode(mode) {
  sourceMode = mode;
  videoEditor.classList.toggle('hidden', mode !== 'video');
  imageEditor.classList.toggle('hidden', mode !== 'images');
  updatePrimaryActionLabel();
}

function renderImageSelection() {
  const totalBytes = imageFiles.reduce((sum, file) => sum + file.size, 0);
  imageSummary.textContent = `${imageFiles.length} image${imageFiles.length === 1 ? '' : 's'} selected • ${formatBytes(totalBytes)}`;
  imageGrid.innerHTML = '';

  imageFiles.forEach((file, index) => {
    const card = document.createElement('div');
    card.className = 'image-card';

    const imgWrap = document.createElement('div');
    imgWrap.className = 'image-card__img-wrap';

    const img = document.createElement('img');
    img.src = imagePreviewUrls[index];
    img.alt = file.name;
    img.loading = 'lazy';
    imgWrap.appendChild(img);

    const removeBtn = document.createElement('button');
    removeBtn.className = 'image-card__remove';
    removeBtn.type = 'button';
    removeBtn.textContent = '\u00d7';
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeImage(index);
    });
    imgWrap.appendChild(removeBtn);

    card.appendChild(imgWrap);

    const meta = document.createElement('div');
    meta.className = 'image-card__meta';

    const name = document.createElement('span');
    name.className = 'image-card__name';
    name.textContent = file.name;
    meta.appendChild(name);

    const size = document.createElement('span');
    size.className = 'image-card__size';
    size.textContent = formatBytes(file.size);
    meta.appendChild(size);

    card.appendChild(meta);
    imageGrid.appendChild(card);
  });
}

function removeImage(index) {
  URL.revokeObjectURL(imagePreviewUrls[index]);
  imageFiles.splice(index, 1);
  imagePreviewUrls.splice(index, 1);

  if (imageFiles.length === 0) {
    resetSelectionState();
    editor.classList.add('hidden');
    dropZone.classList.remove('hidden');
    return;
  }

  renderImageSelection();
  updatePrimaryActionLabel();
}

function resetSelectionState() {
  stopTimelineInteraction();
  clearVideoSource();
  clearImagePreviews();
  sourceFile = null;
  sourceMode = null;
  imageFiles = [];
  videoQueue = [];
  activeQueueIndex = -1;
  videoQueue$.classList.add('hidden');
  videoQueueList.innerHTML = '';
  fileInput.value = '';

  rangeStart.max = 0;
  rangeEnd.max = 0;
  rangeStart.value = 0;
  rangeEnd.value = 0;
  updateTimelineScale();
  updateLabels();
  updatePlayhead();

  imageSummary.textContent = '';
  imageGrid.innerHTML = '';
  setPhotoCaptureMode(false);
  renderCaptureMarkers();
  setSourceMode('video');
}

function buildUploadFilename(originalName, label) {
  return label ? `${label}_${originalName}` : originalName;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function getTimelineDuration() {
  return parseFloat(rangeStart.max) || video.duration || 0;
}

function getTrimRange() {
  return {
    start: parseFloat(rangeStart.value) || 0,
    end: parseFloat(rangeEnd.value) || 0,
  };
}

function getMinTrimDuration() {
  const duration = getTimelineDuration();
  return duration > 0 ? Math.min(MIN_TRIM_DURATION, duration) : MIN_TRIM_DURATION;
}

function normalizeTrimRange(start, end) {
  const duration = getTimelineDuration();
  if (duration <= 0) {
    return { start: 0, end: 0 };
  }

  let nextStart = clamp(Number.isFinite(start) ? start : 0, 0, duration);
  let nextEnd = clamp(Number.isFinite(end) ? end : duration, 0, duration);

  const minDuration = getMinTrimDuration();
  if (nextEnd - nextStart < minDuration) {
    nextEnd = Math.min(duration, nextStart + minDuration);
    nextStart = Math.max(0, Math.min(nextStart, nextEnd - minDuration));
  }

  return { start: nextStart, end: nextEnd };
}

function renderUploadedRanges() {
  trimTimeline.querySelectorAll('.uploaded-range').forEach((el) => el.remove());
  const entry = videoQueue[activeQueueIndex];
  if (!entry) return;

  const duration = getTimelineDuration();
  if (duration <= 0) return;

  entry.uploadedRanges.forEach((range) => {
    const el = document.createElement('div');
    el.className = 'uploaded-range';
    const leftPct = (range.start / duration) * 100;
    const widthPct = ((range.end - range.start) / duration) * 100;
    el.style.left = `${leftPct}%`;
    el.style.width = `${Math.max(0, widthPct)}%`;
    trimTimeline.appendChild(el);
  });
}

function renderCaptureMarkers() {
  trimTimeline.querySelectorAll('.capture-marker').forEach((el) => el.remove());
  const entry = videoQueue[activeQueueIndex];
  if (!entry) return;

  const duration = getTimelineDuration();
  if (duration <= 0) return;

  entry.captureTimes.forEach((time) => {
    const el = document.createElement('div');
    el.className = 'capture-marker';
    el.style.left = `${(time / duration) * 100}%`;
    trimTimeline.appendChild(el);
  });
}

function updateRangeHighlight() {
  const duration = getTimelineDuration();
  if (duration <= 0) {
    rangeHighlight.style.left = '0%';
    rangeHighlight.style.width = '0%';
    return;
  }

  const { start, end } = getTrimRange();
  const startPct = (start / duration) * 100;
  const endPct = (end / duration) * 100;

  rangeHighlight.style.left = `${startPct}%`;
  rangeHighlight.style.width = `${Math.max(0, endPct - startPct)}%`;
}

function updateTimelineScale() {
  const duration = getTimelineDuration();
  timelineScaleStops.forEach((label) => {
    const ratio = parseFloat(label.dataset.scaleStop || '0') || 0;
    label.textContent = formatTime(duration * ratio);
  });
}

function updatePlayhead() {
  const duration = getTimelineDuration();
  const currentTime = duration > 0 ? clamp(video.currentTime || 0, 0, duration) : 0;
  playhead.style.left = `${duration > 0 ? (currentTime / duration) * 100 : 0}%`;
}

function updateLabels() {
  const { start, end } = getTrimRange();
  startLabel.textContent = formatTime(start);
  endLabel.textContent = formatTime(end);
  durationLabel.textContent = `Duration: ${formatTime(Math.max(0, end - start))}`;
  updateRangeHighlight();
}

function setTrimRange(start, end) {
  const nextRange = normalizeTrimRange(start, end);
  rangeStart.value = nextRange.start;
  rangeEnd.value = nextRange.end;
  updateLabels();
  return nextRange;
}

function setTrimStart(start) {
  const { end } = getTrimRange();
  const minDuration = getMinTrimDuration();
  return setTrimRange(
    clamp(Number.isFinite(start) ? start : 0, 0, Math.max(0, end - minDuration)),
    end,
  );
}

function setTrimEnd(end) {
  const duration = getTimelineDuration();
  const { start } = getTrimRange();
  const minDuration = getMinTrimDuration();
  return setTrimRange(
    start,
    clamp(Number.isFinite(end) ? end : duration, Math.min(duration, start + minDuration), duration),
  );
}

function moveTrimStartTo(start) {
  const duration = getTimelineDuration();
  const minDuration = getMinTrimDuration();
  const { end } = getTrimRange();
  const nextStart = clamp(Number.isFinite(start) ? start : 0, 0, duration);
  const nextEnd = Math.max(end, Math.min(duration, nextStart + minDuration));
  return setTrimRange(nextStart, nextEnd);
}

function moveTrimEndTo(end) {
  const duration = getTimelineDuration();
  const minDuration = getMinTrimDuration();
  const { start } = getTrimRange();
  const nextEnd = clamp(Number.isFinite(end) ? end : duration, 0, duration);
  const nextStart = Math.min(start, Math.max(0, nextEnd - minDuration));
  return setTrimRange(nextStart, nextEnd);
}

function getTimelineTimeFromClientX(clientX) {
  const duration = getTimelineDuration();
  if (!trimTimeline || duration <= 0) return 0;

  const rect = trimTimeline.getBoundingClientRect();
  if (!rect.width) return 0;

  const ratio = clamp((clientX - rect.left) / rect.width, 0, 1);
  return ratio * duration;
}

function seekVideo(time) {
  const duration = getTimelineDuration();
  if (duration <= 0) return;

  video.currentTime = clamp(Number.isFinite(time) ? time : 0, 0, duration);
  updatePlayhead();
}

function stopTimelineInteraction(pointerId) {
  if (!timelineInteraction || (pointerId !== undefined && pointerId !== timelineInteraction.pointerId)) {
    return;
  }

  const interaction = timelineInteraction;
  timelineInteraction = null;
  trimTimeline.classList.remove('is-dragging');
  window.removeEventListener('pointermove', handleTimelinePointerMove);
  window.removeEventListener('pointerup', handleTimelinePointerUp);
  window.removeEventListener('pointercancel', handleTimelinePointerUp);

  if (interaction.mode === 'draw') {
    if (!interaction.hasMoved) {
      setTrimRange(interaction.initialRange.start, interaction.initialRange.end);
      seekVideo(interaction.anchorTime);
      return;
    }

    const { start } = getTrimRange();
    seekVideo(start);
    return;
  }

  const activeTime = interaction.mode === 'resize-start'
    ? parseFloat(rangeStart.value)
    : parseFloat(rangeEnd.value);
  seekVideo(activeTime);
}

function handleTimelinePointerMove(event) {
  if (!timelineInteraction || event.pointerId !== timelineInteraction.pointerId) {
    return;
  }

  event.preventDefault();
  const time = getTimelineTimeFromClientX(event.clientX);

  if (timelineInteraction.mode === 'draw') {
    if (Math.abs(event.clientX - timelineInteraction.startX) >= TIMELINE_DRAG_THRESHOLD_PX) {
      timelineInteraction.hasMoved = true;
    }

    if (!timelineInteraction.hasMoved) {
      return;
    }

    setTrimRange(
      Math.min(timelineInteraction.anchorTime, time),
      Math.max(timelineInteraction.anchorTime, time),
    );
    seekVideo(time);
    return;
  }

  if (timelineInteraction.mode === 'resize-start') {
    setTrimStart(time);
    seekVideo(time);
    return;
  }

  setTrimEnd(time);
  seekVideo(time);
}

function handleTimelinePointerUp(event) {
  stopTimelineInteraction(event.pointerId);
}

function startTimelineInteraction(mode, event) {
  if ((event.pointerType === 'mouse' && event.button !== 0) || getTimelineDuration() <= 0) {
    return;
  }

  event.preventDefault();
  const anchorTime = getTimelineTimeFromClientX(event.clientX);

  timelineInteraction = {
    mode,
    pointerId: event.pointerId,
    startX: event.clientX,
    anchorTime,
    hasMoved: false,
    initialRange: getTrimRange(),
  };

  trimTimeline.classList.add('is-dragging');
  window.addEventListener('pointermove', handleTimelinePointerMove);
  window.addEventListener('pointerup', handleTimelinePointerUp);
  window.addEventListener('pointercancel', handleTimelinePointerUp);
}

function handleTimelinePointerDown(event) {
  if (photoCaptureMode) {
    if ((event.pointerType === 'mouse' && event.button !== 0) || getTimelineDuration() <= 0) {
      return;
    }

    event.preventDefault();
    const time = getTimelineTimeFromClientX(event.clientX);
    seekVideo(time);
    capturePhotoAtTime(time);
    return;
  }

  if (event.target === rangeStartHandle || event.target === rangeEndHandle) {
    return;
  }

  startTimelineInteraction('draw', event);
}

function handleTimelineMouseMove(event) {
  if (timelineInteraction) {
    return;
  }

  seekVideo(getTimelineTimeFromClientX(event.clientX));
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

trimTimeline.addEventListener('pointerdown', handleTimelinePointerDown);
trimTimeline.addEventListener('mousemove', handleTimelineMouseMove);
rangeStartHandle.addEventListener('pointerdown', (event) => {
  event.stopPropagation();
  startTimelineInteraction('resize-start', event);
});
rangeEndHandle.addEventListener('pointerdown', (event) => {
  event.stopPropagation();
  startTimelineInteraction('resize-end', event);
});
video.addEventListener('loadedmetadata', updatePlayhead);
video.addEventListener('timeupdate', updatePlayhead);
video.addEventListener('seeking', updatePlayhead);
setSourceMode('video');
resetResultView();
updateTimelineScale();
updateLabels();
updatePlayhead();

// --- Drop zone ---
dropZone.addEventListener('click', () => fileInput.click());
addMoreZone.addEventListener('click', () => fileInput.click());

// Drops are accepted anywhere on the page so new files can be added while
// earlier ones are still trimming or uploading.
function setDragHighlight(active) {
  dropZone.classList.toggle('drag-over', active);
  addMoreZone.classList.toggle('drag-over', active);
}

document.addEventListener('dragover', (e) => {
  e.preventDefault();
  setDragHighlight(true);
});

document.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) {
    setDragHighlight(false);
  }
});

document.addEventListener('drop', (e) => {
  e.preventDefault();
  setDragHighlight(false);
  const files = Array.from(e.dataTransfer.files || []);
  if (files.length > 0) {
    handleSelectedFiles(files);
  }
});

fileInput.addEventListener('change', () => {
  const files = Array.from(fileInput.files || []);
  if (files.length > 0) {
    handleSelectedFiles(files);
  }
  fileInput.value = '';
});

function hasActiveWork() {
  return backgroundUploads > 0 || activeTrims > 0 || activeCaptures > 0 || imagesUploading;
}

function handleSelectedFiles(files) {
  const kinds = files.map(getFileKind);
  const videos = files.filter((_, index) => kinds[index] === 'video');
  const images = files.filter((_, index) => kinds[index] === 'image');
  const editorActive = !editor.classList.contains('hidden');

  if (videos.length > 0 && images.length === 0) {
    if (editorActive && sourceMode === 'video') {
      addVideos(videos);
    } else if (editorActive && hasActiveWork()) {
      alert('Uploads are still in progress. Wait for them to finish before switching to videos.');
    } else {
      loadVideos(videos);
    }
    return;
  }

  if (images.length === files.length && images.length > 0) {
    if (editorActive && sourceMode === 'images') {
      addImages(images);
    } else if (editorActive && hasActiveWork()) {
      alert('Uploads are still in progress. Wait for them to finish before switching to images.');
    } else {
      loadImages(images);
    }
    return;
  }

  alert('Select either videos or images. Mixed selections are not supported.');
}

// --- Video loading ---

function createFfmpegInstance() {
  return (async () => {
    const { FFmpeg } = FFmpegWASM;
    const instance = new FFmpeg();
    await instance.load(await getFfmpegAssets());
    return instance;
  })();
}

function preloadFfmpeg() {
  if (!ffmpegLoadPromise) {
    ffmpegLoadPromise = createFfmpegInstance();
    ffmpegLoadPromise.catch(() => {
      ffmpegLoadPromise = null;
    });
  }
}

function makeQueueEntry(file) {
  return { file, activeUploads: 0, doneCount: 0, photoDoneCount: 0, error: '', trimStart: null, trimEnd: null, clipCount: 0, photoCount: 0, uploadedRanges: [], captureTimes: [] };
}

function loadVideos(files) {
  preloadFfmpeg();
  resetSelectionState();
  setSourceMode('video');
  videoQueue = files.map(makeQueueEntry);
  activeQueueIndex = -1;

  editor.classList.remove('hidden');
  dropZone.classList.add('hidden');
  resetResultView();
  hideStatus();

  videoQueue$.classList.toggle('hidden', videoQueue.length <= 1);
  renderVideoQueue();
  selectQueueItem(0);
}

function addVideos(files) {
  preloadFfmpeg();
  const startIndex = videoQueue.length;
  videoQueue.push(...files.map(makeQueueEntry));
  videoQueue$.classList.toggle('hidden', videoQueue.length <= 1);
  resetResultView();

  // Jump to the first new file unless the user is still editing a pending one.
  const active = videoQueue[activeQueueIndex];
  if (!active || active.activeUploads > 0 || active.doneCount > 0 || active.uploadedRanges.length > 0 || active.error) {
    hideStatus();
    selectQueueItem(startIndex);
  } else {
    renderVideoQueue();
  }
  updatePrimaryActionLabel();
}

function saveCurrentTrimRange() {
  if (activeQueueIndex >= 0 && activeQueueIndex < videoQueue.length) {
    videoQueue[activeQueueIndex].trimStart = parseFloat(rangeStart.value) || 0;
    videoQueue[activeQueueIndex].trimEnd = parseFloat(rangeEnd.value) || 0;
  }
}

function selectQueueItem(index) {
  if (index < 0 || index >= videoQueue.length) return;
  saveCurrentTrimRange();
  activeQueueIndex = index;
  const entry = videoQueue[index];
  sourceFile = entry.file;

  clearVideoSource();
  activeVideoUrl = URL.createObjectURL(entry.file);
  video.src = activeVideoUrl;

  video.addEventListener('loadedmetadata', () => {
    const dur = video.duration;
    rangeStart.max = dur;
    rangeEnd.max = dur;
    rangeStart.step = 0.1;
    rangeEnd.step = 0.1;

    if (entry.trimStart !== null && entry.trimEnd !== null) {
      rangeStart.value = entry.trimStart;
      rangeEnd.value = entry.trimEnd;
    } else {
      rangeStart.value = 0;
      rangeEnd.value = dur;
    }

    updateTimelineScale();
    updateLabels();
    updateRangeHighlight();
    updatePlayhead();
    renderUploadedRanges();
    renderCaptureMarkers();
  }, { once: true });

  renderVideoQueue();
  updatePrimaryActionLabel();
}

function renderVideoQueue() {
  videoQueueList.innerHTML = '';
  videoQueue.forEach((entry, index) => {
    const li = document.createElement('li');
    li.className = 'video-queue__item' + (index === activeQueueIndex ? ' is-active' : '');
    li.addEventListener('click', () => selectQueueItem(index));

    const name = document.createElement('span');
    name.className = 'video-queue__item-name';
    name.textContent = entry.file.name;
    li.appendChild(name);

    if (entry.activeUploads > 0) {
      li.appendChild(makeBadge('uploading', `Uploading${entry.activeUploads > 1 ? ' (' + entry.activeUploads + ')' : ''}`));
    }
    if (entry.doneCount > 0) {
      li.appendChild(makeBadge('done', entry.doneCount === 1 ? 'Done' : `${entry.doneCount} clips`));
    }
    if (entry.photoDoneCount > 0) {
      li.appendChild(makeBadge('photo', entry.photoDoneCount === 1 ? '1 photo' : `${entry.photoDoneCount} photos`));
    }
    if (entry.error) {
      li.appendChild(makeBadge('error', 'Error'));
    }

    videoQueueList.appendChild(li);
  });
}

function makeBadge(type, text) {
  const badge = document.createElement('span');
  badge.className = `video-queue__item-badge video-queue__item-badge--${type}`;
  badge.textContent = text;
  return badge;
}

function loadImages(files) {
  resetSelectionState();
  setSourceMode('images');
  imageFiles = files;
  imagePreviewUrls = files.map((file) => URL.createObjectURL(file));
  renderImageSelection();
  editor.classList.remove('hidden');
  dropZone.classList.add('hidden');
  resetResultView();
  hideStatus();
}

// Appending while an image batch is uploading is safe: uploadSelectedImages
// iterates the live array, so new images join the ongoing batch.
function addImages(files) {
  files.forEach((file) => {
    imageFiles.push(file);
    imagePreviewUrls.push(URL.createObjectURL(file));
  });
  resetResultView();
  renderImageSelection();
  updatePrimaryActionLabel();
}

// --- Range state ---
rangeStart.addEventListener('input', () => {
  setTrimStart(parseFloat(rangeStart.value));
});

rangeEnd.addEventListener('input', () => {
  setTrimEnd(parseFloat(rangeEnd.value));
});

// --- Trim buttons ---
previewBtn.addEventListener('click', () => {
  const { start, end } = getTrimRange();
  video.currentTime = start;
  video.play();
  const checkEnd = () => {
    if (video.currentTime >= end) {
      video.pause();
      video.removeEventListener('timeupdate', checkEnd);
    }
  };
  video.addEventListener('timeupdate', checkEnd);
});

// --- Enlarge view ---
// Widens the editor and raises the video/timeline size caps. A wider timeline
// gives finer time resolution per pixel, which helps photo capture precision.
// Timeline overlays (markers, ranges, playhead) are %-based, so they follow.
let enlargedView = false;

function setEnlargedView(enabled) {
  enlargedView = enabled;
  document.body.classList.toggle('view-enlarged', enabled);
  enlargeViewBtn.textContent = `⛶ Enlarge view: ${enabled ? 'on' : 'off'}`;
  enlargeViewBtn.classList.toggle('is-active', enabled);
  enlargeViewBtn.setAttribute('aria-pressed', String(enabled));
}

enlargeViewBtn.addEventListener('click', () => {
  setEnlargedView(!enlargedView);
});

// --- Local mode ---
// When enabled, trimmed clips, captured photos and selected images are
// downloaded by the browser instead of being uploaded to the Worker/Drive.
function setLocalMode(enabled) {
  localMode = enabled;
  localModeBtn.textContent = `💾 Local mode: ${enabled ? 'on' : 'off'}`;
  localModeBtn.classList.toggle('is-active', enabled);
  localModeBtn.setAttribute('aria-pressed', String(enabled));
  if (enabled) {
    localStorage.setItem(LOCAL_MODE_KEY, '1');
  } else {
    localStorage.removeItem(LOCAL_MODE_KEY);
  }
  updatePrimaryActionLabel();
}

localModeBtn.addEventListener('click', () => {
  setLocalMode(!localMode);
});

setLocalMode(localStorage.getItem(LOCAL_MODE_KEY) === '1');

function saveBlobLocally(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoke later so the browser has time to start reading the blob.
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// --- Photo capture ---
// Frames are grabbed with an off-screen video element so rapid captures don't
// fight each other or the visible player's playback state.
const CAPTURE_TIMEOUT_MS = 30000;
const defaultTimelineHint = timelineHint.textContent;

// --- Video-surface scrubbing (photo capture mode) ---
// Dragging on the video jogs the playhead a fixed number of pixels per frame,
// so precision is independent of clip length (the timeline maps its width to
// the full duration, which is too coarse for frame picking). Shift slows the
// jog further, and a click without a drag captures the current frame.

let videoScrubInteraction = null;
let pendingScrubTime = null;
let scrubSeekInFlight = false;

// Browsers expose no frame-rate API, so the frame duration is estimated from
// presented-frame timestamps. The smallest plausible delta between presented
// frames converges on the true duration; until samples arrive, assume 30 fps.
let sampledFrameDuration = Infinity;
let lastFrameMediaTime = -1;

function getFrameDuration() {
  return Number.isFinite(sampledFrameDuration) ? sampledFrameDuration : DEFAULT_FRAME_DURATION;
}

function resetFrameDurationSampling() {
  sampledFrameDuration = Infinity;
  lastFrameMediaTime = -1;
}

if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) {
  const sampleVideoFrame = (_now, metadata) => {
    // Only sample during playback: frames presented by scrub seeks can be
    // several frames apart, which would inflate the estimate.
    if (video.paused) {
      lastFrameMediaTime = -1;
    } else {
      if (lastFrameMediaTime >= 0) {
        const delta = metadata.mediaTime - lastFrameMediaTime;
        if (delta > 0.003 && delta < 0.25 && delta < sampledFrameDuration) {
          sampledFrameDuration = delta;
        }
      }
      lastFrameMediaTime = metadata.mediaTime;
    }
    video.requestVideoFrameCallback(sampleVideoFrame);
  };
  video.requestVideoFrameCallback(sampleVideoFrame);
}

// Seeks issued faster than the decoder can present frames are coalesced: at
// most one seek is in flight and the newest target replaces any queued one.
function requestScrubSeek(time) {
  pendingScrubTime = clamp(time, 0, getTimelineDuration());
  if (!scrubSeekInFlight) {
    flushScrubSeek();
  }
}

function flushScrubSeek() {
  if (pendingScrubTime === null) {
    scrubSeekInFlight = false;
    return;
  }

  const time = pendingScrubTime;
  pendingScrubTime = null;
  if (Math.abs(time - video.currentTime) < 1e-6) {
    scrubSeekInFlight = false;
    return;
  }

  scrubSeekInFlight = true;
  video.currentTime = time;
}

video.addEventListener('seeked', () => {
  if (scrubSeekInFlight) {
    flushScrubSeek();
  }
});

function stopVideoScrubInteraction(pointerId) {
  if (!videoScrubInteraction || (pointerId !== undefined && pointerId !== videoScrubInteraction.pointerId)) {
    return;
  }

  videoScrubInteraction = null;
  videoScrubOverlay.classList.remove('is-scrubbing');
  window.removeEventListener('pointermove', handleScrubPointerMove);
  window.removeEventListener('pointerup', handleScrubPointerUp);
  window.removeEventListener('pointercancel', handleScrubPointerCancel);
}

function handleScrubPointerMove(event) {
  if (!videoScrubInteraction || event.pointerId !== videoScrubInteraction.pointerId) {
    return;
  }

  event.preventDefault();

  if (!videoScrubInteraction.hasMoved) {
    if (Math.abs(event.clientX - videoScrubInteraction.startX) < TIMELINE_DRAG_THRESHOLD_PX) {
      return;
    }
    videoScrubInteraction.hasMoved = true;
    videoScrubInteraction.lastX = event.clientX;
    return;
  }

  const dx = event.clientX - videoScrubInteraction.lastX;
  videoScrubInteraction.lastX = event.clientX;
  const gain = event.shiftKey ? SCRUB_FINE_GAIN : 1;
  const nextTime = videoScrubInteraction.targetTime + dx * (getFrameDuration() / SCRUB_PX_PER_FRAME) * gain;
  videoScrubInteraction.targetTime = clamp(nextTime, 0, getTimelineDuration());
  requestScrubSeek(videoScrubInteraction.targetTime);
}

function handleScrubPointerUp(event) {
  if (!videoScrubInteraction || event.pointerId !== videoScrubInteraction.pointerId) {
    return;
  }

  const wasClick = !videoScrubInteraction.hasMoved;
  stopVideoScrubInteraction(event.pointerId);
  if (wasClick) {
    capturePhotoAtTime(video.currentTime || 0);
  }
}

function handleScrubPointerCancel(event) {
  stopVideoScrubInteraction(event.pointerId);
}

function handleScrubPointerDown(event) {
  if ((event.pointerType === 'mouse' && event.button !== 0) || getTimelineDuration() <= 0) {
    return;
  }

  event.preventDefault();
  video.pause();

  videoScrubInteraction = {
    pointerId: event.pointerId,
    startX: event.clientX,
    lastX: event.clientX,
    targetTime: video.currentTime || 0,
    hasMoved: false,
  };

  videoScrubOverlay.classList.add('is-scrubbing');
  window.addEventListener('pointermove', handleScrubPointerMove);
  window.addEventListener('pointerup', handleScrubPointerUp);
  window.addEventListener('pointercancel', handleScrubPointerCancel);
}

videoScrubOverlay.addEventListener('pointerdown', handleScrubPointerDown);

function setPhotoCaptureMode(enabled) {
  photoCaptureMode = enabled;
  photoModeBtn.textContent = `Photo capture mode: ${enabled ? 'on' : 'off'}`;
  photoModeBtn.classList.toggle('is-active', enabled);
  photoModeBtn.setAttribute('aria-pressed', String(enabled));
  trimTimeline.classList.toggle('capture-mode', enabled);
  videoScrubOverlay.classList.toggle('hidden', !enabled);
  // Native controls are unreachable under the overlay anyway; dropping them
  // also removes Chrome's gray buffering scrim that flashes on every seek.
  video.controls = !enabled;
  if (!enabled) {
    stopVideoScrubInteraction();
  }
  timelineHint.textContent = enabled
    ? 'Click the timeline to capture that frame, or drag on the video to step through frames (Shift = finer). Click the video or press C to capture. Toggle the mode off to get back to trimming.'
    : defaultTimelineHint;
}

photoModeBtn.addEventListener('click', () => {
  setPhotoCaptureMode(!photoCaptureMode);
});

captureFrameBtn.addEventListener('click', () => {
  capturePhotoAtTime(video.currentTime || 0);
});

// Keyboard shortcut: C captures the current frame. Works in any mode while a
// video is loaded, but not while typing in a field.
document.addEventListener('keydown', (event) => {
  if (event.key !== 'c' && event.key !== 'C') return;
  if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;

  const target = event.target;
  if (target instanceof HTMLElement
    && (target.isContentEditable || /^(input|textarea|select)$/i.test(target.tagName))) {
    return;
  }

  if (sourceMode !== 'video' || editor.classList.contains('hidden')) return;

  event.preventDefault();
  capturePhotoAtTime(video.currentTime || 0);
});

function waitForVideoEvent(videoEl, eventName, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      videoEl.removeEventListener(eventName, onSuccess);
      videoEl.removeEventListener('error', onError);
      clearTimeout(timer);
      fn(value);
    };
    const onSuccess = () => settle(resolve);
    const onError = () => settle(reject, new Error(`Video failed to load (${eventName})`));
    const timer = setTimeout(
      () => settle(reject, new Error(`Timed out waiting for video ${eventName}`)),
      timeoutMs,
    );
    videoEl.addEventListener(eventName, onSuccess, { once: true });
    videoEl.addEventListener('error', onError, { once: true });
  });
}

async function captureVideoFrameBlob(file, timeSec) {
  const url = URL.createObjectURL(file);
  const captureVideo = document.createElement('video');
  captureVideo.muted = true;
  captureVideo.preload = 'auto';
  captureVideo.playsInline = true;

  try {
    captureVideo.src = url;
    await waitForVideoEvent(captureVideo, 'loadedmetadata', CAPTURE_TIMEOUT_MS);

    const duration = Number.isFinite(captureVideo.duration) ? captureVideo.duration : 0;
    captureVideo.currentTime = Math.max(0, duration > 0 ? Math.min(timeSec, duration - 1e-3) : timeSec);
    await waitForVideoEvent(captureVideo, 'seeked', CAPTURE_TIMEOUT_MS);

    const width = captureVideo.videoWidth;
    const height = captureVideo.videoHeight;
    if (width <= 0 || height <= 0) {
      throw new Error('Video has no decodable dimensions');
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').drawImage(captureVideo, 0, 0, width, height);

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    if (!blob) {
      throw new Error('Failed to encode captured frame as JPEG');
    }
    return blob;
  } finally {
    captureVideo.removeAttribute('src');
    captureVideo.load();
    URL.revokeObjectURL(url);
  }
}

async function capturePhotoAtTime(timeSec) {
  const workerUrl = getUploadUrl();
  if (!localMode && !workerUrl) {
    alert('Please set the upload endpoint in the Configuration section first.');
    return;
  }

  const queueIndex = activeQueueIndex;
  const entry = videoQueue[queueIndex];
  if (sourceMode !== 'video' || !entry) return;

  // Reserve the photo number before any awaits so overlapping captures don't
  // collide on the same filename. Failed captures leave a gap, which is fine.
  entry.photoCount++;
  const baseName = entry.file.name.replace(/\.[^.]+$/, '');
  const photoName = buildUploadFilename(
    `${baseName}_photo_${String(entry.photoCount).padStart(3, '0')}.jpg`,
    clipNameInput.value.trim(),
  );

  // Show the timeline marker immediately - feedback before any async work.
  entry.captureTimes.push(timeSec);
  renderCaptureMarkers();
  showStatus(`Capturing ${photoName}...`, 0);

  activeCaptures++;
  try {
    const blob = await captureVideoFrameBlob(entry.file, timeSec);
    startBackgroundUpload(workerUrl, blob, photoName, queueIndex, { subfolder: 'photos', isPhoto: true });
  } catch (err) {
    console.error('Photo capture failed:', err);
    const markerIndex = entry.captureTimes.lastIndexOf(timeSec);
    if (markerIndex >= 0) entry.captureTimes.splice(markerIndex, 1);
    renderCaptureMarkers();
    entry.error = err.message;
    renderVideoQueue();
    if (activeQueueIndex === queueIndex) {
      showStatus('Error: ' + err.message, 0);
    }
  } finally {
    activeCaptures--;
  }
}

// --- Upload another ---
uploadAnotherBtn.addEventListener('click', () => {
  resetSelectionState();
  editor.classList.add('hidden');
  dropZone.classList.remove('hidden');
  resetResultView();
  hideStatus();
});

// --- FFmpeg loading ---
async function loadFFmpeg() {
  if (ffmpegLoaded) return;
  showStatus('Loading video trimmer...', 0);

  if (!ffmpegLoadPromise) {
    ffmpegLoadPromise = createFfmpegInstance();
  }

  ffmpeg = await ffmpegLoadPromise;
  ffmpeg.on('progress', ({ progress }) => {
    showStatus(ffmpegProgressLabel, Math.round(progress * 100));
  });
  ffmpegLoaded = true;
}

function getVideoTrimJob(inputName, startTime, duration, file) {
  const ext = getExtension(file.name);
  const outputName = `output${ext}`;
  const inputArgs = [
    '-ss', startTime.toString(),
    '-i', inputName,
    '-t', duration.toString(),
  ];
  const outputArgs = ['-avoid_negative_ts', 'make_zero', outputName];
  return {
    outputExt: ext,
    outputName,
    mimeType: file.type || 'video/mp4',
    statusLabel: 'Trimming...',
    args: [...inputArgs, '-c', 'copy', ...outputArgs],
    // Some cameras (e.g. Sony XAVC S) record PCM audio, which the MP4 muxer
    // cannot stream-copy; keep the video stream but re-encode audio to AAC.
    fallbackArgs: [...inputArgs, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k', ...outputArgs],
  };
}

async function deleteFfmpegFile(path) {
  if (!path) return;

  try {
    await ffmpeg.deleteFile(path);
  } catch {
    // Ignore cleanup failures when the file does not exist.
  }
}

async function runFfmpeg(args, failureMessage) {
  const exitCode = await ffmpeg.exec(args);
  if (exitCode !== 0) {
    throw new Error(failureMessage);
  }
}

// --- Trim & Upload ---
trimUploadBtn.addEventListener('click', async () => {
  const workerUrl = getUploadUrl();
  if (!localMode && !workerUrl) {
    alert('Please set the upload endpoint in the Configuration section first.');
    return;
  }

  if (sourceMode === 'video' && !sourceFile) return;
  if (sourceMode === 'images' && imageFiles.length === 0) return;

  trimUploadBtn.disabled = true;

  if (sourceMode === 'images') {
    imagesUploading = true;
    try {
      if (localMode) {
        await downloadSelectedImages();
      } else {
        await uploadSelectedImages(workerUrl);
      }
    } catch (err) {
      console.error(err);
      showStatus('Error: ' + err.message, 0);
    } finally {
      imagesUploading = false;
      updatePrimaryActionLabel();
    }
    return;
  }

  // Capture current state before advancing
  const trimFile = sourceFile;
  const trimStart = parseFloat(rangeStart.value);
  const trimEnd = parseFloat(rangeEnd.value);
  const queueIndex = activeQueueIndex;

  // Save range and record it as uploaded immediately
  if (queueIndex >= 0 && queueIndex < videoQueue.length) {
    videoQueue[queueIndex].trimStart = trimStart;
    videoQueue[queueIndex].trimEnd = trimEnd;
    videoQueue[queueIndex].uploadedRanges.push({ start: trimStart, end: trimEnd });
    renderUploadedRanges();
  }

  // Advance to next file immediately so user can keep working
  advanceToNextPending(queueIndex);
  updatePrimaryActionLabel();

  activeTrims++;
  try {
    await trimAndUploadVideo(workerUrl, trimFile, trimStart, trimEnd, queueIndex);
  } catch (err) {
    console.error(err);
    if (queueIndex >= 0 && queueIndex < videoQueue.length) {
      videoQueue[queueIndex].error = err.message;
      renderVideoQueue();
    }
    // Only show error status if user is still on this file
    if (activeQueueIndex === queueIndex) {
      showStatus('Error: ' + err.message, 0);
    }
  } finally {
    activeTrims--;
  }
});

fullUploadBtn.addEventListener('click', async () => {
  const workerUrl = getUploadUrl();
  if (!localMode && !workerUrl) {
    alert('Please set the upload endpoint in the Configuration section first.');
    return;
  }
  if (!sourceFile) return;

  fullUploadBtn.disabled = true;
  const queueIndex = activeQueueIndex;

  advanceToNextPending(queueIndex);
  updatePrimaryActionLabel();

  try {
    await uploadWithoutTrimming(workerUrl, sourceFile, queueIndex);
  } catch (err) {
    console.error(err);
    if (queueIndex >= 0 && queueIndex < videoQueue.length) {
      videoQueue[queueIndex].error = err.message;
      renderVideoQueue();
    }
    if (activeQueueIndex === queueIndex) {
      showStatus('Error: ' + err.message, 0);
    }
  } finally {
    fullUploadBtn.disabled = false;
  }
});

async function uploadWithoutTrimming(workerUrl, file, queueIndex) {
  const label = clipNameInput.value.trim();
  const clipName = buildUploadFilename(file.name, label);
  startBackgroundUpload(workerUrl, file, clipName, queueIndex);
}

async function trimAndUploadVideo(workerUrl, trimFile, startTime, endTime, queueIndex) {
  try {
    await loadFFmpeg();
  } catch (err) {
    console.error('Failed to load ffmpeg:', err);
    const fallback = confirm(
      localMode
        ? 'Video trimmer failed to load on this device. Save the full video without trimming?'
        : 'Video trimmer failed to load on this device. Upload the full video without trimming?'
    );
    if (fallback) {
      await uploadWithoutTrimming(workerUrl, trimFile, queueIndex);
      return;
    }
    throw new Error('Video trimmer is not supported on this device.');
  }

  const duration = endTime - startTime;

  if (duration <= 0) {
    throw new Error('Invalid trim range.');
  }

  const ext = getExtension(trimFile.name);
  const inputName = 'input' + ext;
  let outputName = '';

  try {
    await ffmpeg.writeFile(inputName, await fetchFile(trimFile));

    const trimJob = getVideoTrimJob(inputName, startTime, duration, trimFile);
    outputName = trimJob.outputName;

    ffmpegProgressLabel = trimJob.statusLabel;
    if (activeQueueIndex === queueIndex) {
      showStatus(trimJob.statusLabel, 0);
    }
    const copyExitCode = await ffmpeg.exec(trimJob.args);
    if (copyExitCode !== 0) {
      await deleteFfmpegFile(outputName);
      await runFfmpeg(trimJob.fallbackArgs, 'ffmpeg failed while trimming the video.');
    }

    const data = await ffmpeg.readFile(outputName);
    const blob = new Blob([data.buffer], { type: trimJob.mimeType });

    const baseName = trimFile.name.replace(/\.[^.]+$/, '');
    const label = clipNameInput.value.trim();
    let clipSuffix = '';
    if (queueIndex >= 0 && queueIndex < videoQueue.length) {
      videoQueue[queueIndex].clipCount++;
      if (videoQueue[queueIndex].clipCount > 1) {
        clipSuffix = `_clip${videoQueue[queueIndex].clipCount}`;
      }
    }
    const clipName = buildUploadFilename(`${baseName}${clipSuffix}${trimJob.outputExt}`, label);

    // Start upload in background
    startBackgroundUpload(workerUrl, blob, clipName, queueIndex);
  } finally {
    ffmpegProgressLabel = 'Trimming...';
    await deleteFfmpegFile(inputName);
    await deleteFfmpegFile(outputName);
  }
}

function startBackgroundUpload(workerUrl, blob, clipName, queueIndex, options = {}) {
  const { subfolder = '', isPhoto = false } = options;
  // Capture the mode now so toggling it mid-trim doesn't change where this
  // particular result goes.
  const saveLocally = localMode;

  if (queueIndex >= 0 && queueIndex < videoQueue.length) {
    videoQueue[queueIndex].activeUploads++;
    videoQueue[queueIndex].error = '';
    renderVideoQueue();
  }

  backgroundUploads++;
  showStatus(saveLocally ? `Saving ${clipName}...` : `Uploading ${clipName}...`, 0);

  const delivery = saveLocally
    ? Promise.resolve().then(() => saveBlobLocally(blob, clipName))
    : uploadToWorker(
      workerUrl,
      blob,
      clipName,
      getUploadToken(),
      (pct) => {
        showStatus(`Uploading ${clipName}... ${pct}%`, pct);
      },
      subfolder,
    );

  delivery.then(() => {
    if (queueIndex >= 0 && queueIndex < videoQueue.length) {
      videoQueue[queueIndex].activeUploads--;
      if (isPhoto) {
        videoQueue[queueIndex].photoDoneCount++;
      } else {
        videoQueue[queueIndex].doneCount++;
      }
      renderVideoQueue();
      updatePrimaryActionLabel();
    }
    backgroundUploads--;
    checkAllUploadsComplete();
  }).catch((err) => {
    console.error('Background upload error:', err);
    if (queueIndex >= 0 && queueIndex < videoQueue.length) {
      videoQueue[queueIndex].activeUploads--;
      videoQueue[queueIndex].error = err.message;
      renderVideoQueue();
      updatePrimaryActionLabel();
    }
    backgroundUploads--;
    checkAllUploadsComplete();
  });
}

function advanceToNextPending(justFinishedIndex) {
  if (videoQueue.length <= 1) {
    // Single file mode — nothing to advance to, status shown by upload callbacks
    return;
  }

  let nextIndex = -1;
  for (let i = justFinishedIndex + 1; i < videoQueue.length; i++) {
    if (videoQueue[i].doneCount === 0 && videoQueue[i].activeUploads === 0) { nextIndex = i; break; }
  }
  if (nextIndex >= 0) {
    hideStatus();
    selectQueueItem(nextIndex);
  }
}

function describeUploadCounts(clips, photos) {
  const parts = [];
  if (clips > 0) parts.push(`${clips} clip${clips === 1 ? '' : 's'}`);
  if (photos > 0) parts.push(`${photos} photo${photos === 1 ? '' : 's'}`);
  return parts.join(' + ');
}

function checkAllUploadsComplete() {
  if (backgroundUploads > 0) return;

  const totalClips = videoQueue.reduce((sum, e) => sum + e.doneCount, 0);
  const totalPhotos = videoQueue.reduce((sum, e) => sum + e.photoDoneCount, 0);
  const totalDone = totalClips + totalPhotos;
  const errors = videoQueue.filter((e) => e.error);

  if (totalDone === 0 && errors.length === 0) return;

  const doneVerb = localMode ? 'saved' : 'uploaded';

  if (videoQueue.length <= 1 && totalDone > 0 && errors.length === 0) {
    const label = totalDone === 1 && totalPhotos === 0
      ? (localMode ? 'Saved locally!' : 'Upload complete!')
      : `${describeUploadCounts(totalClips, totalPhotos)} ${doneVerb}!`;
    showUploadResult(label, [{ name: videoQueue[0].file.name }]);
    return;
  }

  if (videoQueue.length <= 1 && totalDone === 0 && errors.length === 1) {
    showStatus('Error: ' + errors[0].error, 0);
    return;
  }

  // Multi-file: show combined results
  const uploads = videoQueue
    .filter((e) => e.doneCount > 0 || e.photoDoneCount > 0)
    .map((e) => ({ name: `${e.file.name} (${describeUploadCounts(e.doneCount, e.photoDoneCount)})` }));
  if (uploads.length > 0) {
    const title = errors.length > 0
      ? `${describeUploadCounts(totalClips, totalPhotos)} ${doneVerb}, ${errors.length} failed`
      : `${describeUploadCounts(totalClips, totalPhotos)} ${doneVerb}!`;
    showUploadResult(title, uploads);
  } else if (errors.length > 0) {
    showStatus('Error: ' + errors[0].error, 0);
  }
}

async function downloadSelectedImages() {
  const label = clipNameInput.value.trim();
  const filenames = [];

  for (const [index, file] of imageFiles.entries()) {
    const filename = buildUploadFilename(file.name, label);
    filenames.push(filename);
    showStatus(`Saving image ${index + 1} of ${imageFiles.length}...`, Math.round(((index + 1) / imageFiles.length) * 100));
    saveBlobLocally(file, filename);
    // Space out programmatic downloads so the browser doesn't drop them.
    if (index < imageFiles.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  showUploadResult(
    `${filenames.length} image${filenames.length === 1 ? '' : 's'} saved locally!`,
    filenames.map((name) => ({ name })),
  );
}

async function uploadSelectedImages(workerUrl) {
  const uploads = [];
  const uploadToken = getUploadToken();
  const label = clipNameInput.value.trim();

  for (const [index, file] of imageFiles.entries()) {
    const filename = buildUploadFilename(file.name, label);
    const startProgress = Math.round((index / imageFiles.length) * 100);
    showStatus(`Preparing image ${index + 1} of ${imageFiles.length}...`, startProgress);

    const response = await uploadToWorker(
      workerUrl,
      file,
      filename,
      uploadToken,
      (pct) => {
        const overall = Math.round(((index + (pct / 100)) / imageFiles.length) * 100);
        showStatus(`Uploading image ${index + 1} of ${imageFiles.length}...`, overall);
      },
    );

    uploads.push({
      name: filename,
      link: response.link || '',
    });
  }

  showUploadResult(
    `${imageFiles.length} image${imageFiles.length === 1 ? '' : 's'} uploaded!`,
    uploads,
  );
}

function uploadToWorker(workerUrl, blob, filename, uploadToken, onProgress, subfolder = '') {
  return requestUploadSession(workerUrl, blob, filename, uploadToken, subfolder)
    .then((uploadUrl) => uploadToDriveSession(uploadUrl, blob, filename, onProgress)
      .catch((err) => {
        // Direct upload to Google Drive succeeds but the browser cannot read the
        // response due to CORS.  Ask the worker to check the upload status.
        if (err.message === 'Network error during direct upload') {
          return checkUploadStatus(workerUrl, uploadUrl, filename);
        }
        throw err;
      }));
}

async function requestUploadSession(workerUrl, blob, filename, uploadToken, subfolder = '') {
  const response = await fetch(workerUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      filename,
      mimeType: blob.type || 'application/octet-stream',
      size: blob.size,
      token: uploadToken || '',
      ...(subfolder ? { subfolder } : {}),
    }),
  });

  const responseText = await response.text();
  const payload = parseJsonText(responseText);

  if (!response.ok) {
    let message = extractErrorMessage(payload) || responseText || `Upload setup failed (${response.status})`;
    if (!payload && /<html/i.test(responseText || '')) {
      message = `Upload setup failed (${response.status}). The Worker may need to be redeployed with the new direct-to-Drive upload flow.`;
    }
    throw new Error(message);
  }

  if (!payload?.uploadUrl) {
    throw new Error('Upload session URL missing from server response. Deploy the updated Worker before using this frontend.');
  }

  return payload.uploadUrl;
}

async function checkUploadStatus(workerUrl, uploadUrl, filename) {
  const statusUrl = workerUrl.replace(/\/?$/, '').replace(/\/api\/upload$/, '') + '/api/upload/status';
  const res = await fetch(statusUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uploadUrl }),
  });

  const payload = parseJsonText(await res.text());

  if (res.ok && payload?.fileId) {
    return {
      fileId: payload.fileId,
      link: payload.link || buildDriveLink(payload.fileId),
      name: payload.name || filename,
    };
  }

  if (res.ok && payload?.status === 'incomplete') {
    throw new Error('Upload did not complete. Please try again.');
  }

  throw new Error(extractErrorMessage(payload) || 'Could not verify upload status');
}

function uploadToDriveSession(uploadUrl, blob, filename, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();

    xhr.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable && onProgress) {
        const pct = Math.round((e.loaded / e.total) * 100);
        onProgress(pct);
      }
    });

    xhr.addEventListener('load', () => {
      const payload = parseJsonText(xhr.responseText);
      if (xhr.status >= 200 && xhr.status < 300) {
        const fileId = payload?.id || '';
        resolve({
          fileId,
          link: payload?.webViewLink || buildDriveLink(fileId),
          name: payload?.name || filename,
        });
        return;
      }

      const message = extractErrorMessage(payload) || xhr.responseText || `Upload failed (${xhr.status})`;
      reject(new Error(message));
    });

    xhr.addEventListener('error', () => reject(new Error('Network error during direct upload')));
    xhr.addEventListener('abort', () => reject(new Error('Upload aborted')));

    xhr.open('PUT', uploadUrl);
    xhr.setRequestHeader('Content-Type', blob.type || 'application/octet-stream');
    xhr.send(blob);
  });
}
