#!/bin/bash
cd "$(dirname "$0")"
echo "Starting DistinctMaths..."
(sleep 1 && open "http://127.0.0.1:8765") &
python3 app.py
