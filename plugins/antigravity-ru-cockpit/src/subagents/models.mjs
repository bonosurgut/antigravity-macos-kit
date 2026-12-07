export const JUNIOR_MODEL_RE = /(^flash$|^flash_lite$|hydrogen|flash|haiku)/i;
export const ALLOWED_HIGH_HYDROGEN_RE = /^gemini[-_\s]*4[-_\s]*hydrogen(?:[-_\s]*tiered)?[-_\s]*(high|xhigh)$/i;

export const EFFORT_LABELS = {
  xhigh: 'XHigh',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  standard: 'Standard',
  starting: 'Starting...',
};

export function isJuniorModel(modelName) {
  const s = String(modelName || '').trim();
  if (ALLOWED_HIGH_HYDROGEN_RE.test(s)) return false;
  return JUNIOR_MODEL_RE.test(s);
}

export function formatUnknownModelName(baseName) {
  const cleaned = String(baseName || '').trim();
  if (!cleaned) return 'Unknown Model';
  return cleaned
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => {
      if (/^\d+(?:\.\d+)*$/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
    })
    .join(' ');
}

function extractEffortSuffix(rawLower) {
  const patterns = [
    { re: /(?:[-_\s]+|\()xhigh\)?$/i, key: 'xhigh', label: EFFORT_LABELS.xhigh },
    { re: /(?:[-_\s]+|\()high\)?$/i, key: 'high', label: EFFORT_LABELS.high },
    { re: /(?:[-_\s]+|\()medium\)?$/i, key: 'medium', label: EFFORT_LABELS.medium },
    { re: /(?:[-_\s]+|\()low\)?$/i, key: 'low', label: EFFORT_LABELS.low },
  ];
  for (const { re, key, label } of patterns) {
    if (re.test(rawLower)) {
      const base = rawLower.replace(re, '').replace(/[-_\s]+$/, '');
      return { base, effortKey: key, effortLabel: label, hasExplicitEffort: true };
    }
  }
  return { base: rawLower, effortKey: '', effortLabel: '', hasExplicitEffort: false };
}

function classifyModelBase(baseLower) {
  if (JUNIOR_MODEL_RE.test(baseLower)) {
    if (/^gemini[-_\s]*4[-_\s]*hydrogen/i.test(baseLower)) {
      return { modelLabel: 'Gemini 4 Hydrogen', tier: 'junior', isJunior: true };
    }
    if (/^gemini[-_\s]*3[-._\s]*8[-_\s]*flash/i.test(baseLower)) {
      return { modelLabel: 'Gemini 3.8 Flash', tier: 'junior', isJunior: true };
    }
    if (/^claude[-_\s]*haiku[-_\s]*5[-._\s]*5/i.test(baseLower)) {
      return { modelLabel: 'Claude Haiku 5.5', tier: 'junior', isJunior: true };
    }
    if (/^flash_lite$/i.test(baseLower)) {
      return { modelLabel: 'Flash Lite', tier: 'junior', isJunior: true };
    }
    if (/^flash$/i.test(baseLower)) {
      return { modelLabel: 'Flash', tier: 'junior', isJunior: true };
    }
    return { modelLabel: formatUnknownModelName(baseLower), tier: 'junior', isJunior: true };
  }

  if (/^gemini[-_\s]*4[-_\s]*carbon/i.test(baseLower)) {
    return { modelLabel: 'Gemini 4 Carbon', tier: 'flagship', isJunior: false };
  }
  if (/^claude[-_\s]*fable[-_\s]*5[-._\s]*2/i.test(baseLower)) {
    return { modelLabel: 'Claude Fable 5.2', tier: 'flagship', isJunior: false };
  }
  if (/^claude[-_\s]*opus[-_\s]*5[-._\s]*5/i.test(baseLower)) {
    return { modelLabel: 'Claude Opus 5.5', tier: 'flagship', isJunior: false };
  }
  if (/^claude[-_\s]*(fable|opus)\b/i.test(baseLower)) {
    return { modelLabel: formatUnknownModelName(baseLower), tier: 'flagship', isJunior: false };
  }

  if (/^gemini[-_\s]*4[-_\s]*neon/i.test(baseLower)) {
    return { modelLabel: 'Gemini 4 Neon', tier: 'coder', isJunior: false };
  }
  if (/^gemini[-_\s]*4[-_\s]*argon/i.test(baseLower)) {
    return { modelLabel: 'Gemini 4 Argon', tier: 'coder', isJunior: false };
  }
  if (/^claude[-_\s]*sonnet[-_\s]*5[-._\s]*5/i.test(baseLower)) {
    return { modelLabel: 'Claude Sonnet 5.5', tier: 'coder', isJunior: false };
  }
  if (/^claude[-_\s]*sonnet\b/i.test(baseLower)) {
    return { modelLabel: formatUnknownModelName(baseLower), tier: 'coder', isJunior: false };
  }

  return {
    modelLabel: formatUnknownModelName(baseLower),
    tier: 'unknown',
    isJunior: false,
  };
}

