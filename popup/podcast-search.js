import { esc } from '../utils/dom.js';

const MAX_PODCAST_RESULTS = 20;

function podcastRow(item, expectedType) {
  if (!item || typeof item.name !== 'string' || !item.name.trim()) return null;
  const uri = typeof item.uri === 'string' ? /^spotify:(show|episode):([A-Za-z0-9]+)$/.exec(item.uri) : null;
  // A typed search group can still identify a partial record without its URI.
  const kind = item.type ?? uri?.[1] ?? expectedType;
  if (!['show', 'episode'].includes(kind) || (expectedType && kind !== expectedType)) return null;
  if (item.uri != null && (!uri || uri[1] !== kind)) return null;
  const id = item.id ?? uri?.[2];
  if (typeof id !== 'string' || !/^[A-Za-z0-9]+$/.test(id)) return null;

  const details = [];
  let showName = '';
  let explicit = false;
  if (kind === 'show') {
    if (typeof item.publisher === 'string' && item.publisher.trim()) details.push(item.publisher.trim());
    if (Number.isSafeInteger(item.total_episodes) && item.total_episodes >= 0) {
      details.push(`${item.total_episodes} episode${item.total_episodes === 1 ? '' : 's'}`);
    }
  } else {
    // Personal Search can return a simplified episode without its show.
    if (typeof item.show?.name === 'string') showName = item.show.name.trim();
    explicit = item.explicit === true;
    if (typeof item.release_date === 'string' && item.release_date) details.push(item.release_date);
    if (Number.isFinite(item.duration_ms) && item.duration_ms > 0) {
      details.push(`${Math.max(1, Math.round(item.duration_ms / 60000))} min`);
    }
  }
  return { url: `https://open.spotify.com/${kind}/${id}`, name: item.name.trim(), kind, showName, explicit, details };
}

function renderPodcastRow({ url, name, kind, showName, explicit, details }) {
  const title = esc(name);
  const subtitle = esc([kind === 'show' ? 'Show' : 'Episode', showName, ...details].filter(Boolean).join(' · '));
  const accessibleContext = esc([kind, showName, explicit ? 'explicit' : ''].filter(Boolean).join(', '));
  const badge = explicit ? '<span class="podcast-explicit" title="Explicit content" aria-hidden="true">E</span>' : '';
  return `<a class="row podcast-open" href="${url}" target="_blank" rel="noopener noreferrer" aria-label="Open in Spotify: ${title} (${accessibleContext})">
    <span class="row-main">
      <span class="podcast-title"><span class="row-name" title="${title}">${title}</span>${badge}</span>
      <span class="row-sub" title="${subtitle}">${subtitle}</span>
    </span>
    <span class="podcast-link-label">Open in Spotify <span aria-hidden="true">↗</span></span></a>`;
}

// All card fields come from the single search response. No per-result lookup or playback request.
export function podcastResultsHTML(data) {
  const seen = new Map();
  const groups = [];
  for (const [label, kind, items] of [
    ['Best match', null, [data?.best_match?.items?.[0]]],
    ['Shows', 'show', data?.shows?.items],
    ['Episodes', 'episode', data?.episodes?.items],
  ]) {
    if (!Array.isArray(items)) continue;
    const rows = [];
    for (const item of items) {
      const row = podcastRow(item, kind);
      if (!row) continue;
      const previous = seen.get(row.url);
      if (previous) {
        // A ranked duplicate can carry fields missing from a simplified Best Match.
        previous.showName ||= row.showName;
        previous.explicit ||= row.explicit;
        continue;
      }
      if (seen.size >= MAX_PODCAST_RESULTS) continue;
      seen.set(row.url, row);
      rows.push(row);
    }
    if (rows.length) groups.push({ label, rows });
  }
  return groups.map(({ label, rows }) => `<section aria-label="${label}"><h3 class="eyebrow">${label}</h3>${rows.map(renderPodcastRow).join('')}</section>`).join('')
    || '<p class="empty">No shows or episodes found.</p>';
}
