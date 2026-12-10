// Playoff Pools scoring — ONE definition for the create form, a pool's Scoring
// tab, the player pool's FPts/G and every playoff score. Keys are Sleeper's stat
// names; the worker (room.js DEFAULT_SCORING / sanitizeScoring) holds the same
// keys and defaults and is what a pool actually stores.
'use strict';

const PF_SCORING_FIELDS = [
  { group: 'Passing', items: [
    ['pass_yd',  'Per passing yard',  0.05],
    ['pass_td',  'Per passing TD',    6],
    ['pass_int', 'Per interception', -2],
  ]},
  { group: 'Rushing', items: [
    ['rush_yd',  'Per rushing yard',  0.1],
    ['rush_td',  'Per rushing TD',    6],
    ['fum_lost', 'Per fumble lost',  -2],
  ]},
  { group: 'Receiving', items: [
    ['rec_yd',       'Per receiving yard', 0.1],
    ['rec_td',       'Per receiving TD',   6],
    ['rec',          'Per reception',      1],
    ['bonus_rec_rb', 'RB bonus per catch', 0],
    ['bonus_rec_wr', 'WR bonus per catch', 0],
    ['bonus_rec_te', 'TE bonus per catch', 0.75],
  ]},
];

const PF_DEFAULT_SCORING = Object.fromEntries(
  PF_SCORING_FIELDS.flatMap(g => g.items.map(([k, , v]) => [k, v])));

function pfScoring(s) {
  const out = {};
  for (const [k, def] of Object.entries(PF_DEFAULT_SCORING)) {
    const v = Number(s?.[k]);
    out[k] = Number.isFinite(v) ? v : def;
  }
  return out;
}

// A Sleeper-keyed stat line → points for this position under this scoring
function pfScoreLine(line, pos, scoring) {
  const s = pfScoring(scoring);
  const n = k => Number(line?.[k]) || 0;
  const catchBonus = { RB: s.bonus_rec_rb, WR: s.bonus_rec_wr, TE: s.bonus_rec_te }[pos] || 0;
  return n('pass_yd') * s.pass_yd + n('pass_td') * s.pass_td + n('pass_int') * s.pass_int +
         n('rush_yd') * s.rush_yd + n('rush_td') * s.rush_td + n('fum_lost') * s.fum_lost +
         n('rec_yd')  * s.rec_yd  + n('rec_td')  * s.rec_td  + n('rec') * (s.rec + catchBonus);
}

// One ESPN box-score entry ({passing, rushing, receiving, fumbles}) → Sleeper keys
function pfBoxLine(stats) {
  const p = stats?.passing || {}, r = stats?.rushing || {}, c = stats?.receiving || {}, f = stats?.fumbles || {};
  const n = v => parseFloat(v) || 0;
  return {
    pass_yd: n(p.passingYards), pass_td: n(p.passingTouchdowns), pass_int: n(p.interceptions),
    rush_yd: n(r.rushingYards), rush_td: n(r.rushingTouchdowns), fum_lost: n(f.fumblesLost),
    rec: n(c.receptions), rec_yd: n(c.receivingYards), rec_td: n(c.receivingTouchdowns),
  };
}

// FPts per game for the draft pool. Pools made before scoring was adjustable
// carry no stat line, so they keep the number they were created with.
function pfSeasonPpg(asset, scoring) {
  if (!(asset.gp > 0)) return null;
  const pts = asset.stats ? pfScoreLine(asset.stats, asset.position, scoring) : asset.seasonPts;
  return pts / asset.gp;
}

function pfNum(v) { return String(Math.round(v * 1000) / 1000); }

// "1 pt per 20 yds" alongside a per-yard value
function pfYardHint(k, v) {
  if (!/_yd$/.test(k) || !(v > 0)) return '';
  const per = 1 / v;
  return Math.abs(per - Math.round(per)) < 0.01 ? `1 pt / ${Math.round(per)} yds` : '';
}

