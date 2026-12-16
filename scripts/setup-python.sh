#!/usr/bin/env bash
# Rebuildable Python environment: the workspace checkpoint drops .venv, so this
# restores the two things that need native wheels — curl_cffi for StatsHub sync
# and LightGBM for the model ladders.
set -euo pipefail
cd "$(dirname "$0")/.."
python3 -m venv .venv
.venv/bin/pip install --upgrade pip
.venv/bin/pip install lightgbm scikit-learn pandas numpy curl_cffi
.venv/bin/python3 -c "import curl_cffi, lightgbm; print('python env ready:', curl_cffi.__version__, lightgbm.__version__)"
