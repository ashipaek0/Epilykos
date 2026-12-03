/**
 * Draws each story of the annual recap (stories.js) in the dashboard's own look: the same tiles, line icons and role
 * colours as the cards (solar amber, use grey, battery olive, grid red), in the light or dark theme. Numbers to count up
 * carry data-count; the player runs them. Text from the server is escaped; everything else is numbers.
 */
import { icon } from '../editor-catalog.js';
import {
  MONTH_LETTERS, energy, energyText, num, co2, dayText, monthText,
  overviewTiles, histogram, linePoints, monthBars,
} from './stories.js';

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** A tile like the dashboard's: label with its icon in the role colour, then the body, and a line in that colour. */
const tile = (color, iconName, label, body, extra = '') =>
  `<section class="rc-tile${extra}" style="--c: var(${color})"><p class="rc-label"><span class="rc-ic">${icon(iconName, 16)}</span>${esc(label)}</p>${body}</section>`;
/** A value: the number (counted up) and its unit. */
const value = (v, unit, size = '') => `<p class="rc-value${size}"><span class="rc-num" data-count="${esc(v)}">${esc(v)}</span>${unit ? `<span class="rc-unit"> ${esc(unit)}</span>` : ''}</p>`;
const valueKwh = (kwh, size = '', sign = false) => { const e = energy(kwh); return value((sign && kwh > 0 ? '+' : '') + e.value, e.unit, size); };
const note = t => `<p class="rc-note">${t}</p>`;
const rows = list => `<dl class="rc-rows">${list.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>`;
const track = (pct, color = '') => `<div class="rc-track"${color ? ` style="--c: var(${color})"` : ''}><i style="--w:${Math.max(0, Math.min(100, pct))}%"></i></div>`;
const axis = () => `<div class="rc-axis">${MONTH_LETTERS.map(l => `<span>${l}</span>`).join('')}</div>`;
const grid = (...tiles) => `<div class="rc-grid">${tiles.join('')}</div>`;

function monthChart(monthly, best, color) {
  const bars = monthBars(monthly, best, { h: 140 });
  return `<svg class="rc-bars" viewBox="0 0 300 140" preserveAspectRatio="none" role="img" aria-label="By month" style="--c: var(${color})">
    ${bars.map((b, i) => `<rect class="${b.best ? 'is-best' : ''}" style="--i:${i}" x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="3"/>`).join('')}
  </svg>${axis()}`;
}

