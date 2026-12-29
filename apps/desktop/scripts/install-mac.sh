#!/usr/bin/env bash
# Build the app for THIS Mac and install it so it opens like any other app:
# from Applications, Launchpad, Spotlight, the Dock, and a Desktop alias.
#
#   cd apps/desktop && pnpm install && pnpm install:mac
#
# For your own machine only. It is not signed with a Developer ID or
# notarized, so it must not be handed to anyone else (see README, "Before
# this can ship"). A build made on this Mac never carries the quarantine
# flag, so Gatekeeper doesn't block it here and no admin password is needed.
#
# Options:
#   --system      install into /Applications instead of ~/Applications
#   --no-desktop  don't create the Desktop alias
set -euo pipefail

if [[ "$(uname)" != "Darwin" ]]; then
  echo "install-mac.sh only runs on macOS." >&2
  exit 1
fi

TARGET_DIR="$HOME/Applications"
DESKTOP_ALIAS=1
for arg in "$@"; do
  case "$arg" in
    --system) TARGET_DIR="/Applications" ;;
    --no-desktop) DESKTOP_ALIAS=0 ;;
    *) echo "Unknown option: $arg" >&2; exit 1 ;;
  esac
done

cd "$(dirname "$0")/.."

ARCH="$(uname -m)"            # arm64 or x86_64
case "$ARCH" in
  arm64) EB_ARCH="--arm64"; OUT="dist/mac-arm64" ;;
  x86_64) EB_ARCH="--x64"; OUT="dist/mac" ;;
  *) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;;
esac

echo "→ Building for $ARCH (unsigned, this Mac only)…"
node scripts/sync-tokens.js
node scripts/sync-icons.js
BUILD_LOG="$(mktemp)"
if ! CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac dir "$EB_ARCH" >"$BUILD_LOG" 2>&1; then
  cat "$BUILD_LOG" >&2
  echo "Build failed. Nothing was installed." >&2
  exit 1
fi
rm -f "$BUILD_LOG"

APP_SRC="$(find "$OUT" -maxdepth 1 -name '*.app' -print -quit)"
if [[ -z "$APP_SRC" ]]; then
  echo "Build finished but no .app was found in $OUT." >&2
  exit 1
fi
APP_NAME="$(basename "$APP_SRC")"

# Apple Silicon refuses to launch code without any signature, and
# electron-builder's Info.plist edits invalidate Electron's own ad-hoc one.
# An ad-hoc signature ("-") needs no Apple account.
echo "→ Ad-hoc signing…"
codesign --force --deep --sign - "$APP_SRC"

# Load the native transfer module with the built app's own runtime, before
# the installed copy is touched.
echo "→ Checking that direct transfers can load…"
EXE="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP_SRC/Contents/Info.plist")"
if ! ELECTRON_RUN_AS_NODE=1 "$APP_SRC/Contents/MacOS/$EXE" -e 'require(process.argv[1]); process.exit(0)' \
    "$PWD/$APP_SRC/Contents/Resources/app.asar/node_modules/node-datachannel"; then
  echo "The built app can't load its transfer module. Nothing was installed." >&2
  echo "Run 'pnpm install' in apps/desktop, then try again." >&2
  exit 1
fi

# A copy that is still running would be replaced underneath itself.
if pgrep -f "$APP_NAME/Contents/MacOS" >/dev/null; then
  echo "→ Quitting the running copy…"
  osascript -e "quit app \"${APP_NAME%.app}\"" || true
  sleep 2
fi

mkdir -p "$TARGET_DIR"
DEST="$TARGET_DIR/$APP_NAME"
echo "→ Installing to $DEST"
rm -rf "$DEST"
ditto "$APP_SRC" "$DEST"
xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true
# Remove the copy just built, or Spotlight lists the app twice. set -e means this
# is only reached once the install above has succeeded.
rm -rf "$APP_SRC"
# Tell Launch Services about it so Spotlight and Launchpad find it now.
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$DEST" >/dev/null 2>&1 || true

if [[ "$DESKTOP_ALIAS" == 1 ]]; then
  ALIAS="$HOME/Desktop/${APP_NAME%.app}"
  rm -f "$ALIAS"
  # A Finder alias (not a symlink) keeps working if the app is moved, and
  # shows the app's icon.
  if ! osascript -e "tell application \"Finder\" to make alias file to (POSIX file \"$DEST\") at (path to desktop folder) with properties {name:\"${APP_NAME%.app}\"}" >/dev/null 2>&1; then
    ln -s "$DEST" "$ALIAS"
  fi
  echo "→ Desktop shortcut created"
fi

echo
echo "Done. Open it from Applications, Spotlight, or the Desktop shortcut."
echo "Drag it to the Dock to keep it there."
