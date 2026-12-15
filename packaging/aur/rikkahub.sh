#!/usr/bin/env sh
# Arch Linux / system package launcher for RikkaHub Desktop (GUI).
# Marks the session as package-managed so in-app self-update defers to pacman/AUR,
# and default user data resolves under ${XDG_DATA_HOME:-$HOME/.local/share}/rikkahub-desktop.
export RIKKAHUB_PACKAGE_MANAGED=1
exec /opt/rikkahub-desktop/rikkahub "$@"
