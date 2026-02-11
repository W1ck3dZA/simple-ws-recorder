require('dotenv').config();
const { WebSocketServer } = require('ws');
const { createClient, LiveTranscriptionEvents } = require('@deepgram/sdk');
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
const transcribeEnabled = argv.transcribe !== 'false' && argv.transcribe !== false;
const transcribeLanguage = argv.language || 'en';

// Deepgram client (initialised once if transcription is enabled)
let deepgram = null;
if (transcribeEnabled) {
  const apiKey = process.env.DEEPGRAM_API_KEY;
  if (!apiKey) {
    console.warn('WARNING: DEEPGRAM_API_KEY not set — transcription will be disabled.');
    console.warn('Set it in a .env file or as an environment variable.');
  } else {
    deepgram = createClient(apiKey);
    console.log('Deepgram client initialised — real-time transcription enabled');
  }
}

// Ensure recordings directory exists
const recordingsDir = path.resolve('recordings');
if (!fs.existsSync(recordingsDir)) {
  fs.mkdirSync(recordingsDir, { recursive: true });
}

console.log(`listening on port ${port}`);
console.log(`default WAV config: ${defaultSampleRate}Hz, ${defaultChannels}ch, ${defaultBitDepth}-bit`);
console.log(`recordings directory: ${recordingsDir}`);
console.log(`transcription: ${deepgram ? 'enabled' : 'disabled'} (language: ${transcribeLanguage})`);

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

/**
 * Resolve the Deepgram encoding string from streamInfo.
 * Deepgram expects "linear16", "linear24", etc.
 */
function resolveDeepgramEncoding(streamInfo) {
  const encoding = (streamInfo.encoding || '').toLowerCase();
  if (encoding.includes('linear16') || encoding.includes('l16')) return 'linear16';
  if (encoding.includes('linear24')) return 'linear24';
  if (encoding.includes('mulaw') || encoding.includes('pcmu')) return 'mulaw';
  if (encoding.includes('alaw') || encoding.includes('pcma')) return 'alaw';
  // Default based on bit depth
  const bitDepth = resolveBitDepth(streamInfo);
  return `linear${bitDepth}`;
}

/**
 * Split interleaved stereo PCM audio into two mono buffers.
 * Returns { left: Buffer, right: Buffer }
 */
function splitStereoToMono(buffer, bytesPerSample) {
  const frameSize = bytesPerSample * 2; // 2 channels
  const frameCount = Math.floor(buffer.length / frameSize);
  const left = Buffer.alloc(frameCount * bytesPerSample);
  const right = Buffer.alloc(frameCount * bytesPerSample);

  for (let i = 0; i < frameCount; i++) {
    buffer.copy(left, i * bytesPerSample, i * frameSize, i * frameSize + bytesPerSample);
    buffer.copy(right, i * bytesPerSample, i * frameSize + bytesPerSample, i * frameSize + frameSize);
  }

  return { left, right };
}

/**
 * Format a timestamp (seconds) as MM:SS.
 */
