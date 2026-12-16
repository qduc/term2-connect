#!/usr/bin/env bash
set -eu
exec nsenter -t "${TERM2_TEST_BROWSER_NETNS:?}" -n "${TERM2_TEST_CHROMIUM:?}" "$@"