const RENDER = {
  intro: (r, site) => `
    <div class="rc-cover">
      <p class="rc-cover-kicker">${site ? esc(site) : 'Your system'}</p>
      <p class="rc-cover-year" data-count="${r.year}">${r.year}</p>
      <p class="rc-cover-line">Your year in energy, from the readings Epilykos kept${r.period && !r.period.complete ? ' so far' : ''}.</p>
      <p class="rc-hint">Tap to start</p>
    </div>`,

  flow: r => {
    const e = r.energy, max = Math.max(e.producedKwh, e.consumedKwh, 1);
    const balance = e.netKwh >= 0 ? 'More made than used' : 'More used than made';
    const extra = [];
    if (e.gridImportKwh !== null) extra.push(tile('--color-grid', 'plug', 'From the grid', valueKwh(e.gridImportKwh, ' is-small')));
    if (e.gridExportKwh !== null) extra.push(tile('--color-export', 'plug', 'To the grid', valueKwh(e.gridExportKwh, ' is-small')));
    if (e.selfSufficiencyPct !== null) extra.push(tile('--color-home', 'flow', 'Self-sufficiency', value(String(e.selfSufficiencyPct), '%', ' is-small')));
    return tile('--color-solar', 'sun', 'Solar produced', valueKwh(e.producedKwh) + track(e.producedKwh / max * 100))
      + tile('--color-home', 'flow', 'Used', valueKwh(e.consumedKwh) + track(e.consumedKwh / max * 100))
      + tile('--accent', 'chartLine', balance, valueKwh(e.netKwh, ' is-small', true))
      + (extra.length ? grid(...extra) : '');
  },

  use: r => {
    const c = r.consumption;
    return tile('--color-home', 'barV', `Used in ${r.year}`, valueKwh(c.totalKwh) + monthChart(c.monthly, c.busiestMonth ? c.busiestMonth.month - 1 : -1, '--color-home')
      + (c.busiestMonth ? rows([['Busiest month', esc(c.busiestMonth.name)], ['Quietest month', esc(c.quietestMonth ? c.quietestMonth.name : '—')]]) : ''));
  },

  highs: r => {
    const h = r.highs;
    return tile('--color-home', 'calendar', 'Busiest day', valueKwh(h.maxDay.kwh) + note(dayText(h.maxDay.day, true)) + track(100))
      + tile('--color-home', 'calendar', 'Quietest day', valueKwh(h.minDay.kwh) + note(dayText(h.minDay.day, true)) + track(h.minDay.kwh / h.maxDay.kwh * 100))
      + note('Whole days only: a day Epilykos was off for part of is left out.');
  },

  solar: r => {
    const s = r.solar;
    const list = [];
    if (s.bestMonth) list.push(['Best month', `${esc(s.bestMonth.name)}, ${energyText(s.bestMonth.kwh)}`]);
    if (s.lowestMonth) list.push(['Lowest month', `${esc(s.lowestMonth.name)}, ${energyText(s.lowestMonth.kwh)}`]);
    if (s.top3) list.push([`${s.top3.names.map(n => n.slice(0, 3)).join(', ')}`, `${s.top3.sharePct}% of the year`]);
    return tile('--color-solar', 'sun', `Solar in ${r.year}`, valueKwh(s.totalKwh) + monthChart(s.monthly, s.bestMonth ? s.bestMonth.month - 1 : -1, '--color-solar') + rows(list));
  },

  best: r => {
    const p = r.peakSolarDay, c = r.comparison;
    const top = tile('--color-solar', 'sun', dayText(p.day, true), valueKwh(p.kwh) + rows([['Average day', energyText(p.avgDayKwh)], ['Times the average', `${(p.kwh / Math.max(p.avgDayKwh, 0.1)).toFixed(1)}×`]]));
    if (c && c.available && c.kind === 'pvgis') {
      const actual = r.solar && r.solar.monthly ? r.solar.monthly : [];
      const max = Math.max(1, ...actual.filter(v => v !== null), ...c.monthlyExpected.filter(v => v !== null));
      const bw = 300 / 12;
      const bars = c.monthlyExpected.map((e, m) => {
        const a = actual[m], he = e ? Math.round(100 * e / max) : 0, ha = a ? Math.round(100 * a / max) : 0;
        return `<rect class="is-expected" x="${(m * bw + 3).toFixed(1)}" y="${110 - he}" width="${(bw / 2 - 3).toFixed(1)}" height="${he}" rx="2"/>`
          + `<rect style="--i:${m}" x="${(m * bw + bw / 2).toFixed(1)}" y="${110 - ha}" width="${(bw / 2 - 3).toFixed(1)}" height="${ha}" rx="2"/>`;
      }).join('');
      return top + tile('--accent', 'chartLine', 'Against what PVGIS expects',
        value(String(c.pctOfExpected), '%') + note(`${num(c.specificYield)} kWh per kWp · PVGIS expected ${energyText(c.expectedKwh)} from ${esc(c.kwp)} kWp${c.wholeYear ? '' : ' over the days recorded'}`)
        + `<svg class="rc-bars rc-vs" viewBox="0 0 300 110" preserveAspectRatio="none" role="img" aria-label="Your solar and the expected solar by month" style="--c: var(--color-solar)">${bars}</svg>${axis()}`
        + '<div class="rc-legend"><span class="is-expected">Expected</span><span>Yours</span></div>');
    }
    if (c && c.available && c.kind === 'lastYear') {
      const d = c.pctOfLastYear - 100;
      return top + tile('--accent', 'chartLine', `Against ${r.year - 1}`, value(`${d >= 0 ? '+' : ''}${d}`, '%') + note(`${energyText(r.solar.totalKwh)} this year, ${energyText(c.lastYearKwh)} the year before`));
    }
    const h = histogram(p.dailyKwh, p.kwh);
    const max = Math.max(1, ...h.counts), bw = 300 / Math.max(1, h.counts.length);
    return top + tile('--accent', 'chartLine', 'Against your other days', value(`Top ${Math.max(1, 100 - h.belowPct)}`, '%')
      + `<svg class="rc-bars rc-hist" viewBox="0 0 300 90" preserveAspectRatio="none" role="img" aria-label="Your days by yield" style="--c: var(--color-solar)">
          ${h.counts.map((n, i) => `<rect class="${i === h.markBin ? 'is-best' : ''}" style="--i:${i}" x="${(i * bw + 1).toFixed(1)}" y="${90 - Math.round(84 * n / max)}" width="${(bw - 2).toFixed(1)}" height="${Math.round(84 * n / max)}" rx="1.5"/>`).join('')}
        </svg><div class="rc-axis rc-axis-ends"><span>Fewer kWh</span><span>More kWh</span></div>` + note(`Out of ${num(p.dailyKwh.length)} days of ${r.year}.`));
  },

  perspective: r => {
    const p = r.peakSolarDay, x = p.perspective;
    return note(`On ${dayText(p.day)} your panels made ${energyText(p.kwh)}. That is enough for:`)
      + tile('--sky-500', 'plug', 'An electric car', value(num(x.evKm), 'km'))
      + tile('--color-home', 'flow', 'A typical home', value(num(x.homeDays), x.homeDays === 1 ? 'day' : 'days'))
      + tile('--color-solar', 'gauge', 'Phone charges', value(num(x.phoneCharges), ''))
      + note('Change these figures in Settings → Annual recap.');
  },

  impact: r => {
    const i = r.impact, c = co2(i.co2AvoidedKg), f = i.footprintKg !== null ? co2(i.footprintKg) : null;
    return tile('--success', 'cloud', 'CO₂ your solar avoided', value(c.value, c.unit) + note(`About what ${num(i.trees)} trees take up in a year.`))
      + (f ? tile('--color-home', 'flow', 'CO₂ of the energy you used, from the grid', value(f.value, f.unit, ' is-small')
        + (i.coveredPct !== null ? `<p class="rc-label is-plain">Covered by solar: <b>${i.coveredPct}%</b></p>${track(i.coveredPct, '--success')}` : '')) : '')
      + note(`At ${num(i.co2GPerKwh)} g of CO₂ per kWh from your grid.`);
  },

  battery: r => {
    const b = r.battery;
    let out = b.cycles
      ? tile('--color-battery', 'chartArea', 'Full cycles', value(num(b.cycles), '') + note(`About ${Math.round(b.cyclesPerWeek)} a week: ${energyText(b.dischargedKwh)} out of a ${energyText(b.capacityKwh)} battery.`)
        + (b.mostCyclesMonth ? rows([['Most cycles', `${b.mostCyclesMonth.cycles} in ${esc(b.mostCyclesMonth.name)}`]]) : ''))
      : tile('--color-battery', 'chartArea', 'Out of the battery', valueKwh(b.dischargedKwh || 0) + note('Set the usable capacity in Settings → Annual recap to count cycles.'));
    if (b.monthlySocAvg) {
      const l = linePoints(b.monthlySocAvg);
      const peak = b.fullestMonth ? l.pts.find(p => p.m === b.fullestMonth.month - 1) : null;
      out += tile('--color-battery', 'chartLine', 'Average charge by month',
        `<svg class="rc-line" viewBox="0 0 300 120" preserveAspectRatio="none" role="img" aria-label="Average charge level by month">
          <line x1="6" x2="294" y1="60" y2="60" class="rc-gridline"/><path d="${l.area}" class="rc-area"/><path d="${l.d}" class="rc-stroke"/>
          ${peak ? `<circle cx="${peak.x}" cy="${peak.y}" r="4" class="rc-dot"/>` : ''}</svg>${axis()}`
        + (b.fullestMonth ? rows([['Fullest month', `${esc(b.fullestMonth.name)}, ${b.fullestMonth.socPct}%`]]) : ''));
    }
    return out;
  },

  ev: r => {
    const e = r.ev;
    return grid(
      e.sessions ? tile('--sky-500', 'plug', 'Charging sessions', value(num(e.sessions), '')) : '',
      tile('--sky-500', 'gauge', 'Energy to the car', valueKwh(e.kwh)),
      tile('--sky-500', 'chartLine', 'Driving', value(num(e.km), 'km')),
      tile('--sky-500', 'flow', 'Around the world', value(String(e.worldPct), '%')),
    );
  },

  lifetime: r => {
    const l = r.lifetime;
    const shown = (l.milestones || []).slice(-4);
    const items = shown.map(m => `<li class="is-done"><b>${energyText(m.kwh)}</b><span>${monthText(m.date)}${m.estimated ? ' (estimated)' : ''}</span>${m.thisYear ? `<em>${r.year}</em>` : ''}</li>`).join('')
      + (l.next ? `<li class="is-next"><b>${energyText(l.next.kwh)}</b><span>${l.next.expected ? `Expected around ${monthText(l.next.expected)}` : 'Next'}</span></li>` : '');
    return tile('--accent', 'calendar', `Solar since ${monthText(l.since)}`, valueKwh(l.totalKwh)
      + `<ol class="rc-timeline"><li class="is-done"><b>Installed</b><span>${monthText(l.since)}</span></li>${items}</ol>`);
  },

  thanks: r => `
    <div class="rc-cover">
      <p class="rc-cover-year">${r.year}</p>
      <p class="rc-cover-line">${r.period && !r.period.complete ? 'Your year so far, in one place.' : 'That was your year. Epilykos keeps counting.'}</p>
      <p class="rc-hint">Tap for the summary</p>
    </div>`,

  overview: (r, site) => {
    const tiles = overviewTiles(r);
    return `<p class="rc-site">${site ? esc(site) : ''}</p>
      <div class="rc-grid">${tiles.map(t => tile(t.color, t.icon, t.label, value(t.value, t.unit, ' is-small') + note(esc(t.sub)))).join('')}</div>
      <div class="rc-actions"><button type="button" class="rc-btn" data-recap="share">Share</button><button type="button" class="rc-btn is-quiet" data-recap="again">Watch again</button></div>`;
  },
};

/** The HTML of one story. */
export function renderStory(story, recap, site) {
  const draw = RENDER[story.id];
  return draw ? draw(recap, site) : '';
}
