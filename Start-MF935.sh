#!/usr/bin/env bash
cd "$(dirname "$0")"
if command -v python3 >/dev/null 2>&1; then
  python3 MF935-Auto.py
else
  echo "python3 not found. Install Python 3 first."
fi
