# Simple WebSocket Audio Recorder & Transcriber

A lightweight WebSocket server that captures incoming binary audio streams, saves them as WAV files, and provides **real-time speech-to-text transcription** using [Deepgram](https://deepgram.com/). Designed for testing [mod_audio_fork](https://github.com/davehorton/drachtio-freeswitch-modules/blob/master/modules/mod_audio_fork/README.md) and other WebSocket-based audio streaming integrations.

## Features

- **Real-time transcription** — Streams audio to Deepgram's Nova-2 model for live speech-to-text as the call progresses. Stereo calls are split into separate channels so each speaker (Caller/Callee) is transcribed independently.
- **Post-call summary & analysis** — When the call ends, the transcript is sent to Deepgram's Text Intelligence API for automatic summarization, sentiment analysis, topic detection, and intent recognition.
- **Transcript output** — A timestamped `.txt` file is saved alongside the `.wav` recording, including the call summary, sentiment, topics, intents, and full transcript.
- **Automatic stream detection** — Parses incoming `streamInfo` JSON messages to auto-configure sample rate, channels, and bit depth from the actual stream.
- **Call-ID filenames** — When a `callId` is present in the stream metadata, it is used as the filename for easy correlation with call records.
- **WAV recording** — Incoming binary audio is written directly to `.wav` files.
- **Drachtio protocol support** — Automatically negotiates the `audiostream.drachtio.org` sub-protocol when requested by the client.
- **Per-connection files** — Each WebSocket connection produces a unique file, so concurrent connections never overwrite each other.
- **Audio buffering** — Binary audio received before the `streamInfo` message is buffered and flushed once the stream settings are known.
- **Text message logging** — Any non-binary (JSON/text) messages received on the socket are logged to the console.
- **Keep-alive pings** — Sends a WebSocket ping every 30 seconds to prevent idle timeouts.

## Prerequisites

- [Node.js](https://nodejs.org/) (v14 or later recommended)
- npm
- A [Deepgram API key](https://console.deepgram.com/) (for transcription)

## Installation

```bash
cd simple-ws-recorder
npm install
```

## Environment Setup

Copy the example environment file and add your Deepgram API key:

```bash
cp .env.example .env
```

Edit `.env` and set your key:

```
DEEPGRAM_API_KEY=your_deepgram_api_key_here
```

> If no API key is set, the server will still record audio but transcription will be disabled.

## Usage

```bash
node app.js [options] [filename]
```

### Positional argument

| Argument   | Description                                      | Default     |
|------------|--------------------------------------------------|-------------|
| `filename` | Base path/name for the output WAV file           | `audio.wav` |

### Options

| Flag            | Description                              | Default |
|-----------------|------------------------------------------|---------|
| `--port`        | TCP port the WebSocket server listens on | `3001`  |
| `--rate`        | Default sample rate in Hz                | `8000`  |
| `--channels`    | Default number of audio channels         | `2`     |
| `--bitDepth`    | Default bits per sample                  | `16`    |
| `--transcribe`  | Enable/disable transcription             | `true`  |
| `--language`    | Language code for transcription          | `en`    |

> **Note:** The `--rate`, `--channels`, and `--bitDepth` flags serve as defaults. When a `streamInfo` message is received from the client, the WAV writer is automatically configured using the stream's actual settings instead.

### Examples

Start with all defaults (port 3001, 8 kHz stereo 16-bit, transcription enabled):

```bash
node app.js
```

Record to a custom path on a different port:

```bash
node app.js --port 8080 recording.wav
```

Record with custom default settings:

```bash
node app.js --rate 16000 --channels 2 call.wav
```

Disable transcription (recording only):

```bash
node app.js --transcribe false
```

Transcribe in a different language:

```bash
node app.js --language es
```

You can also use the npm start script:

```bash
npm start
```

## How It Works

1. The server starts a WebSocket server on the configured port.
2. When a client connects, incoming binary audio is **buffered** in memory.
3. When a `streamInfo` JSON message is received, the server:
   - Extracts the **callId**, **sampleRate**, **channels** (or **mode**), and **encoding** (e.g. `linear16`).
   - Creates a WAV file writer configured with the stream's actual settings.
   - Uses the **callId** as the filename (e.g. `7a9b115d-2a93-460c-b4e9-df78ff9d6108.wav`).
   - Flushes all buffered audio to the file.
   - **Opens Deepgram live transcription connections** — for stereo audio, two separate connections are created (one per channel) so Caller and Callee speech is transcribed independently.
4. Subsequent binary messages are written directly to the WAV file **and** forwarded to Deepgram for real-time transcription.
   - For stereo audio, each chunk is split into left (Caller) and right (Callee) mono streams before being sent to the respective Deepgram connection.
5. Transcription results are logged to the console in real-time with timestamps and speaker labels.
6. If no `streamInfo` is received within 3 seconds, the server falls back to CLI defaults and a timestamp-based filename.
7. When the client disconnects:
   - The WAV file is finalized and the total bytes received are logged.
   - Deepgram live transcription connections are closed gracefully.
   - The full transcript is sent to **Deepgram's Text Intelligence API** for analysis (summary, sentiment, topics, intents).
   - A `.txt` file is saved alongside the recording containing the call summary, analysis results, and full transcript.

### streamInfo message format

The server expects a JSON text message with this structure:

```json
{
  "type": "streamInfo",
  "data": {
    "callId": "7a9b115d-2a93-460c-b4e9-df78ff9d6108",
    "sampleRate": 8000,
    "channels": 2,
    "encoding": "linear16",
    "mode": "stereo",
    "callerNumber": "+27623182874",
    "destinationNumber": "+27100562194",
    "readCodec": "PCMA",
    "writeCodec": "PCMA"
  }
}
```

The following fields are used to configure the WAV writer and Deepgram:

| Field        | Used for                                                                 |
|--------------|--------------------------------------------------------------------------|
| `callId`     | Output filename (falls back to ISO timestamp if absent)                  |
| `sampleRate` | WAV sample rate & Deepgram stream configuration                         |
| `channels`   | Number of audio channels (also inferred from `mode` if not present)      |
| `encoding`   | Bit depth & Deepgram encoding — extracted from the trailing number (e.g. `linear16` → 16-bit). Also supports `mulaw`/`alaw` codecs. |

All other fields (`callerNumber`, `destinationNumber`, `readCodec`, `writeCodec`, `mode`) are logged to the console and included in the transcript file header.

## Output

All recorded files and transcripts are saved in the `recordings/` directory (created automatically on startup):

```
recordings/
├── 7a9b115d-2a93-460c-b4e9-df78ff9d6108.wav   # WAV recording
├── 7a9b115d-2a93-460c-b4e9-df78ff9d6108.txt   # Transcript
├── a1b2c3d4-e5f6-7890-abcd-ef1234567890.wav   # WAV recording
├── a1b2c3d4-e5f6-7890-abcd-ef1234567890.txt   # Transcript
└── audio_2026-02-10T10-53-18-979Z.wav          # timestamp fallback
```

### Transcript format

```
=== Call Transcription ===
Date: 2026-02-10T20:15:30.000Z
Call ID: 7a9b115d-2a93-460c-b4e9-df78ff9d6108
Caller: +27623182874
Destination: +27100562194

--- Call Summary ---

Summary: The caller contacted support to update their billing address. The agent assisted with the change and confirmed the update was successful.

Overall Sentiment: positive (score: 0.72)

Topics:
  - Account Management (92%)
  - Billing (87%)

Intents:
  - Update Information (95%)
  - Request Assistance (80%)

--- Transcript ---

[00:01] Caller: Hello, I'm calling about my account.
[00:04] Callee: Sure, how can I help you today?
[00:08] Caller: I'd like to update my billing address.

=== End of Transcription ===
```

## Dependencies

| Package                                                        | Purpose                          |
|----------------------------------------------------------------|----------------------------------|
| [ws](https://www.npmjs.com/package/ws)                         | WebSocket server implementation  |
| [wav](https://www.npmjs.com/package/wav)                       | WAV file writing                 |
| [minimist](https://www.npmjs.com/package/minimist)             | CLI argument parsing             |
| [@deepgram/sdk](https://www.npmjs.com/package/@deepgram/sdk)  | Real-time speech-to-text & text intelligence (summary, sentiment, topics, intents) |
| [dotenv](https://www.npmjs.com/package/dotenv)                 | Environment variable loading     |

## License

MIT
