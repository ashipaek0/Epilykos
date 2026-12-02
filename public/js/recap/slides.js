/**
 * Draws each story of the annual recap (stories.js) as HTML and SVG. Numbers to count up carry data-count; the player
 * runs them. Text from the server is escaped; everything else is numbers.
 */
import { mdiSvg } from '../components/buttonIcons.js';
import {
  MONTH_LETTERS, energy, energyText, num, co2, dayText, monthText,
  overviewTiles, radialBars, histogram, linePoints, monthBars,
} from './stories.js';

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = name => `<span class="recap-icon">${mdiSvg(name)}</span>`;
const card = (iconName, label, lead, body = '', foot = '') => `
  <section class="recap-card">
    <header class="recap-card-head">${icon(iconName)}<span>${esc(label)}</span></header>
    ${lead ? `<p class="recap-lead">${lead}</p>` : ''}
    <div class="recap-card-body">${body}</div>
    ${foot ? `<footer class="recap-card-foot">${foot}</footer>` : ''}
  </section>`;
/** A headline number that counts up: the value as shown, the unit, and a line under it. */
const big = (value, unit, sub = '') => `<div class="recap-big"><span class="recap-num" data-count="${esc(value)}">${esc(value)}</span>${unit ? `<span class="recap-unit"> ${esc(unit)}</span>` : ''}</div>${sub ? `<div class="recap-sub">${sub}</div>` : ''}`;
const bigEnergy = (kwh, sub, sign = false) => { const e = energy(kwh); return big((sign && kwh > 0 ? '+' : '') + e.value, e.unit, sub); };
const pair = (a, b) => `<div class="recap-pair"><div><small>${a[0]}</small><strong>${a[1]}</strong></div><div><small>${b[0]}</small><strong>${b[1]}</strong></div></div>`;
const fact = (iconName, value, text) => `<li class="recap-fact">${icon(iconName)}<div><strong>${value}</strong><small>${text}</small></div></li>`;
const axis = () => `<div class="recap-axis">${MONTH_LETTERS.map(l => `<span>${l}</span>`).join('')}</div>`;

function monthChart(monthly, best) {
  const bars = monthBars(monthly, best);
  return `<svg class="recap-bars" viewBox="0 0 300 140" preserveAspectRatio="none" role="img" aria-label="By month">
    ${bars.map((b, i) => `<rect class="recap-bar${b.best ? ' is-best' : ''}" style="--i:${i}" x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="2"/>`).join('')}
  </svg>${axis()}`;
}

