# Hermes speech

A small local service with one natural voice, "Matilde", for German and English.
The bridge offers it to the app, which falls back to the phone's own voice.

    app -> bridge (encrypted) -> this service on 127.0.0.1 -> Ogg Opus -> app

- `GET /health` answers once the model is loaded and warmed up.
- `POST /speak {"text", "lang": "de"|"en", "voice": "matilde"}` returns
  `audio/ogg` (Opus, about 24 kbit/s). Errors are JSON with a `code`.
- One synthesis at a time, 3 waiting, 400 characters, 15 seconds. A closed
  connection cancels the request.
- The log has lengths and times, never text. Nothing is stored.

It runs on the CPU: about 620 MB of memory, no graphics card. The voice is style
F4 of Supertonic 3 with speed 1.05 and 8 steps.

**Read [NOTICE.md](NOTICE.md) first**: the model has use restrictions.

## Install

Needs `uv` and an `ffmpeg` with `libopus`. The upstream package is archived, so
everything is pinned: `requirements.txt` by hash, the model by revision and
`model.sha256`.

```bash
dir="$HOME/services/hermes-speech"
revision=3cadd1ee6394adea1bd021217a0e650ede09a323
mkdir -p "$dir/model/onnx" "$dir/model/voice_styles"
cp server.py requirements.txt model.sha256 NOTICE.md "$dir/"
cd "$dir"
uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python --require-hashes -r requirements.txt
cut -c67- model.sha256 | while read -r file; do
  curl --fail --location --limit-rate 5M --output "model/$file" \
    "https://huggingface.co/Supertone/supertonic-3/resolve/$revision/$file"
done
(cd model && sha256sum --check ../model.sha256)
```

Then copy `hermes-speech.service` to `~/.config/systemd/user/` and run
`systemctl --user daemon-reload && systemctl --user enable --now hermes-speech`.

Set `HERMES_SPEECH_SERVICE_URL=http://127.0.0.1:8021` in the bridge's `.env` and
restart the bridge.

| Variable                  | Default  | Meaning                        |
| ------------------------- | -------- | ------------------------------ |
| `HERMES_SPEECH_MODEL_DIR` | required | Directory with the model files |
| `HERMES_SPEECH_PORT`      | `8021`   | Port on 127.0.0.1              |
| `HERMES_SPEECH_THREADS`   | `3`      | CPU threads, at most 4         |
| `HERMES_SPEECH_FFMPEG`    | `ffmpeg` | Encoder                        |

## Test

```bash
python3 -m unittest discover integrations/hermes-speech/tests
```