function formatTimestamp(seconds) {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Create a Deepgram live transcription connection for a single channel.
 */
function createDeepgramConnection(label, sampleRate, encoding, transcriptEntries, onError) {
  const options = {
    model: 'nova-2',
    language: transcribeLanguage,
    smart_format: true,
    punctuate: true,
    interim_results: true,
    utterance_end_ms: 1000,
    vad_events: true,
    endpointing: 300,
    encoding: encoding,
    sample_rate: sampleRate,
    channels: 1, // Each connection receives mono audio
  };

  console.log(`[${label}] Opening Deepgram connection with:`, JSON.stringify(options));
  const connection = deepgram.listen.live(options);

  connection.on(LiveTranscriptionEvents.Open, () => {
    console.log(`[${label}] Deepgram connection opened`);
  });

  connection.on(LiveTranscriptionEvents.Transcript, (data) => {
    const transcript = data.channel.alternatives[0].transcript;
    if (transcript && data.is_final) {
      const start = data.start || 0;
      const timestamp = formatTimestamp(start);
      console.log(`[${label}] [${timestamp}] ${transcript}`);
      transcriptEntries.push({
        speaker: label,
        timestamp: start,
        timestampFormatted: timestamp,
        text: transcript,
      });
    }
  });

  connection.on(LiveTranscriptionEvents.SpeechStarted, () => {
    // Voice activity detected — no action needed
  });

  connection.on(LiveTranscriptionEvents.Error, (error) => {
    console.error(`[${label}] Deepgram error:`, error.message || error);
    if (onError) onError(error);
  });

  connection.on(LiveTranscriptionEvents.Close, () => {
    console.log(`[${label}] Deepgram connection closed`);
  });

  // Keep-alive interval
  const keepAliveInterval = setInterval(() => {
    try {
      connection.keepAlive();
    } catch {
      // Connection may already be closed
      clearInterval(keepAliveInterval);
    }
  }, 8000);

  // Attach interval reference for cleanup
  connection._keepAliveInterval = keepAliveInterval;

  return connection;
}

/**
 * Analyse the transcript text using Deepgram's text intelligence API.
 * Returns an object with summary, sentiment, topics, and intents.
 */
async function analyseTranscript(transcriptText) {
  if (!deepgram || !transcriptText || transcriptText.trim().length === 0) {
    return null;
  }

  try {
    console.log('analysing transcript with Deepgram text intelligence...');
    const { result, error } = await deepgram.read.analyzeText(
      { text: transcriptText },
      {
        language: transcribeLanguage,
        summarize: true,
        sentiment: true,
        topics: true,
        intents: true,
      }
    );

    if (error) {
      console.error('Deepgram text analysis error:', error.message || error);
      return null;
    }

    return result;
  } catch (err) {
    console.error('Deepgram text analysis failed:', err.message || err);
    return null;
  }
}

/**
 * Save the transcript entries and analysis to a text file.
 */
async function saveTranscript(filePath, transcriptEntries, streamInfo) {
  if (transcriptEntries.length === 0) {
    console.log('no transcript entries to save');
    return;
  }

  // Sort by timestamp
  transcriptEntries.sort((a, b) => a.timestamp - b.timestamp);

  // Build the full transcript text for analysis
  const transcriptText = transcriptEntries
    .map(e => `${e.speaker}: ${e.text}`)
    .join('\n');

  // Run Deepgram text intelligence analysis
  const analysis = await analyseTranscript(transcriptText);

  const lines = [];
  lines.push('=== Call Transcription ===');
  lines.push(`Date: ${new Date().toISOString()}`);
  if (streamInfo) {
    if (streamInfo.callId) lines.push(`Call ID: ${streamInfo.callId}`);
    if (streamInfo.callerNumber) lines.push(`Caller: ${streamInfo.callerNumber}`);
    if (streamInfo.destinationNumber) lines.push(`Destination: ${streamInfo.destinationNumber}`);
  }

  // Add analysis summary section
  if (analysis) {
    lines.push('');
    lines.push('--- Call Summary ---');
    lines.push('');

    // Summary
    const summary = analysis.results?.summary?.text
      || analysis.results?.summary?.results?.summary?.text;
    if (summary) {
      lines.push(`Summary: ${summary}`);
      lines.push('');
    }

    // Overall sentiment
    const sentimentAvg = analysis.results?.sentiments?.average;
    if (sentimentAvg) {
      lines.push(`Overall Sentiment: ${sentimentAvg.sentiment} (score: ${sentimentAvg.sentiment_score?.toFixed(2)})`);
    }

    // Topics
    const topicSegments = analysis.results?.topics?.results?.topics?.segments
      || analysis.results?.topics?.segments;
    if (topicSegments && topicSegments.length > 0) {
      const allTopics = new Map();
      for (const seg of topicSegments) {
        const topics = seg.topics || [];
        for (const t of topics) {
          const name = t.topic;
          const score = t.confidence_score || t.confidence || 0;
          if (!allTopics.has(name) || allTopics.get(name) < score) {
            allTopics.set(name, score);
          }
        }
      }
      if (allTopics.size > 0) {
        lines.push('');
        lines.push('Topics:');
        for (const [topic, score] of [...allTopics.entries()].sort((a, b) => b[1] - a[1])) {
          lines.push(`  - ${topic} (${(score * 100).toFixed(0)}%)`);
        }
      }
    }

    // Intents
    const intentSegments = analysis.results?.intents?.results?.intents?.segments
      || analysis.results?.intents?.segments;
    if (intentSegments && intentSegments.length > 0) {
      const allIntents = new Map();
      for (const seg of intentSegments) {
        const intents = seg.intents || [];
        for (const i of intents) {
          const name = i.intent;
          const score = i.confidence_score || i.confidence || 0;
          if (!allIntents.has(name) || allIntents.get(name) < score) {
            allIntents.set(name, score);
          }
        }
      }
      if (allIntents.size > 0) {
        lines.push('');
        lines.push('Intents:');
        for (const [intent, score] of [...allIntents.entries()].sort((a, b) => b[1] - a[1])) {
          lines.push(`  - ${intent} (${(score * 100).toFixed(0)}%)`);
        }
      }
    }
  }

  lines.push('');
  lines.push('--- Transcript ---');
  lines.push('');

  for (const entry of transcriptEntries) {
    lines.push(`[${entry.timestampFormatted}] ${entry.speaker}: ${entry.text}`);
  }

  lines.push('');
  lines.push('=== End of Transcription ===');

  fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
  console.log(`saved transcript to: ${path.resolve(filePath)}`);

  // Also log the summary to console
  if (analysis) {
    const summary = analysis.results?.summary?.text
      || analysis.results?.summary?.results?.summary?.text;
    if (summary) {
      console.log(`\n--- Call Summary ---`);
      console.log(summary);
      console.log(`-------------------\n`);
    }
  }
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

  // Transcription state
  // In mod_audio_fork stereo mode:
  //   Channel 0 (left)  = write stream = local party (Caller)
  //   Channel 1 (right) = read stream  = remote party (Callee)
  let dgConnectionCaller = null;  // Channel 0 (left)  — caller / local party
  let dgConnectionCallee = null;  // Channel 1 (right) — callee / remote party
  let dgConnectionMono = null;    // Used when audio is mono
  const transcriptEntries = [];
  let dgReady = false;
  let dgInitialised = false;      // prevent duplicate initialisation
  let dgAudioBuffer = [];         // buffer audio until Deepgram connections are ready
  let wavChannels = defaultChannels;
  let wavBitDepth = defaultBitDepth;
  let wavSampleRate = defaultSampleRate;

  /**
   * Initialise Deepgram live transcription connections.
   */
  function initDeepgram(info) {
    if (!deepgram || dgInitialised) return;
    dgInitialised = true;

    const sampleRate = info ? (parseInt(info.sampleRate) || defaultSampleRate) : defaultSampleRate;
    const channels = info ? resolveChannels(info) : defaultChannels;
    const encoding = info ? resolveDeepgramEncoding(info) : `linear${defaultBitDepth}`;

    wavChannels = channels;
    wavBitDepth = info ? resolveBitDepth(info) : defaultBitDepth;
    wavSampleRate = sampleRate;

    if (channels >= 2) {
      // Stereo: create two separate connections for caller and callee
      dgConnectionCaller = createDeepgramConnection(
        'Caller', sampleRate, encoding, transcriptEntries,
        () => { dgConnectionCaller = null; }
      );
      dgConnectionCallee = createDeepgramConnection(
        'Callee', sampleRate, encoding, transcriptEntries,
        () => { dgConnectionCallee = null; }
      );

      // Wait for both connections to open
      let openCount = 0;
      const onOpen = () => {
        openCount++;
        if (openCount >= 2) {
          dgReady = true;
          flushDgBuffer();
        }
      };

      dgConnectionCaller.on(LiveTranscriptionEvents.Open, onOpen);
      dgConnectionCallee.on(LiveTranscriptionEvents.Open, onOpen);
    } else {
      // Mono: single connection
      dgConnectionMono = createDeepgramConnection(
        'Speaker', sampleRate, encoding, transcriptEntries,
        () => { dgConnectionMono = null; }
      );

      dgConnectionMono.on(LiveTranscriptionEvents.Open, () => {
        dgReady = true;
        flushDgBuffer();
      });
    }
  }

  /**
   * Flush buffered audio to Deepgram connections.
   */
  function flushDgBuffer() {
    if (dgAudioBuffer.length > 0) {
      for (const chunk of dgAudioBuffer) {
        sendToDeepgram(chunk);
      }
      dgAudioBuffer = [];
    }
  }

  /**
   * Send an audio chunk to the appropriate Deepgram connection(s).
   */
  function sendToDeepgram(audioChunk) {
    if (!deepgram) return;

    if (wavChannels >= 2 && dgConnectionCaller && dgConnectionCallee) {
      // Split stereo into two mono streams
      // Channel 0 (left) = Caller, Channel 1 (right) = Callee
      const bytesPerSample = wavBitDepth / 8;
      const { left, right } = splitStereoToMono(audioChunk, bytesPerSample);

      try { dgConnectionCaller.send(left); } catch { /* connection closed */ }
      try { dgConnectionCallee.send(right); } catch { /* connection closed */ }
    } else if (dgConnectionMono) {
      try { dgConnectionMono.send(audioChunk); } catch { /* connection closed */ }
    }
  }

  /**
   * Initialise the WAV writer. Called either when streamInfo is received
   * or on the first binary message if no streamInfo has arrived yet.
   */
  function initWriter(info) {
    wavSampleRate = info ? (parseInt(info.sampleRate) || defaultSampleRate) : defaultSampleRate;
    wavChannels = info ? resolveChannels(info) : defaultChannels;
    wavBitDepth = info ? resolveBitDepth(info) : defaultBitDepth;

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

      // Send to Deepgram for transcription
      if (dgReady) {
        sendToDeepgram(message);
      } else if (deepgram) {
        dgAudioBuffer.push(message);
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

          // Initialise Deepgram after we know the audio format
          if (deepgram && !dgConnectionCaller && !dgConnectionCallee && !dgConnectionMono) {
            initDeepgram(streamInfo);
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

    // Close Deepgram connections and save transcript
    if (dgConnectionCaller) {
      clearInterval(dgConnectionCaller._keepAliveInterval);
      try { dgConnectionCaller.requestClose(); } catch { /* already closed */ }
    }
    if (dgConnectionCallee) {
      clearInterval(dgConnectionCallee._keepAliveInterval);
      try { dgConnectionCallee.requestClose(); } catch { /* already closed */ }
    }
    if (dgConnectionMono) {
      clearInterval(dgConnectionMono._keepAliveInterval);
      try { dgConnectionMono.requestClose(); } catch { /* already closed */ }
    }

    // Save transcript after a short delay to allow final results to arrive
    if (deepgram && outputFile) {
      setTimeout(() => {
        const transcriptFile = outputFile.replace(ext, '.txt');
        saveTranscript(transcriptFile, transcriptEntries, streamInfo);
      }, 2000);
    }
  });

  ws.on('error', (err) => {
    console.error(`WebSocket error from ${clientAddr}: ${err.message}`);
  });

  // If no streamInfo arrives, start Deepgram with defaults after a timeout
  if (deepgram) {
    setTimeout(() => {
      if (!dgConnectionCaller && !dgConnectionCallee && !dgConnectionMono) {
        console.log('no streamInfo received — starting Deepgram with default settings');
        initDeepgram(null);
      }
    }, 3000);
  }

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