const RENDER = {
  intro: (r, site) => `
    <div class="recap-intro">
      <div class="recap-year" data-count="${r.year}">${r.year}</div>
      <p class="recap-intro-title">Your system’s year</p>
      <p class="recap-intro-sub">${site ? `A year at ${esc(site)}.<br>` : ''}Here are the highlights.</p>
      <p class="recap-hint">Tap to continue</p>
    </div>`,

  flow: r => {
    const e = r.energy, max = Math.max(e.producedKwh, e.consumedKwh, 1);
    const more = e.producedKwh >= e.consumedKwh;
    return card('lightning-bolt', 'Energy flow',
      more ? 'Your system produced more than it used this year. Here’s the balance.' : 'You used more than your system produced this year. Here’s the balance.',
      `${bigEnergy(e.netKwh, '', true)}
       <div class="recap-duo">
         <div class="recap-duo-col"><span>${energyText(e.producedKwh)}</span><i class="recap-duo-bar is-solar" style="--h:${Math.round(e.producedKwh / max * 100)}%"></i></div>
         <div class="recap-duo-col"><span>${energyText(e.consumedKwh)}</span><i class="recap-duo-bar is-use" style="--h:${Math.round(e.consumedKwh / max * 100)}%"></i></div>
       </div>
       <div class="recap-legend"><span class="is-solar">Energy produced</span><span class="is-use">Energy consumed</span></div>`);
  },

  use: r => {
    const c = r.consumption;
    return card('home-lightning-bolt', 'Consumption', 'All the energy you needed, month by month.',
      `${bigEnergy(c.totalKwh, `used in ${r.year}`)}${monthChart(c.monthly, c.busiestMonth ? c.busiestMonth.month - 1 : -1)}`,
      c.busiestMonth ? pair(['Busiest month', esc(c.busiestMonth.name)], ['Quietest month', esc(c.quietestMonth ? c.quietestMonth.name : '—')]) : '');
  },

  highs: r => {
    const h = r.highs, w = v => Math.max(6, Math.round(v / h.maxDay.kwh * 100));
    return card('home-lightning-bolt', 'Peak days', 'The days when you used most and least energy this year.',
      `${bigEnergy(h.maxDay.kwh, `on ${dayText(h.maxDay.day)}, your busiest day`)}
       <div class="recap-hbar"><small>Most energy used, ${dayText(h.maxDay.day)}</small><i class="is-max" style="--w:${w(h.maxDay.kwh)}%"></i></div>
       <div class="recap-hbar"><small>Least energy used, ${dayText(h.minDay.day)}</small><i class="is-min" style="--w:${w(h.minDay.kwh)}%"></i><b>${energyText(h.minDay.kwh)}</b></div>`);
  },

  solar: r => {
    const s = r.solar, bars = radialBars(s.monthly, { inner: 52, outer: 122 });
    const total = energy(s.totalKwh);
    const labels = MONTH_LETTERS.map((l, m) => { const a = (m * 30 - 90) * Math.PI / 180; return `<text x="${Math.round(150 + 138 * Math.cos(a))}" y="${Math.round(154 + 138 * Math.sin(a))}">${l}</text>`; }).join('');
    return card('solar-power', 'Solar year', `Your solar yield per month.${s.bestMonth ? ` ${esc(s.bestMonth.name)} was your best.` : ''}`,
      `${s.bestMonth ? `<div class="recap-big"><span>${esc(s.bestMonth.name)}</span></div><div class="recap-sub">Your best month, with ${num(s.bestMonth.kwh)} kWh</div>` : ''}
       <svg class="recap-radial" viewBox="0 0 300 300" role="img" aria-label="Solar by month">
         <circle cx="150" cy="150" r="128" class="recap-radial-ring"/>
         ${bars.map(b => `<line class="recap-spoke${b.best ? ' is-best' : ''}${b.empty ? ' is-empty' : ''}" style="--i:${b.month}" x1="${b.x1}" y1="${b.y1}" x2="${b.x2}" y2="${b.y2}"/>`).join('')}
         ${labels}
         <text x="150" y="152" class="recap-radial-total">${total.value} ${total.unit}</text><text x="150" y="166" class="recap-radial-sub">in ${r.year}</text>
       </svg>`,
      s.lowestMonth || s.top3 ? pair(['Lowest month', esc(s.lowestMonth ? s.lowestMonth.name : '—')],
        [s.top3 ? `Top 3: ${s.top3.names.map(n => n.slice(0, 3)).join(', ')}` : 'Top 3', s.top3 ? `${s.top3.sharePct}% of this year’s solar` : '—']) : '');
  },

  best: r => {
    const p = r.peakSolarDay, c = r.comparison;
    const top = card('solar-power', 'Best solar day', 'Your best solar day of the year', `<div class="recap-sub">${dayText(p.day, true)}</div>${bigEnergy(p.kwh)}`);
    let compare;
    if (c && c.available && c.kind === 'pvgis') {
      const actual = r.solar && r.solar.monthly ? r.solar.monthly : [];
      const max = Math.max(1, ...actual.filter(v => v !== null), ...c.monthlyExpected.filter(v => v !== null));
      const bw = 300 / 12;
      const bars = c.monthlyExpected.map((e, m) => {
        const a = actual[m];
        const he = e ? Math.round(80 * e / max) : 0, ha = a ? Math.round(80 * a / max) : 0;
        return `<rect class="is-expected" x="${(m * bw + 3).toFixed(1)}" y="${90 - he}" width="${(bw / 2 - 3).toFixed(1)}" height="${he}"/>`
          + `<rect class="${a >= (e || 0) ? 'is-you' : ''}" style="--i:${m}" x="${(m * bw + bw / 2).toFixed(1)}" y="${90 - ha}" width="${(bw / 2 - 3).toFixed(1)}" height="${ha}"/>`;
      }).join('');
      compare = card('flash', 'How it compares', c.pctOfExpected >= 100 ? 'Your system beat what PVGIS expects for your roof. Solid.' : 'Your year against what PVGIS expects for your roof.',
        `${big(String(c.pctOfExpected), '%', `of the expected yield · ${num(c.specificYield)} kWh per kWp`)}
         <svg class="recap-hist recap-vs" viewBox="0 0 300 90" role="img" aria-label="Your solar and the expected solar by month">${bars}</svg>
         ${axis()}<div class="recap-legend"><span class="is-expected">Expected</span><span class="is-solar">Yours</span></div>`,
        `<small>Expected${c.wholeYear ? '' : ' over the days recorded'}</small><strong>${energyText(c.expectedKwh)} from ${esc(c.kwp)} kWp (PVGIS)</strong>`);
    } else if (c && c.available && c.kind === 'lastYear') {
      const up = c.pctOfLastYear >= 100;
      compare = card('flash', 'How it compares', up ? 'Your system beat last year. Solid.' : 'Your year against the year before.',
        `${big(`${up ? '+' : ''}${c.pctOfLastYear - 100}`, '%', `on ${r.year - 1}`)}<div class="recap-sub">${energyText(r.solar.totalKwh)} against ${energyText(c.lastYearKwh)}</div>`);
    } else {
      const h = histogram(p.dailyKwh, p.kwh);
      const max = Math.max(1, ...h.counts);
      const bw = 300 / Math.max(1, h.counts.length);
      compare = card('flash', 'How it compares', 'Your best day against every other day of the year.',
        `${big(`Top ${Math.max(1, 100 - h.belowPct)}`, '%', 'of your days')}
         <svg class="recap-hist" viewBox="0 0 300 100" role="img" aria-label="Your days by yield">
           ${h.counts.map((n, i) => `<rect class="${i === h.markBin ? 'is-you' : ''}" style="--i:${i}" x="${(i * bw + 1).toFixed(1)}" y="${100 - Math.round(76 * n / max)}" width="${(bw - 2).toFixed(1)}" height="${Math.round(76 * n / max)}"/>`).join('')}
           <text x="${Math.min(285, Math.max(15, (h.markBin + 0.5) * bw)).toFixed(1)}" y="${Math.max(11, 100 - Math.round(76 * h.counts[h.markBin] / max) - 6)}">You</text>
         </svg><div class="recap-axis recap-axis-ends"><span>Lower</span><span></span><span>Higher</span></div>`,
        `<small>Compared with</small><strong>${num(p.dailyKwh.length)} days of ${r.year}</strong>`);
    }
    return top + compare;
  },

  perspective: r => {
    const p = r.peakSolarDay, x = p.perspective;
    return card('solar-power', 'Best solar day', 'Your best solar day of the year', `<div class="recap-sub">${dayText(p.day, true)}</div>${bigEnergy(p.kwh)}`)
      + card('lightbulb', 'Power in perspective', 'That one day was enough for',
        `<ul class="recap-facts">${fact('car-electric', `${num(x.evKm)} km`, 'in an electric car')}${fact('home', `${num(x.homeDays)} days`, 'of power for a typical home')}${fact('power-plug', `${num(x.phoneCharges)}+`, 'phone charges')}</ul>`,
        pair(['Its average day', energyText(p.avgDayKwh)], ['Its year in total', energyText(p.yearKwh)]));
  },

  impact: r => {
    const i = r.impact, c = co2(i.co2AvoidedKg), f = i.footprintKg !== null ? co2(i.footprintKg) : null;
    const shown = Math.min(60, Math.max(1, i.trees));
    const trees = Array.from({ length: shown }, (_, k) => `<span style="--i:${k}">${['\u{1F333}', '\u{1F332}', '\u{1F334}'][k % 3]}</span>`).join('');
    return card('sprout', 'CO₂ savings', 'The solar your system produced replaced power that would have emitted CO₂.',
      `${big(c.value, c.unit, `CO₂ avoided in ${r.year}`)}
       ${f ? pair(['Your carbon footprint', `${f.value} ${f.unit} CO₂`], ['Covered by solar', `${i.coveredPct}%`]) : ''}
       <p class="recap-center">About ${num(i.trees)} trees, working for a year</p>
       <div class="recap-forest" aria-hidden="true">${trees}</div>`,
      `<small>At ${num(i.co2GPerKwh)} g CO₂ per kWh from the grid</small>`);
  },

  battery: r => {
    const b = r.battery;
    let body = b.cycles ? big(num(b.cycles), 'cycles*', `About ${Math.round(b.cyclesPerWeek)} full cycles a week`) : bigEnergy(b.dischargedKwh || 0, 'from your battery this year');
    if (b.monthlySocAvg) {
      const l = linePoints(b.monthlySocAvg);
      const peak = b.fullestMonth ? l.pts.find(p => p.m === b.fullestMonth.month - 1) : null;
      body += `<svg class="recap-line" viewBox="0 0 300 120" preserveAspectRatio="none" role="img" aria-label="Average charge level by month">
        <line x1="6" x2="294" y1="60" y2="60" class="recap-grid"/><path d="${l.area}" class="recap-area"/><path d="${l.d}" class="recap-stroke"/>
        ${peak ? `<circle cx="${peak.x}" cy="${peak.y}" r="4" class="recap-dot"/>` : ''}</svg>${axis()}
        <div class="recap-legend"><span class="is-storage">Average charge level</span></div>`;
    }
    const lead = b.fullestMonth ? `Your battery charged and discharged all year. It was fullest in ${esc(b.fullestMonth.name)}.` : 'Your battery charged and discharged all year.';
    const foot = b.cycles
      ? pair(['Fullest on average', b.fullestMonth ? `${esc(b.fullestMonth.name)}, ${b.fullestMonth.socPct}%` : '—'], ['Most cycles', b.mostCyclesMonth ? `${b.mostCyclesMonth.cycles} in ${esc(b.mostCyclesMonth.name)}` : '—'])
      : (b.fullestMonth ? pair(['Fullest on average', `${esc(b.fullestMonth.name)}, ${b.fullestMonth.socPct}%`], ['Cycles', 'set the usable capacity']) : '');
    return card('battery', 'Battery year', lead, body + (b.cycles ? '<p class="recap-note">* Worked out from the energy discharged and the usable capacity.</p>' : ''), foot);
  },

  ev: r => {
    const e = r.ev;
    const head = e.sessions ? big(num(e.sessions), 'sessions', `${num(e.kwh)} kWh delivered`) : bigEnergy(e.kwh, 'delivered');
    return card('ev-station', 'EV charging', 'Every session at your EV charger this year.',
      `${head}<ul class="recap-facts is-storage">${fact('car-electric', `${num(e.km)} km`, 'of driving')}${fact('flash', `${e.worldPct}%`, 'of the way around the world')}${fact('string-lights', `${e.xmasTreeYears} years`, 'of a Christmas tree lit up around the clock')}</ul>`);
  },

  lifetime: r => {
    const l = r.lifetime;
    const shown = (l.milestones || []).slice(-4);
    const items = shown.map(m => `<li class="is-done"><strong>${energyText(m.kwh)}</strong><small>${monthText(m.date)}${m.estimated ? ' (estimated)' : ''}</small>${m.thisYear ? '<em>This year</em>' : ''}</li>`).join('')
      + (l.next ? `<li class="is-next"><strong>${energyText(l.next.kwh)}</strong><small>${l.next.expected ? `Expected around ${monthText(l.next.expected)}` : 'Next'}</small></li>` : '');
    return card('flash', 'Lifetime milestones', `Your system has been adding up since ${monthText(l.since)}.`,
      `${bigEnergy(l.totalKwh, 'produced since day one')}<ol class="recap-timeline"><li class="is-done"><strong>Installed</strong><small>${monthText(l.since)}</small></li>${items}</ol>`);
  },

  thanks: () => `
    <div class="recap-thanks">
      <div class="recap-thanks-big">Thank you</div>
      <p>for another year with Epilykos.</p>
      <p class="recap-thanks-sub">Your system did the work. We just kept count.</p>
      <p class="recap-hint">Tap to see your overview</p>
    </div>`,

  overview: (r, site) => {
    const tiles = overviewTiles(r);
    return `<div class="recap-overview">
      <h2>Your ${r.year} on Epilykos</h2>${site ? `<p class="recap-site">${esc(site)}</p>` : ''}
      <div class="recap-tiles">${tiles.map(t => `<div class="recap-tile">${icon(t.icon)}<small>${esc(t.label)}</small><strong>${esc(t.value)}<span> ${esc(t.unit)}</span></strong><em>${esc(t.sub)}</em></div>`).join('')}</div>
      <div class="recap-actions"><button type="button" class="recap-btn" data-recap="share">Share</button><button type="button" class="recap-btn is-quiet" data-recap="again">Watch again</button></div>
    </div>`;
  },
};

/** The HTML of one story. */
export function renderStory(story, recap, site) {
  const draw = RENDER[story.id];
  return draw ? draw(recap, site) : '';
}
