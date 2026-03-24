const express = require('express');
const axios = require('axios');
const Complaint = require('../models/Complaint');
const { analyzeComplaint } = require('../../ai-services/aiService');
const { transcribeAudio } = require('../../ai-services/speechService');
const { sendEmailNotification } = require('../../ai-services/emailService');

const router = express.Router();

// Twilio Webhook when someone calls the Toll-Free number
router.post('/incoming', (req, res) => {
  const twiml = `
    <Response>
      <Say voice="alice">Welcome to the Rural Voice Complaint System. Please state your name, village, and complaint after the beep. Press any key to finish.</Say>
      <Record action="/api/twilio/recording" maxLength="60" />
    </Response>
  `;
  res.type('text/xml');
  res.send(twiml);
});

// Twilio Webhook when recording is ready
router.post('/recording', async (req, res) => {
  try {
    const recordingUrl = req.body.RecordingUrl;
    const phone = req.body.From; // Caller's number

    // 1. Download audio from Twilio
    const audioRes = await axios.get(recordingUrl, { responseType: 'arraybuffer' });
    const audioBuffer = Buffer.from(audioRes.data);

    // 2. Agentic Pipeline: Speech to Text
    const text = await transcribeAudio(audioBuffer);

    // 3. Agentic Pipeline: Llama 3 Analysis
    const aiResult = await analyzeComplaint(text);

    // 4. Save to DB
    const trackingId = `CMP-${Math.floor(100000 + Math.random() * 900000)}`;
    const complaint = await Complaint.create({
      user: null, // Anonymous or lookup by phone
      name: 'Caller',
      village: 'Unknown (via Call)',
      complaintText: text,
      category: aiResult.category || 'Other',
      priority: aiResult.priority || 'Medium',
      summary: aiResult.summary || text.substring(0, 100),
      trackingId,
      status: 'Pending'
    });

    // 5. Automated Notification
    await sendEmailNotification(complaint);

    // 6. Respond to Twilio hanging up
    const twiml = `
      <Response>
        <Say voice="alice">Thank you. Your complaint has been registered with tracking ID ${trackingId}. Authorities have been notified. Goodbye.</Say>
      </Response>
    `;
    res.type('text/xml');
    res.send(twiml);
  } catch (error) {
    console.error('Twilio Recording Processing Error:', error);
    const twiml = `
      <Response>
        <Say voice="alice">Sorry, there was an error processing your complaint. Please try again later.</Say>
      </Response>
    `;
    res.type('text/xml');
    res.send(twiml);
  }
});

module.exports = router;
