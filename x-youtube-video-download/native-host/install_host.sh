#!/bin/bash
set -e

HOST_NAME="com.signalfoundry.downloadapp"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOST_SCRIPT="$SCRIPT_DIR/downloadapp_host.py"

# ---- 1. Set up local Python venv ----
VENV_DIR="$SCRIPT_DIR/.venv"
VENV_PYTHON="$VENV_DIR/bin/python"

if [ ! -x "$VENV_PYTHON" ]; then
  echo "Creating virtual environment at $VENV_DIR ..."
  python3 -m venv "$VENV_DIR"
  echo "Installing dependencies ..."
  "$VENV_PYTHON" -m pip install --quiet -r "$SCRIPT_DIR/requirements.txt"
  echo "Virtual environment ready."
else
  echo "Using existing virtual environment: $VENV_PYTHON"
fi

# ---- 2. Update shebang ----
sed -i.bak "1s|.*|#!$VENV_PYTHON|" "$HOST_SCRIPT" && rm -f "$HOST_SCRIPT.bak"
echo "Shebang updated to: $VENV_PYTHON"

# ---- 3. OS detection ----
detect_os() {
  case "$(uname -s)" in
    Darwin*) echo "macos" ;;
    Linux*)  echo "linux" ;;
    CYGWIN*|MINGW*|MSYS*) echo "windows" ;;
    *)       echo "unknown" ;;
  esac
}

OS=$(detect_os)

if [ "$OS" = "unknown" ]; then
  echo "Error: unsupported OS"
  exit 1
fi

if [ "$OS" = "windows" ]; then
  echo "Windows installation instructions:"
  echo "1. Replace __HOST_PATH__ in $HOST_NAME.json with the absolute path of downloadapp_host.py"
  echo "2. Add registry key HKEY_CURRENT_USER\\Software\\Google\\Chrome\\NativeMessagingHosts\\$HOST_NAME"
  echo "   pointing to the modified JSON file"
  echo "3. Ensure Python 3 with required packages is installed"
  exit 0
fi

# ---- 4. Install Native Host manifest ----
if [ "$OS" = "macos" ]; then
  HOST_DIR="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
else
  HOST_DIR="$HOME/.config/google-chrome/NativeMessagingHosts"
fi

mkdir -p "$HOST_DIR"

# Replace __HOST_PATH__ with the absolute path to downloadapp_host.py
sed "s|__HOST_PATH__|$HOST_SCRIPT|g" "$SCRIPT_DIR/$HOST_NAME.json" > "$HOST_DIR/$HOST_NAME.json"

# Make host script executable
chmod +x "$HOST_SCRIPT"

echo ""
echo "Native host installed to:"
echo "  $HOST_DIR/$HOST_NAME.json"
echo ""
echo "Extension ID: lnbmpcpenlogffmnbckimmoebnjbfnpb"
echo ""
echo "Prerequisites:"
echo "  ffmpeg and yt-dlp must be available in PATH"
echo ""
echo "Done. Load the extension in Chrome and click the icon to use."
