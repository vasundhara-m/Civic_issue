const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

function execFileAsync(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 15000 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(stderr || error.message));
        return;
      }
      resolve(stdout);
    });
  });
}

async function runForensicsScript(imagePath) {
  const scriptPath = path.join(__dirname, 'image_forensics.py');
  const pythonCandidates = [
    [process.env.PYTHON_BIN || 'python', [scriptPath, imagePath]],
    ['py', ['-3', scriptPath, imagePath]]
  ];

  for (const [cmd, args] of pythonCandidates) {
    try {
      const output = await execFileAsync(cmd, args);
      return JSON.parse(output);
    } catch (err) {
      // Try next candidate.
    }
  }

  return {
    ok: false,
    error: 'Python image forensics script could not be executed. Install Python dependencies and ensure python is in PATH.'
  };
}

async function inspectComplaintPhoto(photoBuffer) {
  const tmpPath = path.join(os.tmpdir(), `complaint-${Date.now()}-${Math.random().toString(16).slice(2)}.jpg`);
  try {
    fs.writeFileSync(tmpPath, photoBuffer);
    return await runForensicsScript(tmpPath);
  } finally {
    if (fs.existsSync(tmpPath)) {
      fs.unlinkSync(tmpPath);
    }
  }
}

module.exports = { inspectComplaintPhoto };
