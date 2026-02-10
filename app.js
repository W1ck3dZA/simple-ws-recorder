const { WebSocketServer } = require('ws');
const wav = require('wav');
const fs = require('fs');
const path = require('path');
const argv = require('minimist')(process.argv.slice(2));

// CLI options (used as defaults; streamInfo overrides when available)
const recordingPath = argv._.length ? argv._[0] : 'audio.wav';
const port = argv.port && parseInt(argv.port) ? parseInt(argv.port) : 3001;
const defaultSampleRate = argv.rate && parseInt(argv.rate) ? parseInt(argv.rate) : 8000;
const defaultChannels = argv.channels && parseInt(argv.channels) ? parseInt(argv.channels) : 2;
const defaultBitDepth = argv.bitDepth && parseInt(argv.bitDepth) ? parseInt(argv.bitDepth) : 16;

// Ensure recordings directory exists
const recordingsDir = path.resolve('recordings');
if (!fs.existsSync(recordingsDir)) {
  fs.mkdirSync(recordingsDir, { recursive: true });
}

console.log(`listening on port ${port}`);
console.log(`default WAV config: ${defaultSampleRate}Hz, ${defaultChannels}ch, ${defaultBitDepth}-bit`);
console.log(`recordings directory: ${recordingsDir}`);

const wss = new WebSocketServer({
  port,
  handleProtocols: (protocols) => {
    // Accept the drachtio audiostream protocol if requested
    if (protocols.has('audiostream.drachtio.org')) {
      return 'audiostream.drachtio.org';
    }
    return false;
  }
});

/**
 * Derive the number of channels from the streamInfo data.
 * The "mode" field can be "stereo" or "mono"; the "channels" field is also available.
 */
function resolveChannels(streamInfo) {
  if (streamInfo.channels && parseInt(streamInfo.channels)) {
    return parseInt(streamInfo.channels);
  }
  if (streamInfo.mode === 'stereo') return 2;
  if (streamInfo.mode === 'mono') return 1;
  return defaultChannels;
}

/**
 * Derive bit depth from the encoding field.
 * "linear16" → 16-bit, "linear24" → 24-bit, etc.
 */
function resolveBitDepth(streamInfo) {
  const encoding = (streamInfo.encoding || '').toLowerCase();
  const match = encoding.match(/(\d+)$/);
  if (match) return parseInt(match[1]);
  return defaultBitDepth;
}

wss.on('connection', (ws, req) => {
  const clientAddr = req.socket.remoteAddress;
  console.log(`\nreceived connection from ${clientAddr}`);

  const ext = path.extname(recordingPath) || '.wav';
  const base = path.basename(recordingPath, ext);

  // State for this connection
  let writer = null;
  let outputFile = null;
  let bytesReceived = 0;
  let audioBuffer = []; // buffer audio until streamInfo arrives
  let streamInfo = null;

  /**
   * Initialise the WAV writer. Called either when streamInfo is received
   * or on the first binary message if no streamInfo has arrived yet.
   */
  function initWriter(info) {
    const wavSampleRate = info ? (parseInt(info.sampleRate) || defaultSampleRate) : defaultSampleRate;
    const wavChannels = info ? resolveChannels(info) : defaultChannels;
    const wavBitDepth = info ? resolveBitDepth(info) : defaultBitDepth;

    // Build filename: use callId directly, or fall back to base + timestamp
    // All recordings go into the recordings/ directory
    if (info && info.callId) {
      outputFile = path.join(recordingsDir, `${info.callId}${ext}`);
    } else {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      outputFile = path.join(recordingsDir, `${base}_${timestamp}${ext}`);
    }

    writer = new wav.FileWriter(outputFile, {
      sampleRate: wavSampleRate,
      channels: wavChannels,
      bitDepth: wavBitDepth
    });

    writer.on('error', (err) => {
      console.error(`WAV writer error: ${err.message}`);
    });

    console.log(`WAV config: ${wavSampleRate}Hz, ${wavChannels}ch, ${wavBitDepth}-bit`);
    console.log(`recording to: ${path.resolve(outputFile)}`);

    // Flush any buffered audio
    if (audioBuffer.length > 0) {
      for (const chunk of audioBuffer) {
        writer.write(chunk);
      }
      audioBuffer = [];
    }
  }

  ws.on('message', (message, isBinary) => {
    if (isBinary) {
      bytesReceived += message.length;
      if (writer) {
        writer.write(message);
      } else {
        // Buffer audio until we know the stream settings
        audioBuffer.push(message);
      }
    } else {
      // Text message — try to parse as JSON
      const text = message.toString();
      console.log(`received text message: ${text}`);

      try {
        const json = JSON.parse(text);

        if (json.type === 'streamInfo' && json.data) {
          streamInfo = json.data;
          console.log(`stream info received:`);
          console.log(`  callId:      ${streamInfo.callId || 'N/A'}`);
          console.log(`  sampleRate:  ${streamInfo.sampleRate}`);
          console.log(`  channels:    ${streamInfo.channels}`);
          console.log(`  encoding:    ${streamInfo.encoding}`);
          console.log(`  mode:        ${streamInfo.mode}`);
          console.log(`  caller:      ${streamInfo.callerNumber || 'N/A'}`);
          console.log(`  destination: ${streamInfo.destinationNumber || 'N/A'}`);
          console.log(`  readCodec:   ${streamInfo.readCodec || 'N/A'}`);
          console.log(`  writeCodec:  ${streamInfo.writeCodec || 'N/A'}`);

          if (!writer) {
            initWriter(streamInfo);
          }
        }
      } catch {
        // Not JSON — already logged above
      }
    }
  });

  ws.on('close', (code, reason) => {
    const reasonStr = reason ? reason.toString() : '';
    console.log(`socket closed ${code}:${reasonStr}`);
    console.log(`total bytes received: ${bytesReceived}`);

    // If we never received streamInfo, init writer now with defaults to flush buffer
    if (!writer && audioBuffer.length > 0) {
      initWriter(null);
    }

    if (writer) {
      writer.end();
      console.log(`saved recording to: ${path.resolve(outputFile)}`);
    }
  });

  ws.on('error', (err) => {
    console.error(`WebSocket error from ${clientAddr}: ${err.message}`);
  });

  // Send a ping every 30 seconds to keep the connection alive
  const pingInterval = setInterval(() => {
    if (ws.readyState === ws.OPEN) {
      ws.ping();
    }
  }, 30000);

  ws.on('close', () => {
    clearInterval(pingInterval);
  });
});

wss.on('error', (err) => {
  console.error(`WebSocket server error: ${err.message}`);
});

console.log(`\nserver ready, waiting for connections...`);
