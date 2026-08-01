#!/usr/bin/env bash
# Headless layout self-test: launches a throwaway gnome-shell (software GL, no
# real display, no usbguard daemon) that loads this extension with a mock client
# and logs each device label's allocated vs. natural width. Use it to catch
# clipping / sizing regressions in the device manager without logging out.
#
# Requires the extension to be installed + enabled (it reads enabled-extensions
# from dconf). Run after staging your changes into the install dir.
set -euo pipefail

RES="${1:-1920x1080}"
LOG="$(mktemp -t usbguard-selftest.XXXXXX.log)"

echo "Running headless self-test at ${RES}…  (log: ${LOG})"
timeout 60 env \
  LIBGL_ALWAYS_SOFTWARE=1 GALLIUM_DRIVER=llvmpipe \
  USBGUARD_SELFTEST=1 G_MESSAGES_DEBUG=all \
  dbus-run-session -- gnome-shell --headless --virtual-monitor "${RES}" --wayland \
  >"${LOG}" 2>&1 || true

if grep -qa 'SELFTEST SUMMARY' "${LOG}"; then
    echo "--- container widths ---"
    grep -aE 'contentW=' "${LOG}"
    echo "--- any clipping ---"
    grep -aE 'clipped=true' "${LOG}" || echo "(none)"
    echo "--- summary ---"
    grep -aE 'SELFTEST SUMMARY' "${LOG}"
else
    echo "No self-test output — showing tail of log for diagnosis:"
    tail -n 25 "${LOG}"
    exit 1
fi