function buildDisplayModel(modelLabel, effortLabel, effortKey) {
  if (!effortLabel || effortKey === 'starting' || effortKey === 'standard') {
    return modelLabel;
  }
  return `${modelLabel} (${effortLabel})`;
}

export function parseModelAndEffort(rawModelString, fallbackRequestedModel = '', agentTypeName = '') {
  const raw = String(rawModelString || '').trim();
  const isBrowser = String(agentTypeName || '').trim().toLowerCase() === 'browser';

  if (!raw) {
    const fb = String(fallbackRequestedModel || '').trim();
    const isInherit = !fb || fb.toLowerCase() === 'inherit';
    if (isInherit) {
      return {
        modelLabel: 'Inherits parent',
        effortLabel: EFFORT_LABELS.starting,
        effortKey: 'starting',
        displayModel: 'Inherits parent',
        tier: 'flagship',
        isJunior: false,
        isBrowser,
        rawModel: '',
      };
    }

    const fbClassified = classifyModelBase(extractEffortSuffix(fb.toLowerCase()).base);
    return {
      modelLabel: fbClassified.modelLabel,
      effortLabel: EFFORT_LABELS.starting,
      effortKey: 'starting',
      displayModel: fbClassified.modelLabel,
      tier: fbClassified.tier,
      isJunior: fbClassified.isJunior,
      isBrowser,
      rawModel: '',
    };
  }

  const lower = raw.toLowerCase();
  const { base, effortKey, effortLabel, hasExplicitEffort } = extractEffortSuffix(lower);

  if (ALLOWED_HIGH_HYDROGEN_RE.test(lower)) {
    const eff = effortLabel || EFFORT_LABELS.high;
    const effKey = effortKey || 'high';
    return {
      modelLabel: 'Gemini 4 Hydrogen',
      effortLabel: eff,
      effortKey: effKey,
      displayModel: buildDisplayModel('Gemini 4 Hydrogen', eff, effKey),
      tier: 'coder',
      isJunior: false,
      isBrowser,
      rawModel: raw,
    };
  }

  const classified = classifyModelBase(base || lower);
  const finalEffortLabel = hasExplicitEffort
    ? effortLabel
    : classified.isJunior
      ? EFFORT_LABELS.standard
      : EFFORT_LABELS.medium;
  const finalEffortKey = hasExplicitEffort
    ? effortKey
    : classified.isJunior
      ? 'standard'
      : 'medium';

  return {
    modelLabel: classified.modelLabel,
    effortLabel: finalEffortLabel,
    effortKey: finalEffortKey,
    displayModel: buildDisplayModel(classified.modelLabel, finalEffortLabel, finalEffortKey),
    tier: classified.tier,
    isJunior: classified.isJunior,
    isBrowser,
    rawModel: raw,
  };
}
