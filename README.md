# ClipUp

Collect trimmed skydiving video clips from jumpers. Videos are trimmed in the browser (no re-encoding) and uploaded to a shared Google Drive folder via a Cloudflare Worker.

## How it works

1. Jumper drops a video file onto the page
2. Selects the relevant portion using trim controls
3. ffmpeg.wasm trims the clip with `-c copy` (lossless, fast — cuts at nearest keyframes)
4. Trimmed clip is uploaded to a Cloudflare Worker, which stores it in Google Drive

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
npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_EMAIL
# Paste the client_email value

npx wrangler secret put GOOGLE_PRIVATE_KEY
# Paste the private_key value (the whole PEM string including -----BEGIN/END-----)

npx wrangler secret put GOOGLE_DRIVE_FOLDER_ID
# Paste the folder ID from the Google Drive folder URL
# (the long string after /folders/ in the URL)

# Deploy
npm run deploy
```

After deploying, note the Worker URL (e.g., `https://clipup-worker.your-account.workers.dev`).

Edit `wrangler.toml` to set `ALLOWED_ORIGIN` to your frontend's domain for production.

### 3. Frontend

#### Local development

```bash
cd frontend
node dev-server.js
# Opens at http://localhost:3000
```

The dev server sets the required `Cross-Origin-Opener-Policy` and `Cross-Origin-Embedder-Policy` headers that ffmpeg.wasm needs for `SharedArrayBuffer`.

Open the page, expand **Configuration** at the bottom, and enter your Worker URL.

#### Production deployment (Cloudflare Pages)

1. Push the repo to GitHub
2. In Cloudflare Dashboard, create a Pages project
3. Set the build output directory to `frontend/`
4. The `_headers` file handles COOP/COEP headers automatically

## Limitations

- **Keyframe-aligned cuts**: Since we use `-c copy` (no re-encoding), trims happen at the nearest keyframe. Cuts may be off by up to ~0.5s. This is a worthwhile tradeoff for speed and no quality loss.
- **Browser memory**: The full source video is loaded into WASM memory for trimming. Very large files (>500 MB) may cause issues on devices with limited RAM.
- **Upload size**: Cloudflare Workers free plan allows 100 MB request bodies. Trimmed clips should typically be well under this.
