"""Render narration lines with Kokoro (local, free, CPU).

Usage: <kokoro venv python> scripts/demo/say.py jobs.json
jobs.json: [{"text": "...", "out": "/abs/line.wav", "voice": "af_heart", "speed": 1.0}, ...]
Model files: $KOKORO_DIR (default ~/.cache/kokoro-onnx)/kokoro-v1.0.onnx and voices-v1.0.bin.
Lines whose `out` already exists are skipped, so re-cuts only render changed text.
"""
import json, os, sys
import soundfile as sf
from kokoro_onnx import Kokoro

d = os.environ.get("KOKORO_DIR", os.path.expanduser("~/.cache/kokoro-onnx"))
jobs = [j for j in json.load(open(sys.argv[1])) if not os.path.exists(j["out"])]
if jobs:
    k = Kokoro(f"{d}/kokoro-v1.0.onnx", f"{d}/voices-v1.0.bin")
    for j in jobs:
        samples, sr = k.create(j["text"], voice=j.get("voice", "af_heart"), speed=j.get("speed", 1.0), lang="en-us")
        sf.write(j["out"], samples, sr)
        print(f"{os.path.basename(j['out'])} {len(samples) / sr:.2f}s", flush=True)
