#!/usr/bin/env bash
# Sets Cloudflare Worker secrets from a Google service account JSON key file.
# Usage: ./setup-secrets.sh path/to/service-account-key.json FOLDER_ID [UPLOAD_TOKEN]

set -euo pipefail

if [ $# -lt 2 ]; then
  echo "Usage: $0 <service-account-key.json> <google-drive-folder-id> [upload-token]"
  echo ""
  echo "  service-account-key.json  — downloaded from Google Cloud Console"
  echo "  google-drive-folder-id    — the ID from the Drive folder URL"
  echo "                              (the string after /folders/ in the URL)"
  echo "  upload-token              — optional shared secret required for uploads"
  exit 1
fi

KEY_FILE="$1"
FOLDER_ID="$2"
UPLOAD_TOKEN="${3:-}"

if [ ! -f "$KEY_FILE" ]; then
  echo "Error: File not found: $KEY_FILE"
  exit 1
fi

EMAIL=$(jq -r '.client_email' "$KEY_FILE")
PRIVATE_KEY=$(jq -r '.private_key' "$KEY_FILE")

if [ -z "$EMAIL" ] || [ "$EMAIL" = "null" ]; then
  echo "Error: Could not read client_email from $KEY_FILE"
  exit 1
fi

echo "Setting secrets for service account: $EMAIL"

echo "$EMAIL" | npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_EMAIL
echo "$PRIVATE_KEY" | npx wrangler secret put GOOGLE_PRIVATE_KEY
echo "$FOLDER_ID" | npx wrangler secret put GOOGLE_DRIVE_FOLDER_ID

if [ -n "$UPLOAD_TOKEN" ]; then
  echo "$UPLOAD_TOKEN" | npx wrangler secret put UPLOAD_TOKEN
fi

echo ""
echo "Done! All secrets have been set."
echo "Remember to share the Drive folder with: $EMAIL"
