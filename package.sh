#!/usr/bin/env bash
set -euo pipefail

# Wrapper script for packaging LogPrism into a standalone executable.
# Usage: ./package.sh [options] (forwards all arguments to build:standalone)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if [ "$#" -gt 0 ]; then
  exec npm run build:standalone -- "$@"
else
  exec npm run build:standalone
fi
