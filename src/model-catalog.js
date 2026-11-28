import fs from 'node:fs/promises';
import path from 'node:path';

const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const capacityFields = {
  context_window: ['contextWindow', 'context_window'],
  max_context_window: ['maxContextWindow', 'max_context_window'],
  effective_context_window_percent: ['effectiveContextWindowPercent', 'effective_context_window_percent'],
  max_output_tokens: ['maxOutputTokens', 'max_output_tokens'],
};
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

// Read only the model cache for this service's CODEX_HOME. Never expose the raw
// cache: it also contains internal instructions and account-specific metadata.
export async function readModelCache({ codexHome, now = Date.now(), read = fs.readFile } = {}) {
  const empty = (status, fetchedAt = null) => ({ status, fetchedAt, models: [] });
  if (!codexHome) return empty('missing');
  let content;
  try {
    content = await read(path.join(codexHome, 'models_cache.json'), 'utf8');
  } catch (error) {
    return empty(error.code === 'ENOENT' ? 'missing' : 'unavailable');
  }
  let data;
  try { data = JSON.parse(content); } catch { return empty('invalid'); }
  if (!data || !Array.isArray(data.models)) return empty('invalid');
  const fetched = typeof data.fetched_at === 'string' ? Date.parse(data.fetched_at) : NaN;
  if (!Number.isFinite(fetched) || fetched > now + 5 * 60 * 1000) return empty('invalid');
  const fetchedAt = new Date(fetched).toISOString();
  if (now - fetched > CACHE_MAX_AGE_MS) return empty('stale', fetchedAt);
  return { status: 'fresh', fetchedAt, models: data.models };
}

export const contextManagement = {
  strategy: 'client_managed',
  compact_endpoint: null,
  summary_endpoint: '/v1/chat/completions',
  policy_url: '/context-management.txt',
  automatic_history_truncation: false,
  output_token_limit_supported: false,
  context_window_selection_supported: false,
  suggested_compaction_trigger_ratio: 0.8,
};

export function modelCatalog(models, cache) {
  return {
    object: 'list',
    data: models.map(item => describeModel(item, cache)),
    context_management: { ...contextManagement },
  };
}

function describeModel(item, cache) {
  const id = item.model || item.id;
  // Duplicate cache entries cannot be unambiguously matched; do not guess.
  const matches = cache.status === 'fresh' ? cache.models.filter(model => model?.slug === id) : [];
  const cached = matches.length === 1 ? matches[0] : null;
  const sources = {};
  const values = {};
  for (const [field, aliases] of Object.entries(capacityFields)) {
    const valid = value => positiveInteger(value) && (field !== 'effective_context_window_percent' || value <= 100);
    const live = aliases.map(key => item[key]).find(valid);
    if (live !== undefined) {
      values[field] = live;
      sources[field] = 'app_server';
    } else if (cached && valid(cached[field])) {
      values[field] = cached[field];
      sources[field] = 'codex_model_cache';
    } else {
      values[field] = null;
      sources[field] = null;
    }
  }
  const effective = values.context_window !== null && values.effective_context_window_percent !== null
    ? Math.floor(values.context_window * values.effective_context_window_percent / 100) : null;
  const efforts = item.supportedReasoningEfforts || [];
  const defaultEffort = [item.defaultReasoningEffort, cached?.default_reasoning_level]
    .find(value => typeof value === 'string' && efforts.some(effort => effort.reasoningEffort === value)) || null;
  return {
    id, object: 'model', created: 0, owned_by: 'codex',
    name: item.displayName,
    description: item.description,
    reasoning_efforts: efforts,
    default_reasoning_effort: defaultEffort,
    input_modalities: item.inputModalities || [],
    ...values,
    effective_context_window: effective,
    capacity_metadata: {
      scope: 'model_catalog_reference',
      sources,
      cache_status: cache.status,
      cache_fetched_at: cache.fetchedAt,
      cache_max_age_seconds: CACHE_MAX_AGE_MS / 1000,
    },
  };
}