// The scoring table. editable: number inputs with ids `${prefix}-${key}`.
function pfScoringHtml(scoring, { editable = false, prefix = 'sc' } = {}) {
  const s = pfScoring(scoring);
  return `<div class="sc-grid">${PF_SCORING_FIELDS.map(g => `
    <div class="sc-group">
      <div class="sc-group-title">${g.group}</div>
      ${g.items.map(([k, label, def]) => `
        <label class="sc-row${s[k] !== def ? ' sc-changed' : ''}">
          <span class="sc-label">${label}</span>
          ${editable
            ? `<input class="sc-inp" type="number" step="any" min="-20" max="20" id="${prefix}-${k}" value="${pfNum(s[k])}"
                 oninput="this.closest('.sc-row').classList.toggle('sc-changed', Number(this.value) !== ${def}); this.parentNode.querySelector('.sc-hint').textContent = pfYardHint('${k}', Number(this.value))" />`
            : `<span class="sc-val">${pfNum(s[k])}</span>`}
          <span class="sc-hint">${pfYardHint(k, s[k])}</span>
        </label>`).join('')}
    </div>`).join('')}</div>`;
}

function pfReadScoringForm(prefix = 'sc') {
  const out = {};
  for (const k of Object.keys(PF_DEFAULT_SCORING)) {
    const v = parseFloat(document.getElementById(`${prefix}-${k}`)?.value);
    out[k] = Number.isFinite(v) ? v : PF_DEFAULT_SCORING[k];
  }
  return out;
}

// One line for the rules box: only what differs from standard full PPR
function pfScoringSummary(scoring) {
  const s = pfScoring(scoring);
  const yd = v => pfYardHint('x_yd', v) || `${pfNum(v)}/yd`;
  const parts = [
    `Pass: ${yd(s.pass_yd)}, ${pfNum(s.pass_td)}/TD, ${pfNum(s.pass_int)}/INT`,
    `Rush: ${yd(s.rush_yd)}, ${pfNum(s.rush_td)}/TD`,
    `Rec: ${yd(s.rec_yd)}, ${pfNum(s.rec_td)}/TD, ${pfNum(s.rec)}/catch`,
    `Fumble lost ${pfNum(s.fum_lost)}`,
  ];
  const bonus = ['RB', 'WR', 'TE'].filter(p => s['bonus_rec_' + p.toLowerCase()])
    .map(p => `${p} +${pfNum(s['bonus_rec_' + p.toLowerCase()])}/catch`);
  if (bonus.length) parts.push(bonus.join(', '));
  return parts.join(' · ');
}

const PF_SCORING_CSS = `
.sc-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 14px; }
.sc-group-title { font-family: var(--font-display), serif; font-size: 0.6rem; letter-spacing: 0.15em; text-transform: uppercase; color: var(--gold); margin-bottom: 6px; }
.sc-row { display: grid; grid-template-columns: 1fr 72px; align-items: center; gap: 2px 8px; padding: 4px 0; border-bottom: 1px dashed rgba(var(--tint), 0.12); }
.sc-label { font-family: var(--font-body), serif; font-size: 0.88rem; color: var(--parchment); }
.sc-inp { width: 72px; text-align: right; background: rgba(var(--tint), 0.05); border: 1px solid var(--brown-mid); color: var(--cream); font-family: var(--font-body), serif; font-size: 0.9rem; padding: 4px 6px; border-radius: 4px; }
.sc-inp:focus { outline: none; border-color: var(--gold); }
.sc-val { text-align: right; font-family: var(--font-head), serif; font-weight: 700; color: var(--cream); }
.sc-hint { grid-column: 1 / -1; font-family: var(--font-body), serif; font-style: italic; font-size: 0.72rem; color: var(--brown-light); }
.sc-hint:empty { display: none; }
.sc-changed .sc-label { color: var(--gold); font-weight: 700; }
`;
document.head.insertAdjacentHTML('beforeend', `<style>${PF_SCORING_CSS}</style>`);
