# ClipUp

Collect trimmed skydiving video clips from jumpers. Videos are trimmed in the browser, a Cloudflare Worker creates a Google Drive upload session, and the browser uploads the file directly to Drive.

## How it works

1. Jumper drops one video or multiple image files onto the page
2. Videos can be trimmed in the browser using the timeline controls
3. ffmpeg.wasm trims videos with `-c copy` (lossless, fast — cuts at nearest keyframes)
4. Selected files ask the Cloudflare Worker for a Google Drive upload session, then upload directly to a daily `YYYY-MM-DD` folder in Drive
5. Photo capture mode grabs full-resolution frames from the video (via the "Capture frame" button at the playhead, or by clicking the timeline with "Photo capture mode" toggled on) and uploads them as JPGs to a `photos` subfolder inside the daily folder
6. Local mode (the "Local mode" toggle next to the upload buttons) skips the server entirely: trimmed clips, captured photos and selected images are downloaded by the browser instead of being uploaded. No Worker URL or token is needed in this mode. The toggle is remembered per browser. Note that saving several files in a row may trigger the browser's "allow multiple downloads" prompt.

## Setup

### 1. Google Service Account

1. Go to [Google Cloud Console](https://console.cloud.google.com/)
2. Create a project (or use an existing one)
3. Enable the **Google Drive API**
4. Go to **IAM & Admin > Service Accounts** and create a service account
5. Create a JSON key for the service account — download it
6. In Google Drive, create a shared folder for clips
7. **Share that folder** with the service account email (the `client_email` from the JSON key), giving it **Editor** access

### 2. Cloudflare Worker

```bash
cd worker
npm install

# Set secrets from your service account JSON key:
# The folder ID is the string after /folders/ in the Drive folder URL
./setup-secrets.sh path/to/service-account-key.json YOUR_FOLDER_ID [UPLOAD_TOKEN]

# Deploy
npm run deploy
```

After deploying, note the Worker URL (e.g., `https://clipup-worker.your-account.workers.dev`).

If you set `UPLOAD_TOKEN`, the Worker will reject upload-session requests unless that shared secret is present in the request.

Uploads are placed into a daily subfolder under `GOOGLE_DRIVE_FOLDER_ID`. The Worker creates the folder automatically on first upload of the day. By default the date is calculated in the `Europe/Helsinki` timezone; change `UPLOAD_DATE_TIMEZONE` in `worker/wrangler.toml` if needed.

Captured photos go into a `photos` subfolder of the daily folder (`YYYY-MM-DD/photos/`), which the Worker also creates automatically. This requires a Worker deployed from this version or newer — an older Worker ignores the `subfolder` field and places captured photos in the daily folder root.

### 3. Frontend

#### Local development

```bash
cd frontend
node dev-server.js
# Opens at http://localhost:3000
```

The dev server sets the required `Cross-Origin-Opener-Policy` and `Cross-Origin-Embedder-Policy` headers that ffmpeg.wasm needs for `SharedArrayBuffer`.

Open the page, expand **Configuration** at the bottom, and enter your Worker URL. If your Worker uses an upload token, add that there too.

#### Production deployment

`wrangler deploy` serves both the frontend and the upload API from the same Worker deployment.

#### Protected share links

If you configured `UPLOAD_TOKEN`, share the site using a hash-based invite link. The token lives in the URL fragment, which the browser does not send to the Worker automatically.

Production link example:

```bash
node -e 'const worker="https://clipup-worker.your-account.workers.dev"; const token="replace-me"; const config=Buffer.from(JSON.stringify({token})).toString("base64"); console.log(`${worker}/#${config}`)'
```

Local frontend link example:

```bash
node -e 'const site="http://localhost:3000"; const worker="https://clipup-worker.your-account.workers.dev/api/upload"; const token="replace-me"; const config=Buffer.from(JSON.stringify({worker, token})).toString("base64"); console.log(`${site}/#${config}`)'
```

QR code example:

```bash
scripts/create-site-qr.sh \
  --site https://clipup-worker.your-account.workers.dev \
  --token replace-me \
  --output /tmp/clipup-qr.svg
```

For a local frontend that needs an explicit Worker URL:

```bash
scripts/create-site-qr.sh \
  --site http://localhost:3000 \
  --worker https://clipup-worker.your-account.workers.dev/api/upload \
  --token replace-me \
  --format png \
  --output /tmp/clipup-qr.png
```

The script uses `qrencode`, prints the final share URL, and writes the QR image to the chosen output path.
If you already have a full share URL with a `#...` fragment, you can pass it directly with `--site` and the script will use it as-is.

## Limitations

- **Keyframe-aligned cuts**: Since we use `-c copy` (no re-encoding), trims happen at the nearest keyframe. Cuts may be off by up to ~0.5s. This is a worthwhile tradeoff for speed and no quality loss.
- **Browser memory**: The full source video is loaded into WASM memory for trimming. Very large files (>500 MB) may cause issues on devices with limited RAM.
- **Upload size**: The file body no longer passes through Cloudflare. The Worker only creates the Google Drive resumable upload session, so your practical limit is `MAX_UPLOAD_BYTES` plus Google Drive's own limits rather than the Worker request-body cap.
