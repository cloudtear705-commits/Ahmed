// server.js (live streaming + JSON + legacy support)
const express = require('express');
const { spawn } = require('child_process');
const { exec } = require('child_process');
const http = require('http');
const path = require('path');

const app = express();
const PORT = parseInt(process.env.PORT || '8080', 10);
const LEGACY_PORT = 3000;
const SERVER_ID = process.env.SERVER_ID || 32700; // Djezzy Oran
const isWin = process.platform === 'win32';
const SPEEDTEST_BIN = isWin ? `"${path.join(__dirname, 'speedtest.exe')}"` : 'speedtest';
const FRONTEND_DIR = path.join(__dirname, 'frontend');

app.use(express.static(FRONTEND_DIR));

// ---- Helper to run a single test and return RAW Ookla JSON ----
function runSpeedtestJSON(res) {
  const cmd = `${SPEEDTEST_BIN} --accept-license --accept-gdpr -s ${SERVER_ID} -f json`;
  exec(cmd, { maxBuffer: 1024 * 1024 * 20 }, (err, stdout, stderr) => {
    if (err) return res.status(500).json({ error: err.message, stderr });
    try {
      res.json(JSON.parse(stdout));
    } catch {
      res.status(500).json({ error: 'Parse error', sample: stdout?.slice(0, 2000) || '' });
    }
  });
}

// Keep your JSON endpoints
app.get('/api/speedtest', (req, res) => runSpeedtestJSON(res));
app.get('/speedtest', (req, res) => runSpeedtestJSON(res));

// ---- NEW: Live stream via Server-Sent Events at /live ----
app.get('/live', (req, res) => {
  // SSE headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  function send(obj) {
    res.write(`data: ${JSON.stringify(obj)}\n\n`);
  }

  // Start the process with progress enabled (Ookla writes progress to stderr)
  const args = ['--accept-license', '--accept-gdpr', '-s', String(SERVER_ID)];
  const child = spawn(isWin ? path.join(__dirname, 'speedtest.exe') : 'speedtest', args);

  let lastPhase = 'init';
  let lastMbps = 0;

  // Try to capture live Mbps from human-readable progress lines.
  // Different versions print different formats; handle a few common cases:
  const mbpsRegexes = [
    /Download[^0-9]*([0-9.]+)\s*(?:Mbit|Mbps)/i,
    /Upload[^0-9]*([0-9.]+)\s*(?:Mbit|Mbps)/i,
    /\b([0-9.]+)\s*(?:Mbit|Mbps)\b/ // fallback: any Mbps on a line
  ];

  const phaseRegexes = [
    { phase: 'download', re: /download/i },
    { phase: 'upload',   re: /upload/i },
    { phase: 'ping',     re: /ping/i   },
  ];

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    // Heuristic: try to detect phase and Mbps from stderr lines
    const lines = chunk.split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;

      for (const { phase, re } of phaseRegexes) {
        if (re.test(line)) {
          lastPhase = phase;
          break;
        }
      }

      let mbpsMatch = null;
      for (const re of mbpsRegexes) {
        const m = line.match(re);
        if (m) { mbpsMatch = parseFloat(m[1]); break; }
      }

      if (mbpsMatch && isFinite(mbpsMatch)) {
        lastMbps = mbpsMatch;
        send({ type: 'progress', phase: lastPhase, mbps: lastMbps });
      }
    }
  });

  // Ookla prints final JSON to stdout at the end — stream that as 'final'
  let stdoutBuf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdoutBuf += chunk; });

  child.on('close', () => {
    let finalJson = null;
    try { finalJson = JSON.parse(stdoutBuf); } catch {}
    if (finalJson && finalJson.download && typeof finalJson.download.bandwidth === 'number') {
      const downMbps = (finalJson.download.bandwidth * 8) / 1e6;
      const upMbps   = finalJson.upload?.bandwidth ? (finalJson.upload.bandwidth * 8) / 1e6 : null;
      send({ type: 'final', downMbps, upMbps, json: finalJson });
    } else {
      // fallback: we at least send last seen mbps if any
      send({ type: 'final', downMbps: lastMbps || null, upMbps: null, json: null });
    }
    res.end();
  });

  child.on('error', (e) => {
    send({ type: 'error', message: e.message });
    res.end();
  });

  // Send an initial message so the client knows we started
  send({ type: 'start', serverId: SERVER_ID });
});

// Legacy /speedtest on port 3000 (if your UI still calls it)
const legacy = express();
legacy.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*'); next();
});
legacy.get('/speedtest', (req, res) => runSpeedtestJSON(res));

http.createServer(app).listen(PORT, () => {
  console.log(`Frontend: http://localhost:${PORT}/`);
  console.log(`Live SSE:  http://localhost:${PORT}/live`);
  console.log(`JSON:      http://localhost:${PORT}/api/speedtest  and  /speedtest`);
});
http.createServer(legacy).listen(3000, () => {
  console.log(`Legacy endpoint: http://localhost:3000/speedtest`);
});
