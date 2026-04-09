// ClipUp Worker — receives trimmed video and uploads to Google Drive
// Secrets (set via `wrangler secret put`):
//   GOOGLE_SERVICE_ACCOUNT_EMAIL
//   GOOGLE_PRIVATE_KEY
//   GOOGLE_DRIVE_FOLDER_ID
//   UPLOAD_TOKEN (optional shared secret for uploads)

const API_PATH = '/api/upload';
const LEGACY_API_PATH = '/';
const DRIVE_FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';

// Token cache is per-isolate; redeployment resets it.
let cachedToken = null;
let tokenExpiry = 0;
let cachedDailyFolderKey = '';
let cachedDailyFolderId = '';

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const corsHeaders = {
      'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    };

    if (pathname !== API_PATH && pathname !== LEGACY_API_PATH) {
      return new Response('Not found', { status: 404 });
    }

    // CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405, headers: corsHeaders });
    }

    try {
      const formData = await request.formData();
      const requiredUploadToken = (env.UPLOAD_TOKEN || '').trim();
      const providedUploadToken = formData.get('token');
      const file = formData.get('video');

      if (
        requiredUploadToken &&
        (typeof providedUploadToken !== 'string' || providedUploadToken.trim() !== requiredUploadToken)
      ) {
        return jsonResponse({ error: 'Unauthorized' }, 401, corsHeaders);
      }

      if (!file) {
        return jsonResponse({ error: 'No video file provided' }, 400, corsHeaders);
      }

      const maxBytes = parseInt(env.MAX_UPLOAD_BYTES) || 104857600;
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

function jsonResponse(body, status, corsHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });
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

async function resolveUploadFolderId(accessToken, env, rootFolderId) {
  if (!rootFolderId) {
    throw new Error('GOOGLE_DRIVE_FOLDER_ID is not configured');
  }

  const { timeZone, folderName } = getUploadDateParts(env);
  const cacheKey = `${rootFolderId}:${timeZone}:${folderName}`;

  if (cachedDailyFolderKey === cacheKey && cachedDailyFolderId) {
    return cachedDailyFolderId;
  }

  const existingFolderId = await findChildFolderId(accessToken, rootFolderId, folderName);
  const folderId = existingFolderId || await createChildFolder(accessToken, rootFolderId, folderName);

  cachedDailyFolderKey = cacheKey;
  cachedDailyFolderId = folderId;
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
