// ClipUp Worker — creates Google Drive upload sessions and keeps a legacy
// multipart upload path for older clients.
// Secrets (set via `wrangler secret put`):
//   GOOGLE_SERVICE_ACCOUNT_EMAIL
//   GOOGLE_PRIVATE_KEY
//   GOOGLE_DRIVE_FOLDER_ID
//   UPLOAD_TOKEN (optional shared secret for uploads)

const API_PATH = '/api/upload';
const API_STATUS_PATH = '/api/upload/status';
const LEGACY_API_PATH = '/';
const DRIVE_FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';
const DEFAULT_MAX_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024;
// Subfolders of the daily folder that clients may target. Keeps token holders
// from creating arbitrary folder trees in Drive.
const ALLOWED_UPLOAD_SUBFOLDERS = ['photos'];

// Token/folder caches are per-isolate; redeployment resets them.
let cachedToken = null;
let tokenExpiry = 0;
const folderIdCache = new Map();

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const corsHeaders = {
      'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    };

    if (pathname !== API_PATH && pathname !== API_STATUS_PATH && pathname !== LEGACY_API_PATH) {
      return new Response('Not found', { status: 404 });
    }

    // CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (pathname === API_STATUS_PATH) {
      if (request.method !== 'POST') {
        return new Response('Method not allowed', { status: 405, headers: corsHeaders });
      }
      return handleUploadStatus(request, env, corsHeaders);
    }

    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405, headers: corsHeaders });
    }

    try {
      const contentType = request.headers.get('content-type') || '';
      const requiredUploadToken = (env.UPLOAD_TOKEN || '').trim();
      const maxBytes = getMaxUploadBytes(env);

      if (contentType.includes('application/json')) {
        let payload = null;
        try {
          payload = await request.json();
        } catch {
          return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders);
        }

        if (!isAuthorizedUpload(requiredUploadToken, payload?.token)) {
          return jsonResponse({ error: 'Unauthorized' }, 401, corsHeaders);
        }

        const fileName = sanitizeUploadFileName(payload?.filename);
        const mimeType = sanitizeMimeType(payload?.mimeType);
        const fileSize = parseUploadSize(payload?.size);
        const subfolder = parseUploadSubfolder(payload?.subfolder);

        if (!fileName) {
          return jsonResponse({ error: 'A filename is required' }, 400, corsHeaders);
        }

        if (subfolder === null) {
          return jsonResponse({ error: 'Invalid subfolder' }, 400, corsHeaders);
        }

        if (fileSize === null) {
          return jsonResponse({ error: 'A valid upload size is required' }, 400, corsHeaders);
        }

        if (fileSize > maxBytes) {
          return jsonResponse({ error: `File too large. Max ${Math.round(maxBytes / 1048576)} MB` }, 413, corsHeaders);
        }

        const accessToken = await getAccessToken(env);
        const rootFolderId = (env.GOOGLE_DRIVE_FOLDER_ID || '').trim();
        const folderId = await resolveUploadFolderId(accessToken, env, rootFolderId, subfolder);
        const uploadUrl = await createDriveUploadSession(accessToken, fileName, mimeType, folderId, fileSize);

        return jsonResponse({
          success: true,
          uploadUrl,
          maxBytes,
        }, 200, corsHeaders);
      }

      const formData = await request.formData();
      const providedUploadToken = formData.get('token');
      const file = formData.get('video');

      if (!isAuthorizedUpload(requiredUploadToken, providedUploadToken)) {
        return jsonResponse({ error: 'Unauthorized' }, 401, corsHeaders);
      }

      if (!file) {
        return jsonResponse({ error: 'No video file provided' }, 400, corsHeaders);
      }

      if (file.size > maxBytes) {
        return jsonResponse({ error: `File too large. Max ${Math.round(maxBytes / 1048576)} MB` }, 413, corsHeaders);
      }

      const accessToken = await getAccessToken(env);
      const arrayBuffer = await file.arrayBuffer();
      const fileName = file.name || `clip-${Date.now()}.mp4`;
      const mimeType = file.type || 'video/mp4';

      const rootFolderId = (env.GOOGLE_DRIVE_FOLDER_ID || '').trim();
      const folderId = await resolveUploadFolderId(accessToken, env, rootFolderId);
      console.log('Uploading to folder:', folderId, 'length:', folderId.length);
      const driveResponse = await uploadToDrive(accessToken, arrayBuffer, fileName, mimeType, folderId);

      if (!driveResponse.id) {
        console.error('Drive API error:', JSON.stringify(driveResponse));
        return jsonResponse({ error: 'Failed to upload to Google Drive', details: driveResponse }, 502, corsHeaders);
      }

      return jsonResponse({
        success: true,
        fileId: driveResponse.id,
        link: `https://drive.google.com/file/d/${driveResponse.id}/view`,
      }, 200, corsHeaders);

    } catch (err) {
      console.error('Worker error:', err.stack || err.message || err);
      return jsonResponse({ error: err.message || 'Internal server error' }, 500, corsHeaders);
    }
  },
};

