function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeText(text) {
  return (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(text) {
  const tokens = normalizeText(text).split(' ').filter(Boolean);
  return new Set(tokens);
}

function tokenList(text) {
  return normalizeText(text).split(' ').filter(Boolean);
}

function getMaxTokenFrequency(tokens) {
  const counts = new Map();
  let max = 0;

  for (const token of tokens) {
    const next = (counts.get(token) || 0) + 1;
    counts.set(token, next);
    if (next > max) max = next;
  }

  return max;
}

function jaccardSimilarity(aText, bText) {
  const a = tokenize(aText);
  const b = tokenize(bText);

  if (a.size === 0 || b.size === 0) return 0;

  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection += 1;
  }

  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

async function detectComplaintFraud({ Complaint, userId, text, location, sourceIp }) {
  const reasons = [];
  let score = 0;

  const rawText = (text || '').trim();
  const cleanedText = normalizeText(rawText);

  if (cleanedText.length < 20) {
    score += 25;
    reasons.push('Complaint text is very short');
  }

  if (/(.)\1{5,}/.test(rawText)) {
    score += 20;
    reasons.push('Contains repeated characters pattern');
  }

  const spamKeywordMatches = rawText.match(/\b(test|testing|fake|dummy|spam|asdf|qwerty|lorem|ipsum|sample)\b/gi) || [];
  if (spamKeywordMatches.length > 0) {
    score += Math.min(15 + spamKeywordMatches.length * 5, 30);
    reasons.push('Contains spam-like keywords');
  }

  const tokens = tokenList(rawText);
  if (tokens.length >= 6) {
    const uniqueTokenCount = new Set(tokens).size;
    const uniqueRatio = uniqueTokenCount / tokens.length;
    if (uniqueRatio < 0.45) {
      score += 20;
      reasons.push('Highly repetitive wording pattern');
    }

    const maxFrequency = getMaxTokenFrequency(tokens);
    if (maxFrequency / tokens.length > 0.3) {
      score += 15;
      reasons.push('Single term repeated unusually often');
    }
  }

  const gibberishCount = tokens.filter((token) => {
    if (token.length < 4) return false;
    if (/(asdf|qwer|zxcv)/i.test(token)) return true;
    return !/[aeiou]/i.test(token);
  }).length;

  if (gibberishCount >= 2) {
    score += 20;
    reasons.push('Contains gibberish-like word patterns');
  }

  const lettersOnly = rawText.replace(/[^a-z]/gi, '');
  if (lettersOnly.length >= 15) {
    const upperCount = (lettersOnly.match(/[A-Z]/g) || []).length;
    const upperRatio = upperCount / lettersOnly.length;
    if (upperRatio > 0.8) {
      score += 10;
      reasons.push('Mostly uppercase text');
    }
  }

  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const userRecentCount = await Complaint.countDocuments({
    user: userId,
    createdAt: { $gte: oneDayAgo }
  });

  if (userRecentCount >= 5) {
    score += 30;
    reasons.push('High submission frequency from same user in 24 hours');
  }

  if (sourceIp) {
    const ipRecentCount = await Complaint.countDocuments({
      sourceIp,
      createdAt: { $gte: oneDayAgo }
    });

    if (ipRecentCount >= 8) {
      score += 20;
      reasons.push('High submission frequency from same IP in 24 hours');
    }
  }

  if (cleanedText) {
    const escaped = escapeRegex(rawText.trim());
    const exactDuplicate = await Complaint.findOne({
      user: userId,
      complaintText: { $regex: `^${escaped}$`, $options: 'i' },
      createdAt: { $gte: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000) }
    }).select('_id trackingId createdAt');

    if (exactDuplicate) {
      score += 45;
      reasons.push('Exact duplicate complaint from same user in last 14 days');
    } else {
      const recentComplaints = await Complaint.find({
        user: userId,
        createdAt: { $gte: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000) }
      })
        .sort({ createdAt: -1 })
        .limit(20)
        .select('complaintText');

      const similar = recentComplaints.some((c) => jaccardSimilarity(c.complaintText || '', rawText) > 0.85);
      if (similar) {
        score += 25;
        reasons.push('Highly similar to recent complaints from same user');
      }
    }
  }

  if (!location || String(location).trim().length < 3) {
    score += 10;
    reasons.push('Location appears incomplete');
  }

  let fraudStatus = 'Clean';
  if (score >= 65) fraudStatus = 'Suspicious';
  else if (score >= 20) fraudStatus = 'Review';

  return {
    fraudScore: Math.min(score, 100),
    fraudStatus,
    fraudReasons: reasons
  };
}

module.exports = { detectComplaintFraud };
