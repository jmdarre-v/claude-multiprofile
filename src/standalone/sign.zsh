#!/bin/zsh -f
# Adapted from claude-desktop-profiles, bin/claude-profiles.
# Copyright (c) 2026 Serhii Chernenko. MIT, see LICENSE in this directory.
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
app=$1
identity=$2
entitlements=$3
pb=/usr/libexec/PlistBuddy

sign() {
  local target=$1 key
  local -a options
  options=(--force --sign "$identity" --timestamp=none)
  if codesign -d --entitlements - --xml "$target" > "$entitlements" 2>/dev/null && [[ -s $entitlements ]]; then
    # Developer Team entitlements cannot be transferred to a local signature.
    for key in ${(f)"$($pb -c Print "$entitlements" | awk -F' = ' '/^    [^ }]/{sub(/^ +/,"",$1); print $1}')"}; do
      case $key in
        com.apple.developer.*|com.apple.application-identifier|keychain-access-groups|*team-identifier)
          $pb -c "Delete :$key" "$entitlements" ;;
      esac
    done
    options+=(--entitlements "$entitlements")
  fi
  codesign "${options[@]}" "$target"
}

# Sign inside out. The final bundle signature covers its main executable.
find "$app/Contents" -depth \( -type d \( -name '*.app' -o -name '*.framework' -o -name '*.xpc' -o -name '*.appex' \) \
  -o -type f \( -perm -u+x -o -name '*.dylib' -o -name '*.node' -o -name '*.so' \) \) -print0 |
while IFS= read -r -d '' item; do
  [[ "$item" != "$app/Contents/MacOS/Claude" ]] || continue
  if [[ -d $item || "$(file -b "$item")" == *Mach-O* ]]; then
    sign "$item"
  fi
done
sign "$app"
codesign --verify --deep --strict "$app"
