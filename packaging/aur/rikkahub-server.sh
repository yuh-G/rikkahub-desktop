#!/usr/bin/env sh
# Arch Linux / system package launcher for RikkaHub headless server CLI.
export RIKKAHUB_PACKAGE_MANAGED=1
exec /opt/rikkahub-desktop/rikkahub-server "$@"
