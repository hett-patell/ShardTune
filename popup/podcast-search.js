import { esc } from '../utils/dom.js';

function podcastRow(item, expectedType) {
  if (!item || typeof item.name !== 'string' || !item.name.trim()) return null;
  const uri = typeof item.uri === 'string' ? /^spotify:(show|episode):([A-Za-z0-9]+)$/.exec(item.uri) : null;
  // A typed search group can still identify a partial record without its URI.
  const kind = item.type ?? uri?.[1] ?? expectedType;
  if (!['show', 'episode'].includes(kind) || (expectedType && kind !== expectedType)) return null;
  if (item.uri != null && (!uri || uri[1] !== kind)) return null;
  const id = item.id ?? uri?.[2];
  if (typeof id !== 'string' || !/^[A-Za-z0-9]+$/.test(id)) return null;

  const details = [kind === 'show' ? 'Show' : 'Episode'];
  if (kind === 'show') {
    if (typeof item.publisher === 'string' && item.publisher.trim()) details.push(item.publisher.trim());
    if (Number.isSafeInteger(item.total_episodes) && item.total_episodes >= 0) {
      details.push(`${item.total_episodes} episode${item.total_episodes === 1 ? '' : 's'}`);
    }
  } else {
    if (typeof item.release_date === 'string' && item.release_date) details.push(item.release_date);
    if (Number.isFinite(item.duration_ms) && item.duration_ms > 0) {
      details.push(`${Math.max(1, Math.round(item.duration_ms / 60000))} min`);
    }
  }
  const name = esc(item.name.trim());
  const url = `https://open.spotify.com/${kind}/${id}`;
  return { url, html: `<a class="row podcast-open" href="${url}" target="_blank" rel="noopener noreferrer" aria-label="Open in Spotify: ${name} (${kind})">
    <span class="row-main"><span class="row-name">${name}</span><span class="row-sub">${esc(details.join(' · '))}</span></span>
    <span class="podcast-link-label">Open in Spotify <span aria-hidden="true">↗</span></span></a>` };
}

// All card fields come from the single search response. No per-result lookup or playback request.
export function podcastResultsHTML(data) {
  const seen = new Set();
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
      if (!row || seen.has(row.url)) continue;
      seen.add(row.url);
      rows.push(row.html);
    }
    if (rows.length) groups.push(`<section aria-label="${label}"><h3 class="eyebrow">${label}</h3>${rows.join('')}</section>`);
  }
  return groups.join('') || '<p class="empty">No shows or episodes found.</p>';
}
