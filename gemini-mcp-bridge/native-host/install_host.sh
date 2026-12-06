#!/bin/bash
set -euo pipefail

HOST_NAME="com.ykplugnova.gemini_mcp_bridge"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
MCP_DIR="$PROJECT_ROOT/mcp-server"
HOST_SCRIPT="$SCRIPT_DIR/host.mjs"
TEMPLATE_JSON="$SCRIPT_DIR/$HOST_NAME.json"

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Error: node was not found in PATH. Install Node.js 18+ first."
  exit 1
fi

EXTENSION_ID="${1:-}"
if [ -z "$EXTENSION_ID" ]; then
  echo "Enter your Chrome Extension ID (copy it from the extension popup or chrome://extensions):"
  read -r EXTENSION_ID
fi

EXTENSION_ID="$(echo "$EXTENSION_ID" | tr -d '[:space:]')"
if [ -z "$EXTENSION_ID" ]; then
  echo "Error: Extension ID is required."
  echo "Usage: ./install_host.sh <chrome-extension-id>"
  exit 1
fi

# 1. Build MCP server if dist/ is missing
if [ ! -f "$MCP_DIR/dist/src/daemon.js" ] || [ ! -f "$MCP_DIR/dist/src/index.js" ]; then
  echo "Building mcp-server..."
  (cd "$MCP_DIR" && npm install --no-audit --no-fund && npm run build)
fi

# 2. Patch shebang in host.mjs to absolute Node path so Chrome can launch it without shell PATH
sed -i.bak "1s|.*|#!$NODE_BIN|" "$HOST_SCRIPT" && rm -f "$HOST_SCRIPT.bak"
chmod +x "$HOST_SCRIPT"

# 3. Detect OS and install manifest for Chrome (and Chromium/Edge/Brave if present)
OS="$(uname -s)"
TARGET_DIRS=()
if [ "$OS" = "Darwin" ]; then
  TARGET_DIRS+=("$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts")
  for EXTRA in \
    "$HOME/Library/Application Support/Chromium/NativeMessagingHosts" \
    "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts" \
    "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"; do
    if [ -d "$(dirname "$EXTRA")" ]; then
      TARGET_DIRS+=("$EXTRA")
    fi
  done
elif [ "$OS" = "Linux" ]; then
  TARGET_DIRS+=("$HOME/.config/google-chrome/NativeMessagingHosts")
  for EXTRA in \
    "$HOME/.config/chromium/NativeMessagingHosts" \
    "$HOME/.config/microsoft-edge/NativeMessagingHosts" \
    "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"; do
    if [ -d "$(dirname "$EXTRA")" ]; then
      TARGET_DIRS+=("$EXTRA")
    fi
  done
else
  echo "Unsupported OS: $OS"
  exit 1
fi

for DIR in "${TARGET_DIRS[@]}"; do
  mkdir -p "$DIR"
  sed \
    -e "s|__HOST_PATH__|$HOST_SCRIPT|g" \
    -e "s|__EXTENSION_ID__|$EXTENSION_ID|g" \
    "$TEMPLATE_JSON" > "$DIR/$HOST_NAME.json"
  echo "Installed native host manifest: $DIR/$HOST_NAME.json"
done

echo ""
echo "Done! You can now click 'Start Server' directly inside the Chrome extension popup."
echo ""
echo "MCP client config (stdio, auto-proxies to the daemon when running):"
cat <<EOF
{
  "mcpServers": {
    "gemini-bridge": {
      "command": "$NODE_BIN",
      "args": [
        "$MCP_DIR/dist/src/index.js"
      ],
      "env": {
        "GEMINI_BRIDGE_HOST": "127.0.0.1",
        "GEMINI_BRIDGE_PORT": "8085"
      }
    }
  }
}
EOF
