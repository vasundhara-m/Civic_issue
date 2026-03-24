const express = require('express');
const multer = require('multer');
const mongoose = require('mongoose');
const authMiddleware = require('../middleware/authMiddleware');
const Complaint = require('../models/Complaint');
const { analyzeComplaint } = require('../../ai-services/aiService');
const { transcribeAudio } = require('../../ai-services/speechService');
const { sendEmailNotification } = require('../../ai-services/emailService');
const { detectComplaintFraud } = require('../utils/fraudDetection');
const { inspectComplaintPhoto } = require('../utils/imageForensics');
const { getHfFraudScore } = require('../utils/huggingFraudService');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 }
});

router.post('/', authMiddleware, upload.fields([{ name: 'audio', maxCount: 1 }, { name: 'photo', maxCount: 1 }]), async (req, res) => {
  const audioFile = req.files?.audio?.[0] || null;
  const photoFile = req.files?.photo?.[0] || null;
  console.log('Incoming Complaint Submission:', { body: req.body, audio: !!audioFile, photo: !!photoFile, user: req.user.id });
  try {
    const normalizedUserId = mongoose.Types.ObjectId.isValid(req.user.id) ? req.user.id : null;

    // Hard burst limiting for abuse prevention.
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
    const rateLimitFilter = normalizedUserId
      ? { user: normalizedUserId, createdAt: { $gte: tenMinutesAgo } }
      : { sourceIp: req.ip, createdAt: { $gte: tenMinutesAgo } };
    const recentCount = await Complaint.countDocuments(rateLimitFilter);

    if (recentCount >= 5) {
      return res.status(429).json({
        error: 'Too many complaints submitted in a short time. Please try again later.'
      });
    }

    let text = req.body.text;
    
    if (audioFile) {
      // Audio provided
      text = await transcribeAudio(audioFile.buffer);
    }
    
    if (!text) {
      return res.status(400).json({ error: 'Either text or audio is required' });
    }

    // Agentic AI Phase: Analyze text
    const name = req.body.name || req.user.name;
    const location = req.body.location || 'Unknown';
    const aiResult = await analyzeComplaint(text, name, location);

    // Fetch recent complaints for HF semantic similarity check
    const recentComplaints = await Complaint.find({
      createdAt: { $gte: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000) }
    })
      .sort({ createdAt: -1 })
      .limit(50)
      .select('complaintText textEmbedding trackingId');

    // Run rule-based AND HF fraud detection in parallel
    const [ruleResult, hfResult] = await Promise.all([
      detectComplaintFraud({
        Complaint,
        userId: normalizedUserId,
        text,
        location,
        sourceIp: req.ip
      }),
      getHfFraudScore(text, recentComplaints)
    ]);

    // Prefix rule-based reasons with [RULE]
    const ruleReasons = ruleResult.fraudReasons.map(r => r.startsWith('[') ? r : `[RULE] ${r}`);
    // HF reasons already prefixed with [AI] in the service

    // Merge scores (capped at 100)
    let finalScore = Math.min(ruleResult.fraudScore + hfResult.score, 100);
    let mergedReasons = [...ruleReasons, ...hfResult.reasons];

    // Embedding from HF for storage
    let textEmbedding = hfResult.embedding || null;

    let photoHash;
    let photoCapturedAt;
    let photoGeo;

    if (photoFile) {
      const photoResult = await inspectComplaintPhoto(photoFile.buffer);

      if (!photoResult.ok) {
        finalScore = Math.min(finalScore + 15, 100);
        mergedReasons.push('[RULE] Photo forensics unavailable: verify image manually');
      } else {
        photoHash = photoResult.hash;
        photoCapturedAt = photoResult.capturedAt || null;
        photoGeo = photoResult.gps || null;

        if (Array.isArray(photoResult.warnings) && photoResult.warnings.length > 0) {
          finalScore = Math.min(finalScore + 15, 100);
          for (const warning of photoResult.warnings) {
            mergedReasons.push(`[RULE] Photo signal: ${warning}`);
          }
        }

        if (photoHash) {
          const existingWithSameHash = await Complaint.findOne({
            photoHash,
            createdAt: { $gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) }
          }).select('_id trackingId createdAt');

          if (existingWithSameHash) {
            finalScore = Math.min(finalScore + 35, 100);
            mergedReasons.push('[RULE] Duplicate photo detected from previous complaint');
          }
        }
      }
    }

    // Apply fraud status thresholds (0-19 Clean, 20-64 Suspicious, 65-100 Flagged)
    let fraudStatus = 'Clean';
    if (finalScore >= 65) fraudStatus = 'Flagged';
    else if (finalScore >= 20) fraudStatus = 'Suspicious';

    // Save to Database
    const trackingId = `CMP-${Math.floor(100000 + Math.random() * 900000)}`;
    const complaintData = {
      user: normalizedUserId,
      name,
      location,
      complaintText: text,
      category: aiResult.category || 'Other',
      priority: aiResult.priority || 'Medium',
      summary: aiResult.summary || text.substring(0, 100),
      emailDraft: aiResult.emailDraft,
      photoHash,
      photoCapturedAt,
      photoGeo,
      trackingId,
      fraudScore: finalScore,
      fraudStatus,
      fraudReasons: mergedReasons,
      sourceIp: req.ip
    };

    // Store embedding if available (for future similarity checks)
    if (textEmbedding && Array.isArray(textEmbedding) && textEmbedding.length > 0) {
      complaintData.textEmbedding = textEmbedding;
    }

    const complaint = await Complaint.create(complaintData);

    // Automate Email Notification
    await sendEmailNotification(complaint);

    res.status(201).json(complaint);
  } catch (error) {
    console.error('Complaint processing error:', error);
    res.status(500).json({ error: 'Failed to process complaint' });
  }
});

router.get('/', authMiddleware, async (req, res) => {
  try {
    // Optionally filter by user if not admin. For demo, returning all configs if no filters requested.
    const complaints = await Complaint.find().populate('user', 'name email').sort({ createdAt: -1 });
    res.json(complaints);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/:id', authMiddleware, async (req, res) => {
  try {
    const { status } = req.body;
    const complaint = await Complaint.findByIdAndUpdate(req.params.id, { status }, { new: true });
    if (!complaint) return res.status(404).json({ error: 'Not found' });
    res.json(complaint);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
