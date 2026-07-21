#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

BUILD_MODE="${1:-build}"

PROXY_PATCH_FILE=""
PROXY_URL="${HTTPS_PROXY:-${HTTP_PROXY:-}}"
if [ -n "$PROXY_URL" ]; then
	PROXY_PATCH_FILE="$(mktemp -t pi-link-global-proxy-XXXXXX.cjs)"
	cat > "$PROXY_PATCH_FILE" <<EOF
const { ProxyAgent, setGlobalDispatcher } = require("$SCRIPT_DIR/node_modules/undici");
const proxyUrl = process.env.HTTPS_PROXY || process.env.HTTP_PROXY;
if (proxyUrl) {
	setGlobalDispatcher(new ProxyAgent(proxyUrl));
}
EOF
	export NODE_OPTIONS="${NODE_OPTIONS:-} --require $PROXY_PATCH_FILE"
	echo "==> Detected proxy: $PROXY_URL, patching Node.js fetch"
fi

if [ ! -d "node_modules" ]; then
	echo "==> Installing dependencies..."
	npm install --ignore-scripts
else
	echo "==> node_modules exists, skipping npm install"
fi

echo "==> Building all packages (mode: $BUILD_MODE)..."
if [ "$BUILD_MODE" = "offline" ]; then
	npm run build:offline
else
	npm run build
fi

echo "==> Linking pi CLI to global..."
cd packages/coding-agent
npm link

if [ -n "$PROXY_PATCH_FILE" ] && [ -f "$PROXY_PATCH_FILE" ]; then
	rm -f "$PROXY_PATCH_FILE"
fi

echo "==> Done. Run 'pi --version' from anywhere."