async function handleUploadStatus(request, env, corsHeaders) {
  try {
    let payload;
    try {
      payload = await request.json();
    } catch {
      return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders);
    }

    const uploadUrl = payload?.uploadUrl;
    if (!uploadUrl || !uploadUrl.startsWith('https://www.googleapis.com/')) {
      return jsonResponse({ error: 'Invalid or missing uploadUrl' }, 400, corsHeaders);
    }

    // Query the resumable upload status with a zero-length Content-Range
    const driveRes = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Range': 'bytes */*',
      },
    });

    // 308 = upload still incomplete
    if (driveRes.status === 308) {
      const range = driveRes.headers.get('range') || '';
      return jsonResponse({ status: 'incomplete', range }, 200, corsHeaders);
    }

    // 200/201 = upload completed, response contains the file metadata
    if (driveRes.ok) {
      const data = await driveRes.json();
      return jsonResponse({
        status: 'complete',
        fileId: data.id || '',
        link: data.webViewLink || (data.id ? `https://drive.google.com/file/d/${data.id}/view` : ''),
        name: data.name || '',
      }, 200, corsHeaders);
    }

    const errorBody = await safeReadResponseBody(driveRes);
    return jsonResponse({ error: `Drive status check failed: ${errorBody}` }, 502, corsHeaders);
  } catch (err) {
    console.error('Upload status error:', err.stack || err.message || err);
    return jsonResponse({ error: err.message || 'Status check failed' }, 500, corsHeaders);
  }
}

function jsonResponse(body, status, corsHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });
}

function getMaxUploadBytes(env) {
  const parsed = Number.parseInt(env.MAX_UPLOAD_BYTES, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_UPLOAD_BYTES;
}

function isAuthorizedUpload(requiredUploadToken, providedUploadToken) {
  if (!requiredUploadToken) {
    return true;
  }

  return typeof providedUploadToken === 'string' && providedUploadToken.trim() === requiredUploadToken;
}

function sanitizeUploadFileName(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    return '';
  }

  return trimmed.replace(/[\\/:*?"<>|]+/g, '_');
}

function sanitizeMimeType(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed || 'application/octet-stream';
}

function parseUploadSize(value) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return null;
  }

  return parsed;
}

// Returns '' when no subfolder is requested, the normalized name when it is
// allowed, and null when the value is not on the allowlist.
function parseUploadSubfolder(value) {
  if (value === undefined || value === null || value === '') {
    return '';
  }

  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return ALLOWED_UPLOAD_SUBFOLDERS.includes(normalized) ? normalized : null;
}

// --- Google Auth via Service Account JWT ---

function base64url(str) {
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64urlFromBuffer(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return base64url(binary);
}

async function getAccessToken(env) {
  const now = Math.floor(Date.now() / 1000);

  // Return cached token if still valid (with 60s buffer)
  if (cachedToken && tokenExpiry > now + 60) {
    return cachedToken;
  }

  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claimSet = base64url(JSON.stringify({
    iss: env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    scope: 'https://www.googleapis.com/auth/drive',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }));

  const signingInput = `${header}.${claimSet}`;

  // Parse PEM private key
  const pemBody = env.GOOGLE_PRIVATE_KEY
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/[\r\n\s]/g, '');

  const keyBuffer = Uint8Array.from(atob(pemBody), c => c.charCodeAt(0));

  const key = await crypto.subtle.importKey(
    'pkcs8',
    keyBuffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );

  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(signingInput),
  );

  const jwt = `${signingInput}.${base64urlFromBuffer(signature)}`;

  // Exchange JWT for access token
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}`,
  });

  const tokenData = await tokenRes.json();

  if (!tokenData.access_token) {
    throw new Error(`Token exchange failed: ${JSON.stringify(tokenData)}`);
  }

  cachedToken = tokenData.access_token;
  tokenExpiry = now + (tokenData.expires_in || 3600);
  return cachedToken;
}

function getUploadDateParts(env, now = new Date()) {
  const timeZone = (env.UPLOAD_DATE_TIMEZONE || 'Europe/Helsinki').trim() || 'Europe/Helsinki';
  const formatter = new Intl.DateTimeFormat('en', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = formatter.formatToParts(now);
  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  const day = parts.find((part) => part.type === 'day')?.value;

  if (!year || !month || !day) {
    throw new Error(`Could not format upload date for time zone "${timeZone}"`);
  }

  return {
    timeZone,
    folderName: `${year}-${month}-${day}`,
  };
}

async function resolveUploadFolderId(accessToken, env, rootFolderId, subfolder = '') {
  if (!rootFolderId) {
    throw new Error('GOOGLE_DRIVE_FOLDER_ID is not configured');
  }

  const { timeZone, folderName } = getUploadDateParts(env);
  const dailyFolderId = await findOrCreateChildFolder(
    accessToken,
    rootFolderId,
    folderName,
    `${rootFolderId}:${timeZone}:${folderName}`,
  );

  if (!subfolder) {
    return dailyFolderId;
  }

  return findOrCreateChildFolder(
    accessToken,
    dailyFolderId,
    subfolder,
    `${rootFolderId}:${timeZone}:${folderName}:${subfolder}`,
  );
}

async function findOrCreateChildFolder(accessToken, parentFolderId, folderName, cacheKey) {
  const cachedFolderId = folderIdCache.get(cacheKey);
  if (cachedFolderId) {
    return cachedFolderId;
  }

  const existingFolderId = await findChildFolderId(accessToken, parentFolderId, folderName);
  const folderId = existingFolderId || await createChildFolder(accessToken, parentFolderId, folderName);

  // Cap the cache so a long-lived isolate doesn't accumulate stale days.
  if (folderIdCache.size > 32) {
    folderIdCache.clear();
  }
  folderIdCache.set(cacheKey, folderId);
  return folderId;
}

async function findChildFolderId(accessToken, parentFolderId, folderName) {
  const params = new URLSearchParams({
    q: [
      `mimeType = '${DRIVE_FOLDER_MIME_TYPE}'`,
      `name = '${escapeDriveQueryValue(folderName)}'`,
      `'${parentFolderId}' in parents`,
      'trashed = false',
    ].join(' and '),
    fields: 'files(id,name)',
    pageSize: '1',
    corpora: 'allDrives',
    includeItemsFromAllDrives: 'true',
    supportsAllDrives: 'true',
  });

  const res = await fetch(`https://www.googleapis.com/drive/v3/files?${params}`, {
    headers: {
      'Authorization': `Bearer ${accessToken}`,
    },
  });
  const data = await res.json();

  if (!res.ok) {
    throw new Error(`Drive folder lookup failed: ${JSON.stringify(data)}`);
  }

  return data.files?.[0]?.id || '';
}

async function createChildFolder(accessToken, parentFolderId, folderName) {
  const res = await fetch('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: folderName,
      mimeType: DRIVE_FOLDER_MIME_TYPE,
      parents: [parentFolderId],
    }),
  });
  const data = await res.json();

  if (!res.ok || !data.id) {
    throw new Error(`Drive folder create failed: ${JSON.stringify(data)}`);
  }

  return data.id;
}

function escapeDriveQueryValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

// --- Google Drive Upload (multipart) ---

async function uploadToDrive(accessToken, arrayBuffer, fileName, mimeType, folderId) {
  const boundary = '---clipup_boundary_' + Date.now();

  const metadata = JSON.stringify({
    name: fileName,
    parents: [folderId],
  });

  const encoder = new TextEncoder();

  const prefix = encoder.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`
  );
  const suffix = encoder.encode(`\r\n--${boundary}--`);

  const body = new Uint8Array(prefix.length + arrayBuffer.byteLength + suffix.length);
  body.set(prefix, 0);
  body.set(new Uint8Array(arrayBuffer), prefix.length);
  body.set(suffix, prefix.length + arrayBuffer.byteLength);

  const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
  });

  return res.json();
}

async function createDriveUploadSession(accessToken, fileName, mimeType, folderId, fileSize) {
  const params = new URLSearchParams({
    uploadType: 'resumable',
    supportsAllDrives: 'true',
  });

  const headers = {
    'Authorization': `Bearer ${accessToken}`,
    'Content-Type': 'application/json; charset=UTF-8',
    'X-Upload-Content-Type': mimeType,
  };

  if (Number.isFinite(fileSize) && fileSize >= 0) {
    headers['X-Upload-Content-Length'] = String(fileSize);
  }

  const res = await fetch(`https://www.googleapis.com/upload/drive/v3/files?${params}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: fileName,
      parents: [folderId],
    }),
  });

  const uploadUrl = res.headers.get('location') || res.headers.get('Location');
  if (res.ok && uploadUrl) {
    return uploadUrl;
  }

  const errorDetails = await safeReadResponseBody(res);
  throw new Error(`Drive upload session create failed: ${errorDetails}`);
}

async function safeReadResponseBody(response) {
  const text = await response.text();
  if (!text) {
    return `HTTP ${response.status}`;
  }

  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    return text;
  }
}
