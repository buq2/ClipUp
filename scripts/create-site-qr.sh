#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  scripts/create-site-qr.sh --site <site-url> [options]

Options:
  --site <url>        Public site URL or full share URL to encode. Required.
  --worker <url>      Optional Worker upload URL to embed in the hash config.
  --token <value>     Optional shared upload token to embed in the hash config.
  --output <path>     Output file path. Defaults to ./clipup-qr.svg
  --format <type>     svg or png. Defaults to svg.
  --margin <number>   QR margin size. Defaults to 2.
  --scale <number>    PNG pixel scale. Defaults to 8. Ignored for SVG.
  --help              Show this help.

Examples:
  scripts/create-site-qr.sh --site https://clipup.example.com --token replace-me
  scripts/create-site-qr.sh --site 'https://clipup.example.com/#eyJ0b2tlbiI6InJlcGxhY2UtbWUifQ=='
  scripts/create-site-qr.sh --site http://localhost:3000 --worker https://clipup-worker.example.com/api/upload --token replace-me --format png --output /tmp/clipup-qr.png
EOF
}

fail() {
  printf 'Error: %s\n' "$1" >&2
  exit 1
}

site_url=''
worker_url=''
token=''
output='clipup-qr.svg'
format='svg'
margin='2'
scale='8'

while (($# > 0)); do
  case "$1" in
    --site)
      site_url="${2:-}"
      shift 2
      ;;
    --worker)
      worker_url="${2:-}"
      shift 2
      ;;
    --token)
      token="${2:-}"
      shift 2
      ;;
    --output)
      output="${2:-}"
      shift 2
      ;;
    --format)
      format="${2:-}"
      shift 2
      ;;
    --margin)
      margin="${2:-}"
      shift 2
      ;;
    --scale)
      scale="${2:-}"
      shift 2
      ;;
    --help)
      usage
      exit 0
      ;;
    *)
      fail "Unexpected argument \"$1\""
      ;;
  esac
done

[[ -n "$site_url" ]] || {
  usage >&2
  exit 1
}

command -v qrencode >/dev/null 2>&1 || fail 'qrencode is not installed or not in PATH'
command -v node >/dev/null 2>&1 || fail 'node is not installed or not in PATH'

case "$format" in
  svg|png) ;;
  *) fail "Unsupported format \"$format\". Use svg or png." ;;
esac

[[ "$margin" =~ ^[0-9]+$ ]] || fail "Invalid margin \"$margin\""
[[ "$scale" =~ ^[0-9]+$ ]] || fail "Invalid scale \"$scale\""
(( scale > 0 )) || fail "Invalid scale \"$scale\""

site_info="$(node -e '
  try {
    const url = new URL(process.argv[1]);
    const normalized = url.toString();
    const baseUrl = new URL(normalized);
    baseUrl.hash = "";
    process.stdout.write(JSON.stringify({
      normalized,
      base: baseUrl.toString(),
      hash: url.hash
    }));
  } catch {
    process.stderr.write(`Invalid site URL: ${process.argv[1]}\n`);
    process.exit(1);
  }
' "$site_url")"

site_url="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).base)' "$site_info")"
site_hash="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).hash || "")' "$site_info")"
site_with_hash="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).normalized)' "$site_info")"

if [[ -n "$site_hash" && ( -n "$worker_url" || -n "$token" ) ]]; then
  fail 'Do not combine a hash-based share URL in --site with --worker or --token'
fi

if [[ -n "$worker_url" ]]; then
  worker_url="$(node -e '
    try {
      process.stdout.write(new URL(process.argv[1]).toString());
    } catch {
      process.stderr.write(`Invalid worker URL: ${process.argv[1]}\n`);
      process.exit(1);
    }
  ' "$worker_url")"
fi

if [[ -n "$site_hash" ]]; then
  share_url="$site_with_hash"
else
  share_url="$(node -e '
    const site = process.argv[1];
    const worker = process.argv[2];
    const token = process.argv[3];
    const config = {};
    if (worker) config.worker = worker;
    if (token) config.token = token;
    process.stdout.write(
      Object.keys(config).length > 0
        ? `${site}#${Buffer.from(JSON.stringify(config), "utf8").toString("base64")}`
        : site
    );
  ' "$site_url" "$worker_url" "$token")"
fi

mkdir -p "$(dirname "$output")"

qr_args=(-o "$output" -m "$margin" -l M)
if [[ "$format" == 'svg' ]]; then
  qr_args+=(-t SVG)
else
  qr_args+=(-t PNG -s "$scale")
fi
qr_args+=("$share_url")

qrencode "${qr_args[@]}"

printf 'Share URL: %s\n' "$share_url"
printf 'QR code: %s\n' "$output"
