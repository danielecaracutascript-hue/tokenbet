(() => {
  const state = {
    token: localStorage.getItem('tb_token') || null,
    user: null,
    config: { currency: 'sats', lightning: { enabled: false } },
    events: [],
    leagues: [],
    sport: 'all',
    league: null,
    status: 'open',
    sort: 'priority',
    when: 'all',
    query: '',
    view: 'sport',
    slip: new Map(), // eventId -> { eventId, outcomeId, label, odds, eventTitle, market }
    statsCache: new Map(),
    authMode: 'login',
    currentDetailId: null,
    detailEvent: null,
    detailData: null,
    detailMarketKey: null,
    detailSelection: null,
    currentDepositHash: null,
  };

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  const fmt = (n) => Math.round(Number(n) || 0).toLocaleString('it-IT');
  const fmt2 = (n) => (n == null || !Number.isFinite(Number(n))) ? '—' : Number(n).toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtSats = (n) => `${fmt(n)} sats`;
  const esc = (s) => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');

  function fmtTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString('it-IT', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  function statusTag(status) {
    const labels = { open: 'APERTO', live: 'LIVE', closed: 'CHIUSO', settled: 'LIQUIDATO', cancelled: 'ANNULLATO' };
    return `<span class="status-tag status-${esc(status)}">${labels[status] || esc(status)}</span>`;
  }

  function betPill(status) {
    const labels = { pending: 'In attesa', won: 'Vinta', lost: 'Persa', refunded: 'Rimborsata', cashed_out: 'Cash-out' };
    return `<span class="pill pill-${esc(status)}">${labels[status] || esc(status)}</span>`;
  }

  let toastTimer;
  function toast(msg, type = 'ok') {
    const el = $('#toast');
    el.textContent = msg;
    el.className = 'toast' + (type === 'error' ? ' error' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3400);
  }

  function openModal(id) { $('#' + id).classList.remove('hidden'); }
  function closeModal(id) { $('#' + id).classList.add('hidden'); }

  async function api(path, options = {}) {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (state.token) headers.Authorization = 'Bearer ' + state.token;
    const res = await fetch(path, { ...options, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401 && state.token) {
        state.token = null; state.user = null;
        localStorage.removeItem('tb_token');
        syncAuthUI();
      }
      throw new Error(data.error || 'Errore di rete');
    }
    return data;
  }

  // ---------- auth ----------
  function renderBonusPill(bonus) {
    const pill = $('#bonusPill');
    if (!pill) return;
    if (!bonus || bonus.lockedSats <= 0) { pill.classList.add('hidden'); return; }
    pill.classList.remove('hidden');
    pill.textContent = bonus.status === 'locked' ? `🎁 ${bonus.progressPct}%` : '🎁 Sbloccato';
    pill.classList.toggle('ready', bonus.status !== 'locked');
  }
  function syncAuthUI() {
    if (state.user) {
      $('#authGuest').classList.add('hidden');
      $('#authUser').classList.remove('hidden');
      $('#balanceValue').textContent = fmt(state.user.balance);
      $('#userName').textContent = '@' + state.user.username;
      renderBonusPill(state.user.bonus);
      const wcta = $('#welcomeCta'); if (wcta) wcta.textContent = 'Vedi il tuo bonus';
    } else {
      $('#authUser').classList.add('hidden');
      $('#authGuest').classList.remove('hidden');
      const pill = $('#bonusPill'); if (pill) pill.classList.add('hidden');
      const wcta = $('#welcomeCta'); if (wcta) wcta.textContent = 'Registrati ora';
    }
  }
  async function loadBonus() {
    if (!state.user) return null;
    try {
      const data = await api('/api/me');
      if (data.user?.bonus) {
        state.user.bonus = data.user.bonus;
        state.user.balance = data.user.balance;
        syncAuthUI();
        return data.user.bonus;
      }
    } catch {}
    return null;
  }
  function openBonusModal(bonus) {
    const b = bonus || state.user?.bonus;
    const body = $('#bonusBody');
    if (!b || !body) return;
    const locked = b.lockedSats > 0;
    body.innerHTML = `
      <div class="bonus-summary">
        <div class="bonus-row"><span>Bonus registrazione</span><strong>🎁 50 sats</strong></div>
        <div class="bonus-row"><span>Prima ricarica</span><strong>+100% (max 50.000 sats)</strong></div>
        <div class="bonus-row"><span>Requisito di puntata</span><strong>20x bonus</strong></div>
        <div class="bonus-row"><span>Volume richiesto</span><strong>${fmt(b.wagerRequiredSats)} sats</strong></div>
        <div class="bonus-row"><span>Volume giocato</span><strong>${fmt(b.wageredSats)} sats</strong></div>
        <div class="bonus-row"><span>Rimanente</span><strong>${fmt(b.remainingWagerSats)} sats</strong></div>
        <div class="bonus-row"><span>Bonus bloccato</span><strong>${fmt(b.lockedSats)} sats</strong></div>
        <div class="bonus-row"><span>Prelevabile</span><strong>${fmt(b.withdrawableSats)} sats</strong></div>
      </div>
      <div class="bonus-progress"><div class="bonus-progress-bar" style="width:${b.progressPct}%"></div></div>
      ${b.weekly ? `
      <div class="bonus-summary" style="margin-top:12px">
        <div class="bonus-row"><span>Attività settimanale (${esc(b.weekly.week)})</span><strong>${b.weekly.rewarded ? 'Premio ottenuto 🎉' : `${fmt(b.weekly.wageredSats)} / ${fmt(b.weekly.targetSats)} sats`}</strong></div>
        <div class="bonus-row"><span>Premio volume settimanale</span><strong>${fmt(b.weekly.rewardSats)} sats (20x)</strong></div>
      </div>
      <div class="bonus-progress"><div class="bonus-progress-bar" style="width:${b.weekly.rewarded ? 100 : Math.min(100, Math.round(b.weekly.wageredSats / Math.max(1, b.weekly.targetSats) * 100))}%"></div></div>
      ` : ''}
      <p class="muted small">${locked
        ? 'Il prelievo Lightning è disponibile dopo aver completato il volume di puntate richiesto. Contano le puntate effettuate, non le vincite.'
        : 'Requisito soddisfatto: i prelievi Lightning sono sbloccati.'}</p>
      <p class="muted small">Codice referral: <strong>${esc(b.referralCode || '-')}</strong> — ${fmt(b.referralRewardSats || 200)} sats all'invitante quando l'invitato completa 20x e fa una ricarica.</p>
    `;
    openModal('bonusModal');
  }

  function openAuth(mode) {
    state.authMode = mode;
    $('#authForm').reset();
    $('#authError').textContent = '';
    const isLogin = mode === 'login';
    $('#authTitle').textContent = isLogin ? 'Accedi' : 'Crea un conto';
    $('#authSubtitle').textContent = isLogin ? 'Accedi al tuo conto TokenBet.' : 'Registrati con username e password, poi deposita BTC via Lightning.';
    $('#authSubmit').textContent = isLogin ? 'Accedi' : 'Registrati';
    const refField = $('#authReferralField'); if (refField) refField.classList.toggle('hidden', isLogin);
    $('#authSwitchText').textContent = isLogin ? 'Non hai un conto?' : 'Hai già un conto?';
    $('#authSwitchBtn').textContent = isLogin ? 'Registrati' : 'Accedi';
    openModal('authModal');
  }

  async function submitAuth(e) {
    e.preventDefault();
    const form = e.target;
    $('#authError').textContent = '';
    $('#authSubmit').disabled = true;
    try {
      const path = state.authMode === 'login' ? '/api/auth/login' : '/api/auth/register';
      const data = await api(path, {
        method: 'POST',
        body: JSON.stringify({
          username: form.username.value.trim(),
          password: form.password.value,
          ...(state.authMode === 'register' ? { referralCode: form.referralCode?.value?.trim() || '' } : {}),
        }),
      });
      state.token = data.token;
      state.user = data.user;
      localStorage.setItem('tb_token', state.token);
      syncAuthUI();
      closeModal('authModal');
      toast(state.authMode === 'login' ? `Bentornato, ${data.user.username}!` : `Conto creato, ${data.user.username}! Hai ricevuto 50 sats di bonus (20x puntata per sbloccare il prelievo).`);
      await Promise.all([loadEvents(), loadMyBets(), loadMySlips(), loadLeaderboard()]);
    } catch (err) {
      $('#authError').textContent = err.message;
    } finally {
      $('#authSubmit').disabled = false;
    }
  }

  async function logout() {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch {}
    state.token = null; state.user = null;
    localStorage.removeItem('tb_token');
    syncAuthUI();
    state.slip.clear();
    renderSlip();
    await Promise.all([loadEvents(), loadMyBets(), loadMySlips(), loadLeaderboard()]);
    toast('Disconnesso.');
  }

  async function loadMe() {
    if (!state.token) { syncAuthUI(); return; }
    try {
      const data = await api('/api/me');
      state.user = data.user;
    } catch {
      state.token = null; state.user = null;
      localStorage.removeItem('tb_token');
    }
    syncAuthUI();
  }

  // ---------- data ----------
  async function loadLeagues() {
    try {
      const data = await api('/api/leagues');
      state.leagues = data.leagues;
      renderLeagues();
    } catch {}
  }

  async function loadFeatured() {
    const block = $('#featuredBlock');
    const wrap = $('#featuredContainer');
    if (!block || !wrap) return;
    try {
      const data = await api('/api/featured');
      const groups = data.groups || [];
      if (!groups.length) { block.classList.add('hidden'); wrap.innerHTML = ''; return; }
      block.classList.remove('hidden');
      wrap.innerHTML = groups.flatMap((g) => (g.items || []).map((ev) => {
        const score = ev.liveScore;
        const scoreText = score && (score.home != null || score.away != null) ? `${score.home ?? '-'}-${score.away ?? '-'}` : '';
        const when = ev.isLive ? ( [score?.clock, score?.statusDetail].filter(Boolean).join(' · ') || 'LIVE') : (ev.startAt ? fmtTime(ev.startAt) : '');
        const fav = ev.favorite;
        const pick = fav ? `<div class="featured-pick">Favorito modello: <strong>${esc(fav.label)}</strong> <span class="muted">(${Math.round((fav.probability||0)*100)}% · quota ${fmt2(fav.odds)})</span></div>` : `<div class="featured-pick muted">Analisi disponibile nel dettaglio evento.</div>`;
        return `
          <div class="featured-card" data-detail="${esc(ev.id)}">
            <div class="featured-league">${esc(g.name)}</div>
            <div class="featured-match">${esc(ev.title)}</div>
            <div class="featured-meta">
              ${ev.isLive ? `<span class="featured-live">● LIVE</span>` : `<span>${esc(when)}</span>`}
              ${scoreText ? `<span class="live-score">${esc(scoreText)}</span>` : ''}
              ${ev.isLive && when && when !== 'LIVE' ? `<span>${esc(when)}</span>` : ''}
            </div>
            ${pick}
          </div>`;
      })).join('');
      wrap.querySelectorAll('[data-detail]').forEach((el) => el.addEventListener('click', () => openDetail(el.getAttribute('data-detail'))));
    } catch {
      block.classList.add('hidden');
    }
  }

  async function loadEvents() {
    const params = new URLSearchParams();
    params.set('status', state.view === 'live' ? 'all' : state.status);
    params.set('bettable', '1');
    if (state.sport !== 'all') params.set('sport', state.sport);
    if (state.league) params.set('category', state.league);
    if (state.query) params.set('q', state.query);
    if (state.sort) params.set('sort', state.sort);
    if (state.when && state.when !== 'all') params.set('when', state.when);

    try {
      const data = await api('/api/events?' + params.toString());
      state.events = data.events;
    } catch (err) {
      $('#eventsContainer').innerHTML = `<div class="empty-state">Errore: ${esc(err.message)}</div>`;
      return;
    }
    try {
      renderCounts();
      renderEvents();
      if (state.view === 'live') renderLive();
    } catch (err) {
      console.error('render error', err);
      $('#eventsContainer').innerHTML = `<div class="empty-state">Errore render: ${esc(err.message)}<br><small>${esc(err.stack||'')}</small></div>`;
    }
  }

  function renderCounts() {
    // counts from all events (unfiltered by sport/status)
    try {
      api('/api/events?status=all&bettable=1').then((d) => {
        const evs = d.events;
        $('#countAll').textContent = evs.length;
        $('#countSoccer').textContent = evs.filter((e) => e.sport === 'soccer').length;
        $('#countBasket').textContent = evs.filter((e) => e.sport === 'basketball').length;
        const cf = $('#countFootball'); if (cf) cf.textContent = evs.filter((e) => e.sport === 'football').length;
        const ch = $('#countHockey'); if (ch) ch.textContent = evs.filter((e) => e.sport === 'hockey').length;
        const cb = $('#countBaseball'); if (cb) cb.textContent = evs.filter((e) => e.sport === 'baseball').length;
        const ct = $('#countTennis'); if (ct) ct.textContent = evs.filter((e) => e.sport === 'tennis').length;
        const ctt = $('#countTableTennis'); if (ctt) ctt.textContent = evs.filter((e) => e.sport === 'table_tennis').length;
        const cd = $('#countDarts'); if (cd) cd.textContent = evs.filter((e) => e.sport === 'darts').length;
        const cc = $('#countCricket'); if (cc) cc.textContent = evs.filter((e) => e.sport === 'cricket').length;
        const cm = $('#countCombat'); if (cm) cm.textContent = evs.filter((e) => e.sport === 'combat').length;
        const cv = $('#countVolleyball'); if (cv) cv.textContent = evs.filter((e) => e.sport === 'volleyball').length;
        const chb = $('#countHandball'); if (chb) chb.textContent = evs.filter((e) => e.sport === 'handball').length;
        const cr = $('#countRugby'); if (cr) cr.textContent = evs.filter((e) => e.sport === 'rugby').length;
        const cs = $('#countSnooker'); if (cs) cs.textContent = evs.filter((e) => e.sport === 'snooker').length;
        const ce = $('#countEsports'); if (ce) ce.textContent = evs.filter((e) => e.sport === 'esports').length;
        $('#countCustom').textContent = evs.filter((e) => !e.source || e.source === 'custom').length;
      }).catch(() => {});
    } catch {}
  }

  function renderLeagues() {
    const wrap = $('#leagueList');
    if (!state.leagues.length) {
      wrap.innerHTML = `<div class="side-muted">Nessuna competizione.</div>`;
      return;
    }
    wrap.innerHTML = state.leagues.map((l) => `
      <button class="league-item ${state.league === l.label ? 'active' : ''}" data-league="${esc(l.label)}">
        <span class="lname">${esc(l.label)}</span>
      </button>
    `).join('');
    wrap.querySelectorAll('[data-league]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const league = btn.getAttribute('data-league');
        state.league = state.league === league ? null : league;
        setView('sport');
        renderLeagues();
        loadEvents();
        const target = document.querySelector('.events-area') || document.querySelector('.main-col');
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  }

  function groupEvents(events) {
    const sportLabels = {
      soccer: 'Calcio', basketball: 'Basket', football: 'Football USA', hockey: 'Hockey',
      baseball: 'Baseball', tennis: 'Tennis', table_tennis: 'Tennis tavolo', darts: 'Freccette',
      cricket: 'Cricket', combat: 'Arti marziali', volleyball: 'Volley', handball: 'Pallamano',
      rugby: 'Rugby', snooker: 'Snooker', esports: 'eSports', badminton: 'Badminton',
    };
    const groups = new Map();
    for (const e of events) {
      const key = e.category || sportLabels[e.sport] || 'Altri sport';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    }
    return Array.from(groups.entries()).map(([name, list]) => ({ name, list }));
  }

  function outcomeLabelShort(o) {
    if (o.label.startsWith('1 - ')) return '1';
    if (o.label.startsWith('2 - ')) return '2';
    if (o.label.includes('Pareggio')) return 'X';
    return o.label;
  }

  function findOutcomeInfo(ev, outcomeId) {
    if (!ev || !outcomeId) return null;
    for (const m of (ev.markets || [])) {
      const o = (m.outcomes || []).find((x) => x.id === outcomeId);
      if (o) return { outcome: o, market: m };
    }
    const o = (ev.outcomes || []).find((x) => x.id === outcomeId);
    return o ? { outcome: o, market: null } : null;
  }

  function detailSlipData(ev, sel) {
    return {
      betEvent: ev.id,
      outcome: sel.outcomeId,
      label: sel.label,
      short: sel.label,
      odds: sel.odds,
      title: ev.title,
      marketName: sel.marketName,
      marketKey: sel.marketKey,
      marketId: sel.marketId,
    };
  }

  function renderEventRow(ev) {
    const isTwo = ev.outcomes.length === 2;
    const isThree = ev.outcomes.length === 3;
    const canBet = (ev.status === 'open' || ev.status === 'live') && ev.bettingEnabled !== false && ev.oddsAvailable !== false && !ev.suspended;
    const canManage = !!ev.canManage;
    const oddsButtons = ev.outcomes.map((o) => {
      const sel = state.slip.get(ev.id);
      const selected = sel && sel.outcomeId === o.id;
      return `<button class="odds-btn ${selected ? 'selected' : ''} ${o.odds == null ? 'no-odds' : ''}" data-bet-event="${esc(ev.id)}" data-outcome="${esc(o.id)}" data-label="${esc(o.label)}" data-short="${esc(outcomeLabelShort(o))}" data-odds="${o.odds}" data-title="${esc(ev.title)}" ${canBet && o.odds != null ? '' : 'disabled'}>
        <span class="o-label">${esc(outcomeLabelShort(o))}</span>
        <span class="o-val">${fmt2(o.odds)}</span>
      </button>`;
    }).join('');
    const odds = (isTwo || isThree) ? oddsButtons : `<div class="odds-group">${oddsButtons}</div>`;

    const time = ev.startAt || ev.closesAt;
    const score = ev.liveScore;
    const scoreText = score && (score.home != null || score.away != null)
      ? `${score.home ?? '-'} - ${score.away ?? '-'}`
      : '';
    const scoreExtra = [score?.clock, score?.statusDetail].filter(Boolean).join(' · ');
    const isLive = ev.isLive === true || ev.status === 'live';
    const timeLabel = isLive
      ? `<span class="time-live">${scoreExtra ? esc(scoreExtra) : 'LIVE'}</span>`
      : `<span>${time ? esc(fmtTime(time)) : '—'}</span>`;
    const scoreHtml = scoreText ? `<div class="event-scoreline ${isLive ? 'live' : ''}">${esc(scoreText)}</div>` : '';
    const sub = ev.description || '';
    return `
      <div class="event-row ${isTwo ? 'two-out' : isThree ? 'three-out' : 'many-out'}" data-row-event="${esc(ev.id)}">
        <div class="event-main">
          <div class="event-time-row">
            ${timeLabel}
            ${ev.source === 'real' ? '<span class="event-live-dot" title="Evento reale"></span>' : ''}
            ${ev.suspended ? '<span class="status-tag status-suspended">SOSPESO</span>' : ''}
            ${(!isLive && ev.status !== 'open') ? statusTag(ev.status) : ''}
          </div>
          <div class="event-name">${esc(ev.title)}</div>
          ${scoreHtml}
          ${sub ? `<div class="event-sub">${esc(sub)}</div>` : ''}
        </div>
        ${odds}
        <div class="event-actions">
          <button class="btn-manage" data-detail="${esc(ev.id)}" title="${canManage ? 'Gestisci' : 'Dettagli'}">${canManage ? 'Gestisci' : '>'}</button>
        </div>
      </div>
    `;
  }

  function renderEvents() {
    const wrap = $('#eventsContainer');
    if (!state.events.length) {
      wrap.innerHTML = `<div class="empty-state">Nessun evento trovato. Clicca su <strong>Aggiorna</strong> per sincronizzare gli eventi.</div>`;
      return;
    }
    const groups = groupEvents(state.events);
    wrap.innerHTML = groups.map((g) => {
      const isTwo = g.list[0].outcomes.length === 2;
      const isThree = g.list[0].outcomes.length === 3;
      const labelCols = isTwo
        ? `<div class="col-odds">1</div><div class="col-odds">2</div><div></div>`
        : isThree
          ? `<div class="col-odds">1</div><div class="col-odds">X</div><div class="col-odds">2</div><div></div>`
          : `<div class="col-odds">Quote</div><div></div>`;
      return `
        <div class="league-group">
          <div class="league-group-head">
            <div class="league-group-title">${esc(g.name)}</div>
            <div class="league-group-meta">${g.list.length} event${g.list.length === 1 ? 'o' : 'i'}</div>
          </div>
          <div class="league-col-labels ${isTwo ? 'two-out' : isThree ? 'three-out' : 'many-out'}">
            <div class="col-event-label">Incontro</div>
            ${labelCols}
          </div>
          ${g.list.map(renderEventRow).join('')}
        </div>
      `;
    }).join('');

    wrap.querySelectorAll('[data-bet-event]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        addToSlip(btn.dataset);
      });
    });
    wrap.querySelectorAll('[data-detail]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openDetail(btn.getAttribute('data-detail'));
      });
    });
    wrap.querySelectorAll('[data-row-event]').forEach((row) => {
      row.addEventListener('click', () => openDetail(row.getAttribute('data-row-event')));
    });
  }

  function renderLive() {
    const wrap = $('#liveContainer');
    const live = state.events.filter((e) => e.isLive === true);
    if (!live.length) {
      wrap.innerHTML = `<div class="empty-state">Nessuna partita realmente live in questo momento. Appaiono qui gli eventi in corso rilevati da Live2Sport, Flashscore, ESPN e TheRundown (aggiornamento ogni 10s).</div>`;
      return;
    }
    wrap.innerHTML = groupEvents(live).map((g) => `
      <div class="league-group">
        <div class="league-group-head"><div class="league-group-title">${esc(g.name)}</div><div class="league-group-meta">Live</div></div>
        ${g.list.map(renderEventRow).join('')}
      </div>
    `).join('');
    attachRowHandlers(wrap);
  }

  function attachRowHandlers(wrap) {
    wrap.querySelectorAll('[data-bet-event]').forEach((btn) => btn.addEventListener('click', (e) => { e.stopPropagation(); addToSlip(btn.dataset); }));
    wrap.querySelectorAll('[data-detail]').forEach((btn) => btn.addEventListener('click', (e) => { e.stopPropagation(); openDetail(btn.getAttribute('data-detail')); }));
    wrap.querySelectorAll('[data-row-event]').forEach((row) => row.addEventListener('click', () => openDetail(row.getAttribute('data-row-event'))));
  }

  // ---------- bet slip ----------
  function addToSlip(data, evOverride) {
    if (data.odds === undefined || !data.outcome) return;
    const ev = evOverride || state.events.find((e) => e.id === data.betEvent) || state.detailEvent;
    if (!ev || ((ev.status !== 'open' && ev.status !== 'live') || ev.bettingEnabled === false || ev.oddsAvailable === false || ev.suspended)) { toast('Quota non disponibile per questo evento.', 'error'); return; }
    if (data.odds === null || data.odds === undefined || data.odds === '') { toast('Quota non disponibile per questo evento.', 'error'); return; }
    const prev = state.slip.get(ev.id);
    if (prev && prev.outcomeId === data.outcome) {
      state.slip.delete(ev.id);
    } else {
      state.slip.set(ev.id, {
        eventId: ev.id,
        outcomeId: data.outcome,
        label: data.label,
        short: data.short,
        odds: Number(data.odds),
        eventTitle: data.title || ev.title,
        market: data.marketName || ev.category || 'Evento',
        marketId: data.marketId || null,
        marketKey: data.marketKey || null,
        outcomeLabel: data.label,
      });
    }
    renderSlip();
    renderEvents();
    if (state.view === 'live') renderLive();
  }

  function slipTotals() {
    let odds = 1;
    for (const s of state.slip.values()) odds *= s.odds;
    odds = Math.round((odds + Number.EPSILON) * 100) / 100;
    const stake = Number($('#stakeInput').value) || 0;
    return { odds, stake, win: Math.round((stake * odds + Number.EPSILON) * 100) / 100 };
  }

  function renderSlip() {
    const count = state.slip.size;
    $('#slipCount').textContent = count;
    const body = $('#slipBody');
    if (!count) {
      body.innerHTML = `<div class="slip-empty">
        <div class="slip-empty-icon">☰</div>
        <div class="slip-empty-title">La schedina è vuota</div>
        <div class="slip-empty-text">Clicca su una quota per aggiungere una selezione.</div>
      </div>`;
      $('#slipFooter').classList.add('hidden');
      return;
    }
    body.innerHTML = Array.from(state.slip.values()).map((s) => `
      <div class="slip-selection">
        <div class="slip-sel-top">
          <div class="slip-sel-outcome">${esc(s.label)}</div>
          <button class="slip-remove" data-slip-remove="${esc(s.eventId)}" aria-label="Rimuovi">&times;</button>
        </div>
        <div class="slip-sel-market">${esc(s.market)}</div>
        <div class="slip-sel-event">${esc(s.eventTitle)}</div>
        <div class="slip-sel-odds">${fmt2(s.odds)}</div>
      </div>
    `).join('');
    body.querySelectorAll('[data-slip-remove]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.slip.delete(btn.getAttribute('data-slip-remove'));
        renderSlip(); renderEvents();
        if (state.view === 'live') renderLive();
      });
    });
    $('#slipFooter').classList.remove('hidden');
    updateSlipTotals();
  }

  function updateSlipTotals() {
    if (!state.slip.size) return;
    const t = slipTotals();
    $('#slipOdds').textContent = fmt2(t.odds);
    $('#slipWin').textContent = fmt2(t.win);
  }

  async function placeBet() {
    if (!state.user) { openAuth('login'); return; }
    const t = slipTotals();
    const errEl = $('#slipError');
    errEl.textContent = '';
    if (!Number.isFinite(t.stake) || t.stake <= 0) { errEl.textContent = 'Inserisci un importo valido.'; return; }
    if (t.stake > state.user.balance) { errEl.textContent = `Saldo insufficiente: hai ${fmtSats(state.user.balance)}.`; return; }

    const btn = $('#btnPlaceBet');
    btn.disabled = true;
    try {
      const legs = Array.from(state.slip.values());
      if (legs.length >= 2) {
        const data = await api('/api/slips', {
          method: 'POST',
          body: JSON.stringify({
            stake: t.stake,
            legs: legs.map((s) => ({ eventId: s.eventId, outcomeId: s.outcomeId })),
          }),
        });
        state.user.balance = data.balance;
        if (data.bonus) state.user.bonus = data.bonus;
        syncAuthUI();
        state.slip.clear();
        renderSlip();
        await Promise.all([loadEvents(), loadMyBets(), loadMySlips(), loadLeaderboard()]);
        toast(`Schedina da ${legs.length} selezioni salvata · quota ${fmt2(data.slip.combinedOdds)} · vincita pot. ${fmtSats(data.slip.potentialPayout)}`);
      } else {
        let placed = 0;
        for (const s of legs) {
          const data = await api(`/api/events/${encodeURIComponent(s.eventId)}/bets`, {
            method: 'POST',
            body: JSON.stringify({ outcomeId: s.outcomeId, marketId: s.marketId, stake: t.stake }),
          });
          state.user.balance = data.balance;
          if (data.bonus) state.user.bonus = data.bonus;
          placed++;
        }
        syncAuthUI();
        state.slip.clear();
        renderSlip();
        await Promise.all([loadEvents(), loadMyBets(), loadMySlips(), loadLeaderboard()]);
        toast(`${placed} scommessa piazzata (${fmtSats(t.stake)}).`);
      }
    } catch (err) {
      errEl.textContent = err.message;
      await loadEvents();
    } finally {
      btn.disabled = false;
    }
  }

  // ---------- sync real events ----------
  async function syncReal() {
    const btn = $('#btnSync');
    btn.disabled = true;
    const originalText = btn.querySelector('span').textContent;
    btn.querySelector('span').textContent = 'Aggiornamento...';
    try {
      const res = await api('/api/events/sync-real', { method: 'POST' });
      await Promise.all([loadEvents(), loadLeagues(), loadLeaderboard()]);
      const errs = res.errors?.length ? ` (${res.errors.length} competizioni non disponibili)` : '';
      const settledMsg = res.settled ? `, ${res.settled} liquidati` : '';
      toast(`Eventi reali aggiornati: ${res.added} nuovi, ${res.updated} aggiornati${settledMsg}${errs}.`);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.querySelector('span').textContent = originalText;
    }
  }

  // ---------- detail / settle ----------
  async function openDetail(eventId) {
    try {
      const data = await api('/api/events/' + encodeURIComponent(eventId));
      state.currentDetailId = eventId;
      state.detailMarketKey = null;
      state.detailSelection = null;
      renderDetail(data.event, data.bets, data.analysis || null, data.stats || null);
      openModal('detailModal');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function renderDetail(ev, bets, analysis = null, statsPrefetched = null) {
    const sportLabels = { soccer: 'Calcio', basketball: 'Basket', football: 'Football USA', hockey: 'Hockey', baseball: 'Baseball', tennis: 'Tennis', table_tennis: 'Tennis tavolo', darts: 'Freccette', cricket: 'Cricket', combat: 'Arti marziali', volleyball: 'Volley', handball: 'Pallamano', rugby: 'Rugby', snooker: 'Snooker', esports: 'eSports', badminton: 'Badminton' };
    state.detailEvent = ev;
    state.detailData = { ev, bets };
    $('#detailCategory').textContent = ev.category || sportLabels[ev.sport] || (ev.source === 'real' ? 'Altri sport' : 'Evento personalizzato');
    $('#detailTitle').textContent = ev.title;

    const canManage = !!ev.canManage;
    const canBet = (ev.status === 'open' || ev.status === 'live') && ev.bettingEnabled !== false && ev.oddsAvailable !== false && !ev.suspended;
    const score = ev.liveScore || {};
    const hasScore = score.home != null || score.away != null;
    const markets = (Array.isArray(ev.markets) && ev.markets.length)
      ? ev.markets
      : [{ id: null, key: 'main', name: 'Esiti e quote', outcomes: ev.outcomes || [] }];
    if (!markets.some((m) => m.key === state.detailMarketKey)) state.detailMarketKey = markets[0].key;
    const activeMarket = markets.find((m) => m.key === state.detailMarketKey) || markets[0];

    const tabs = markets.map((m) => `
      <button class="market-tab ${m.key === activeMarket.key ? 'active' : ''}" data-market-tab="${esc(m.key)}">${esc(m.name)}</button>
    `).join('');

    const rows = (activeMarket.outcomes || []).map((o) => {
      const winner = ev.winningOutcomeId === o.id || bets.some((b) => b.status === 'won' && b.outcomeId === o.id);
      const pool = (ev.pools && ev.pools[o.id]) || 0;
      const selected = state.detailSelection?.outcomeId === o.id;
      return `<button class="market-outcome ${selected ? 'selected' : ''} ${winner ? 'winner' : ''}"
        data-detail-outcome="${esc(o.id)}" data-bet-event="${esc(ev.id)}" data-label="${esc(o.label)}"
        data-short="${esc(o.label)}" data-odds="${o.odds}" data-market-id="${esc(activeMarket.id || '')}"
        data-market-key="${esc(activeMarket.key)}" data-market-name="${esc(activeMarket.name)}"
        ${canBet && o.odds != null ? '' : 'disabled'}>
        <span class="mo-label">${esc(o.label)}${winner ? ' <span class="mo-win">VINCENTE</span>' : ''}</span>
        <span class="mo-pool">Pool ${fmtSats(pool)}</span>
        <span class="mo-odds">${fmt2(o.odds)}</span>
      </button>`;
    }).join('');

    const sel = state.detailSelection;
    const selValid = sel && sel.eventId === ev.id && (activeMarket.outcomes || []).some((o) => o.id === sel.outcomeId);
    const betPanel = canBet ? `
      <div class="detail-bet-panel">
        <div class="dbp-head"><strong>Giocata selezionata</strong><span class="muted small">Clicca una quota per selezionarla</span></div>
        ${selValid ? `
          <div class="dbp-sel">
            <div><div class="dbp-sel-label">${esc(sel.label)}</div><div class="muted small">${esc(sel.marketName)} · ${esc(ev.title)}</div></div>
            <div class="dbp-sel-odds">${fmt2(sel.odds)}</div>
          </div>
          <div class="dbp-actions">
            <input class="input" id="detailStake" type="number" min="1" step="1" placeholder="sats" value="1" />
            <button class="btn-secondary" id="btnDetailAddSlip">Aggiungi alla schedina</button>
            <button class="btn-submit" id="btnDetailBet">Punta ora</button>
          </div>
          <div id="detailBetError" class="form-error"></div>
        ` : `<div class="muted small dbp-empty">Nessuna selezione. Le quote interne vengono ricalcolate in tempo reale.</div>`}
      </div>
    ` : `<div class="detail-bet-panel muted">Scommesse chiuse per questo evento.</div>`;

    const settleOptions = markets.map((m) => `
      <optgroup label="${esc(m.name)}">
        ${(m.outcomes || []).map((o) => `<option value="${esc(o.id)}">${esc(o.label)} (${fmt2(o.odds)})</option>`).join('')}
      </optgroup>
    `).join('');
    const settle = canManage && (ev.status === 'open' || ev.status === 'live' || ev.status === 'closed') ? `
      <div class="settle-box">
        <h3>Gestione evento</h3>
        <div class="muted small">Liquid selezionando l'esito vincente. Per Over/Under e handicap inserisci il punteggio finale.</div>
        <div class="settle-row">
          <label class="field">
            <span>Esito vincente</span>
            <select class="input" id="settleOutcome"><option value="">Seleziona...</option>${settleOptions}</select>
          </label>
          <label class="field field-narrow"><span>Casa</span><input class="input" id="settleHome" type="number" min="0" step="1" value="${score.home ?? ''}" placeholder="es. 2" /></label>
          <label class="field field-narrow"><span>Ospite</span><input class="input" id="settleAway" type="number" min="0" step="1" value="${score.away ?? ''}" placeholder="es. 1" /></label>
          <div class="settle-actions">
            <button class="btn-submit" id="btnSettle" style="width:auto;padding:12px 18px;">Liquida</button>
            <button class="btn-cancel-event" id="btnCancelEvent">Annulla evento</button>
          </div>
        </div>
        <div id="settleError" class="form-error" style="margin-top:10px;"></div>
      </div>
    ` : '';

    const betRows = bets.length ? `
      <div class="table-wrap" style="padding-left:0;padding-right:0;">
        <table>
          <thead><tr><th>Utente</th><th>Mercato</th><th>Esito</th><th>Puntata</th><th>Quota</th><th>Vincita pot.</th><th>Stato</th><th>Data</th></tr></thead>
          <tbody>
            ${bets.map((b) => {
              const info = findOutcomeInfo(ev, b.outcomeId);
              return `<tr>
                <td>${esc(b.username)}${b.mine ? ' <span class="muted">(tu)</span>' : ''}</td>
                <td class="muted">${esc(b.marketName || info?.market?.name || 'Esito finale')}</td>
                <td>${esc(b.outcomeLabel || info?.outcome.label || '-')}</td>
                <td class="num">${fmt(b.stake)}</td>
                <td class="num">${fmt2(b.oddsAtPlacement)}</td>
                <td class="num">${fmt2(b.stake * b.oddsAtPlacement)}</td>
                <td>${betPill(b.status)}</td>
                <td class="muted">${esc(fmtTime(b.createdAt))}</td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>
    ` : `<div class="muted">Nessuna puntata su questo evento.</div>`;

    const start = ev.startAt || ev.closesAt;
    const scoreBits = [score.clock, score.statusDetail].filter(Boolean).map(esc).join(' · ');
    const liveInfo = hasScore
      ? `<span class="live-score"><strong>Risultato:</strong> ${esc(score.home)} - ${esc(score.away)}${scoreBits ? `<span class="score-extra">${scoreBits}</span>` : ''}</span>`
      : (scoreBits ? `<span class="live-score muted">${scoreBits}</span>` : '');
    const progress = ev.internalModel?.progress > 0 ? `<span><strong>Progresso:</strong> ${Math.round(Number(ev.internalModel.progress) * 100)}%</span>` : '';
    const analysisBox = (() => {
      if (!analysis || !analysis.available) return `<div class="detail-section"><h3>Analisi</h3><div class="muted">Analisi non disponibile per questo evento (dati insufficienti).</div></div>`;
      const pct = (v) => `${Math.round((Number(v)||0)*100)}%`;
      const fav = analysis.favorite;
      const probs = analysis.probs || {};
      const bar = (label, v, cls) => `<div class="prob-row"><div class="prob-name">${esc(label)}</div><div class="prob-track"><div class="prob-fill ${cls||''}" style="width:${Math.max(0, Math.min(100, (Number(v)||0)*100))}%"></div></div><div class="prob-pct">${pct(v)}</div></div>`;
      const homeLabel = ev.meta?.home || ev.outcomes?.[0]?.label || 'Casa';
      const awayLabel = ev.meta?.away || ev.outcomes?.[ev.outcomes.length-1]?.label || 'Ospite';
      const hasProbs = [probs.home, probs.draw, probs.away].some((v) => v != null && v > 0);
      return `
        <div class="detail-section">
          <h3>Analisi evento</h3>
          <div class="analysis-box">
            <div class="analysis-grid">
              <div class="analysis-kpi"><div class="k-label">Favorito modello</div><div class="k-value">${fav ? esc(fav.label) : '—'}</div><div class="k-sub">${fav ? `${pct(fav.probability)} · quota ${fmt2(fav.odds)}` : 'Dati insufficienti'}</div></div>
              <div class="analysis-kpi"><div class="k-label">Indice fiducia</div><div class="k-value">${Number(analysis.confidence)||0}/100</div><div class="k-sub">Differenza tra 1ª e 2ª probabilità</div></div>
              <div class="analysis-kpi"><div class="k-label">Tipo</div><div class="k-value">${analysis.main ? 'Evento principale' : 'Evento'}</div><div class="k-sub">${esc(ev.category || ev.sport || '')}</div></div>
            </div>
            ${hasProbs ? `<div class="prob-bars">
              ${probs.home != null ? bar(homeLabel, probs.home, '') : ''}
              ${probs.draw != null ? bar('Pareggio', probs.draw, 'draw') : ''}
              ${probs.away != null ? bar(awayLabel, probs.away, 'away') : ''}
            </div>` : ''}
            ${analysis.notes?.length ? `<ul class="analysis-notes">${analysis.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
            <div class="analysis-source">${esc(analysis.source || 'Analisi automatica')}</div>
          </div>
        </div>`;
    })();

    $('#detailBody').innerHTML = `
      <div class="detail-meta">
        ${statusTag(ev.status)}
        ${ev.suspended ? '<span class="status-tag status-suspended">SOSPESO</span>' : ''}
        ${liveInfo}
        ${progress}
        <span><strong>Inizio/chiusura:</strong> ${start ? esc(fmtTime(start)) : 'da definire'}</span>
        <span><strong>Pool:</strong> ${fmtSats(ev.totalPool)}</span>
        <span><strong>Puntate:</strong> ${ev.betsCount}</span>
      </div>
      ${ev.description ? `<p class="detail-desc">${esc(ev.description)}</p>` : ''}
      ${ev.oddsKind === 'internal' ? `<p class="detail-desc muted">Quote interne del banco: nessuna quota esterna viene pagata. ${ev.oddsSource ? esc(ev.oddsSource) : ''}</p>` : (ev.oddsSource ? `<p class="detail-desc muted">Fonte quote: ${esc(ev.oddsSource)}</p>` : '')}
      ${analysisBox}
      <div class="detail-section" id="detailStats"><h3>Statistiche</h3><div class="muted">Caricamento...</div></div>
      <div class="detail-section">
        <div class="detail-section-head"><h3>Mercati</h3><span class="muted small">${markets.length} mercati disponibili</span></div>
        <div class="market-tabs">${tabs}</div>
        <div class="market-grid">${rows}</div>
        ${betPanel}
      </div>
      ${settle}
      <div class="detail-section"><h3>Puntate (${bets.length})</h3>${betRows}</div>
    `;

    const body = $('#detailBody');
    if (statsPrefetched && Array.isArray(statsPrefetched.items) && statsPrefetched.items.length) state.statsCache.set(ev.id, statsPrefetched);
    loadDetailStats(ev);
    body.querySelectorAll('[data-market-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.detailMarketKey = btn.getAttribute('data-market-tab');
        state.detailSelection = null;
        renderDetail(ev, bets, analysis, statsPrefetched);
      });
    });

    body.querySelectorAll('[data-detail-outcome]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        const selected = {
          eventId: ev.id,
          outcomeId: btn.getAttribute('data-detail-outcome'),
          label: btn.getAttribute('data-label'),
          odds: Number(btn.getAttribute('data-odds')),
          marketId: btn.getAttribute('data-market-id') || null,
          marketKey: btn.getAttribute('data-market-key'),
          marketName: btn.getAttribute('data-market-name'),
        };
        state.detailSelection = selected;
        renderDetail(ev, bets, analysis, statsPrefetched);
      });
    });

    async function placeDetailBet() {
      if (!state.user) { openAuth('login'); return; }
      const errEl = $('#detailBetError');
      const btn = $('#btnDetailBet');
      errEl.textContent = '';
      const stake = Number($('#detailStake').value);
      if (!Number.isFinite(stake) || stake <= 0) { errEl.textContent = 'Inserisci un importo valido (minimo 1 sat).'; return; }
      btn.disabled = true;
      try {
        const data = await api(`/api/events/${encodeURIComponent(ev.id)}/bets`, {
          method: 'POST',
          body: JSON.stringify({ outcomeId: sel.outcomeId, marketId: sel.marketId, stake }),
        });
        state.user.balance = data.balance;
        syncAuthUI();
        toast(`Puntata piazzata: ${fmtSats(stake)}.`);
        state.detailSelection = null;
        await openDetail(ev.id);
        await Promise.all([loadEvents(), loadMyBets(), loadMySlips(), loadLeaderboard()]);
      } catch (err) { errEl.textContent = err.message; }
      finally { btn.disabled = false; }
    }

    const addSlipBtn = $('#btnDetailAddSlip');
    if (addSlipBtn && selValid) {
      addSlipBtn.addEventListener('click', () => {
        const prev = state.slip.get(ev.id);
        if (prev && prev.outcomeId === sel.outcomeId) { toast('Selezione già nella schedina.'); return; }
        addToSlip(detailSlipData(ev, sel), ev);
        toast('Selezione aggiunta alla schedina.');
        renderDetail(ev, bets, analysis, statsPrefetched);
      });
      $('#btnDetailBet').addEventListener('click', placeDetailBet);
    }

    const btnSettle = $('#btnSettle');
    if (btnSettle) {
      btnSettle.addEventListener('click', async () => {
        const outcomeId = $('#settleOutcome').value;
        const errEl = $('#settleError');
        errEl.textContent = '';
        if (!outcomeId) { errEl.textContent = 'Seleziona l\'esito vincente.'; return; }
        if (!confirm('Confermi la liquidazione? L\'operazione non è reversibile.')) return;
        btnSettle.disabled = true;
        try {
          const data = await api(`/api/events/${encodeURIComponent(ev.id)}/settle`, {
            method: 'POST',
            body: JSON.stringify({ outcomeId, homeScore: $('#settleHome').value, awayScore: $('#settleAway').value }),
          });
          if (state.user) state.user.balance = data.balance;
          syncAuthUI();
          toast(`Liquidato. Vincitori: ${data.summary.winners}, pagato: ${fmtSats(data.summary.totalPaid)}.`);
          state.detailSelection = null;
          await openDetail(ev.id);
          await Promise.all([loadEvents(), loadMyBets(), loadMySlips(), loadLeaderboard()]);
        } catch (err) { errEl.textContent = err.message; }
        finally { btnSettle.disabled = false; }
      });
    }

    const btnCancel = $('#btnCancelEvent');
    if (btnCancel) {
      btnCancel.addEventListener('click', async () => {
        if (!confirm('Annullare l\'evento e rimborsare tutte le puntate?')) return;
        btnCancel.disabled = true;
        try {
          const data = await api(`/api/events/${encodeURIComponent(ev.id)}/cancel`, { method: 'POST' });
          if (state.user) state.user.balance = data.balance;
          syncAuthUI();
          toast(`Evento annullato. Rimborsate ${data.refunded} puntate.`);
          state.detailSelection = null;
          await openDetail(ev.id);
          await Promise.all([loadEvents(), loadMyBets(), loadMySlips(), loadLeaderboard()]);
        } catch (err) { toast(err.message, 'error'); }
        finally { btnCancel.disabled = false; }
      });
    }
  }

  // ---------- my bets / leaderboard ----------
  async function cashoutBet(id) {
    try {
      const res = await api(`/api/bets/${encodeURIComponent(id)}/cashout`, { method: 'POST' });
      state.user.balance = res.balance;
      syncAuthUI();
      toast(`Cash-out effettuato: +${fmtSats(res.bet.cashoutAmount)}`);
      await Promise.all([loadMyBets(), loadMySlips(), loadEvents()]);
    } catch (err) {
      toast(err.message || 'Cash-out non disponibile', 'error');
    }
  }

  async function loadDetailStats(ev) {
    const box = $('#detailStats');
    if (!box) return;
    const render = (stats) => {
      if (!stats || !Array.isArray(stats.items) || !stats.items.length) {
        box.innerHTML = '<h3>Statistiche</h3><div class="muted">Statistiche non disponibili per questo evento.</div>';
        return;
      }
      const home = ev.meta?.home || 'Casa';
      const away = ev.meta?.away || 'Ospite';
      box.innerHTML = `<h3>Statistiche</h3><div class="stats-table"><div class="stats-row stats-head"><span>${esc(home)}</span><span></span><span>${esc(away)}</span></div>${stats.items.map((it) => `<div class="stats-row"><span>${esc(it.home)}</span><span class="stats-label">${esc(it.label)}</span><span>${esc(it.away)}</span></div>`).join('')}</div><div class="muted small">Fonte: ${esc(stats.source || 'feed sportivo')}</div>`;
    };
    if (ev.stats && Array.isArray(ev.stats.items) && ev.stats.items.length) { render(ev.stats); return; }
    if (state.statsCache.has(ev.id)) { render(state.statsCache.get(ev.id)); return; }
    render(null);
    try {
      const data = await api(`/api/events/${encodeURIComponent(ev.id)}/stats`);
      state.statsCache.set(ev.id, data.stats || null);
      if (state.currentDetailId === ev.id) render(data.stats);
    } catch {
      state.statsCache.set(ev.id, null);
    }
  }

  function slipPill(status) {
    const labels = { pending: 'In attesa', won: 'Vinta', lost: 'Persa', refunded: 'Rimborsata' };
    return `<span class="pill pill-${esc(status)}">${labels[status] || esc(status)}</span>`;
  }

  async function loadMySlips() {
    const wrap = $('#mySlipsContainer');
    if (!wrap) return;
    if (!state.user) {
      wrap.innerHTML = `<div class="empty-state">Accedi per vedere le tue schedine.</div>`;
      return;
    }
    try {
      const data = await api('/api/my/slips');
      state.user.balance = data.balance;
      if (!data.slips.length) {
        wrap.innerHTML = `<div class="empty-state">Nessuna schedina salvata. Seleziona almeno due quote e clicca “Punta ora” per crearla.</div>`;
        return;
      }
      wrap.innerHTML = data.slips.map((slip) => {
        const legs = (slip.legs || []).map((l) => {
          const res = l.result === 'won'
            ? '<span class="leg-won">VINTA</span>'
            : (l.result === 'lost' ? '<span class="leg-lost">PERSA</span>'
              : (l.result === 'void' ? '<span class="leg-void">ANNULLATA</span>' : ''));
          return `<div class="slip-leg"><div class="slip-leg-main"><span class="slip-leg-event">${esc(l.eventTitle)}</span><span class="slip-leg-outcome">${esc(l.outcomeLabel)}</span></div><div class="slip-leg-side"><span>${fmt2(l.oddsAtPlacement)}</span>${res}</div></div>`;
        }).join('');
        const payout = slip.status === 'won' ? fmtSats(slip.payout) : fmtSats(slip.potentialPayout);
        const eff = slip.effectiveOdds && Math.abs(Number(slip.effectiveOdds) - Number(slip.combinedOdds)) > 0.01
          ? `<span class="muted small"> (eff. ${fmt2(slip.effectiveOdds)})</span>` : '';
        return `<div class="slip-card">
          <div class="slip-card-head"><div><strong>Schedina ${esc(String(slip.id).slice(-8))}</strong><div class="muted small">${esc(fmtTime(slip.createdAt))} · ${slip.legs.length} selezioni</div></div>${slipPill(slip.status)}</div>
          <div class="slip-legs">${legs}</div>
          <div class="slip-card-foot"><span>Puntata <strong>${fmtSats(slip.stake)}</strong></span><span>Quota <strong>${fmt2(slip.combinedOdds)}</strong>${eff}</span><span>${slip.status === 'won' ? 'Vincita' : 'Vincita pot.'} <strong>${payout}</strong></span></div>
          <div class="muted small">${slip.settledAt ? `Liquidata il ${esc(fmtTime(slip.settledAt))}` : 'Salvata: verrà liquidata automaticamente alla fine di tutti gli eventi.'}</div>
        </div>`;
      }).join('');
    } catch (err) {
      wrap.innerHTML = `<div class="empty-state">Errore: ${esc(err.message)}</div>`;
    }
  }

  async function loadMyBets() {
    const wrap = $('#myBetsContainer');
    if (!state.user) {
      wrap.innerHTML = `<div class="empty-state">Accedi per vedere le tue giocate.</div>`;
      return;
    }
    try {
      const data = await api('/api/my/bets');
      state.user.balance = data.balance;
      syncAuthUI();
      if (!data.bets.length) { wrap.innerHTML = `<div class="empty-state">Non hai ancora piazzato scommesse.</div>`; return; }
      wrap.innerHTML = `<div class="table-wrap">
        <table>
          <thead><tr><th>Evento</th><th>Esito</th><th>Puntata</th><th>Quota</th><th>Vincita pot.</th><th>Stato</th><th>Cash-out</th><th>Data</th></tr></thead>
          <tbody>${data.bets.map((b) => {
            const q = b.cashout?.available ? b.cashout : null;
            const coCell = b.status === 'cashed_out'
              ? `<span class="cashout-done">${fmtSats(b.cashoutAmount)}</span>`
              : (q ? `<button class="btn btn-cashout" data-cashout="${esc(b.id)}" title="Chiudi ora la giocata">${fmtSats(q.amount)}</button><div class="cashout-hint">quota ${fmt2(q.odds)} · stimato</div>` : `<span class="muted">—</span>`);
            return `<tr>
              <td>${esc(b.eventTitle)}${b.eventStatus === 'live' ? ' <span class="status-tag status-live">LIVE</span>' : ''}</td>
              <td>${esc(b.outcomeLabel)}</td>
              <td class="num">${fmt(b.stake)}</td>
              <td class="num">${fmt2(b.currentOdds || b.oddsAtPlacement)}${b.currentOdds && b.eventStatus === 'live' ? `<div class="cashout-hint">presa ${fmt2(b.oddsAtPlacement)}</div>` : ''}</td>
              <td class="num">${fmt2(b.potentialPayout)}</td>
              <td>${betPill(b.status)}</td>
              <td>${coCell}</td>
              <td class="muted">${esc(fmtTime(b.createdAt))}</td>
            </tr>`;
          }).join('')}</tbody>
        </table>
      </div>
      <p class="bets-note">Le quote sono generate dal nostro motore (7% pre-match, 9% live). Il cash-out è calcolato sul valore equo corrente meno spread.</p>`;
    } catch (err) {
      wrap.innerHTML = `<div class="empty-state">Errore: ${esc(err.message)}</div>`;
    }
  }

  async function loadLeaderboard() {
    const wrap = $('#leaderboardContainer');
    try {
      const data = await api('/api/leaderboard');
      if (!data.users.length) { wrap.innerHTML = `<div class="empty-state">Nessun giocatore registrato.</div>`; return; }
      wrap.innerHTML = `<div class="table-wrap">
        <table>
          <thead><tr><th>#</th><th>Giocatore</th><th>Saldo</th><th>Puntate</th><th>Vinte</th><th>Perse</th></tr></thead>
          <tbody>${data.users.map((u, i) => `<tr>
            <td class="muted num">${i + 1}</td>
            <td><strong>${esc(u.username)}</strong>${state.user && state.user.username === u.username ? ' <span class="muted">(tu)</span>' : ''}</td>
            <td class="num" style="color:#8eeab5;font-weight:800;">${fmt(u.balance)}</td>
            <td class="num">${u.bets}</td>
            <td class="num">${u.won}</td>
            <td class="num">${u.lost}</td>
          </tr>`).join('')}</tbody>
        </table>
      </div>`;
    } catch (err) {
      wrap.innerHTML = `<div class="empty-state">Errore: ${esc(err.message)}</div>`;
    }
  }

  // ---------- wallet ----------
  async function loadConfig() {
    try {
      const data = await api('/api/config');
      state.config = data;
      applyConfig();
    } catch {}
  }

  function applyConfig() {
    const ln = !!state.config?.lightning?.enabled;
    const provider = state.config?.lightning?.provider || '';
    $('#walletModeText').textContent = ln
      ? `Deposita e preleva sats reali (${provider || 'Lightning'}). Supporto Lightning + Bitcoin on-chain.`
      : 'Modalita demo: nessun provider Lightning configurato. Puoi aggiungere sats demo per testare il flusso.';
    $('#depositHelp').textContent = ln
      ? 'Deposita via Lightning (invoice) o Bitcoin on-chain (indirizzo).'
      : 'Server senza provider reale configurato: usa il deposito demo per testare.';
    $('#btnCreateDeposit').style.display = ln ? '' : 'none';
    const onchainBtn = $('#btnCreateOnchainDeposit');
    if (onchainBtn) onchainBtn.style.display = (ln && provider === 'coinos') ? '' : 'none';
    $('#btnDemoDeposit').style.display = ln ? 'none' : '';
    $('#slipNote').textContent = ln
      ? 'Puntate in sats (BTC reale).'
      : 'Modalita demo sats (configura un provider per BTC reale).';
  }

  async function openWallet() {
    if (!state.user) { openAuth('login'); return; }
    applyConfig();
    $('#depositError').textContent = '';
    $('#withdrawError').textContent = '';
    $('#depositResult').classList.add('hidden');
    $('#depositStatusText').textContent = '';
    $('#walletBalance').textContent = fmtSats(state.user.balance);
    openModal('walletModal');
    await loadWallet();
  }

  async function loadWallet() {
    if (!state.user) return;
    try {
      const data = await api('/api/wallet');
      state.user.balance = data.balance;
      if (data.bonus) { state.user.bonus = data.bonus; renderBonusPill(data.bonus); }
      syncAuthUI();
      $('#walletBalance').textContent = fmtSats(data.balance);
      const rows = [
        ...(data.deposits || []).map((d) => ({ ...d, kind: 'Deposito' })),
        ...(data.withdrawals || []).map((w) => ({ ...w, kind: 'Prelievo' })),
      ].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 15);
      if (!rows.length) {
        $('#walletHistory').innerHTML = '<div class="muted small">Nessun movimento.</div>';
        return;
      }
      $('#walletHistory').innerHTML = `<div class="table-wrap" style="padding:0;"><table>
        <thead><tr><th>Tipo</th><th>Importo</th><th>Stato</th><th>Fonte</th><th>Data</th></tr></thead>
        <tbody>${rows.map((r) => `<tr>
          <td>${esc(r.kind)}</td>
          <td class="num">${fmtSats(r.amountSats)}</td>
          <td>${esc(r.status)}</td>
          <td class="muted">${esc(r.provider || '-')}</td>
          <td class="muted">${esc(fmtTime(r.createdAt))}</td>
        </tr>`).join('')}</tbody></table></div>`;
    } catch (err) {
      $('#walletHistory').innerHTML = `<div class="form-error">${esc(err.message)}</div>`;
    }
  }

  async function createDeposit() {
    if (!state.user) { openAuth('login'); return; }
    const amount = Math.round(Number($('#depositAmount').value));
    const errEl = $('#depositError');
    errEl.textContent = '';
    if (!Number.isFinite(amount) || amount < 1) { errEl.textContent = 'Minimo 1 sat.'; return; }
    const btn = $('#btnCreateDeposit');
    btn.disabled = true;
    try {
      const data = await api('/api/wallet/deposit/create', { method: 'POST', body: JSON.stringify({ amountSats: amount }) });
      state.currentDepositHash = data.deposit.paymentHash;
      $('#depositResultLabel').textContent = 'Invoice Lightning (BOLT11)';
      $('#depositInvoice').value = data.deposit.paymentRequest || '';
      $('#depositStatusText').textContent = 'Invoice Lightning creata. Paga dal tuo wallet, poi clicca "Ho pagato, verifica".';
      $('#depositResult').classList.remove('hidden');
      await loadWallet();
    } catch (err) {
      errEl.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  async function createOnchainDeposit() {
    if (!state.user) { openAuth('login'); return; }
    const errEl = $('#depositError');
    errEl.textContent = '';
    const btn = $('#btnCreateOnchainDeposit');
    btn.disabled = true;
    try {
      const data = await api('/api/wallet/deposit/create-onchain', { method: 'POST', body: JSON.stringify({}) });
      state.currentDepositHash = data.deposit.paymentHash;
      $('#depositResultLabel').textContent = 'Indirizzo Bitcoin (on-chain)';
      $('#depositInvoice').value = data.deposit.address || data.deposit.paymentHash || '';
      $('#depositStatusText').textContent = 'Indirizzo Bitcoin generato. Invia BTC on-chain a questo indirizzo, poi clicca "Ho pagato, verifica" (accredito dopo ricezione/conferme).';
      $('#depositResult').classList.remove('hidden');
      await loadWallet();
    } catch (err) {
      errEl.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  async function checkDeposit() {
    if (!state.currentDepositHash) { $('#depositStatusText').textContent = 'Nessuna invoice da verificare.'; return; }
    const btn = $('#btnCheckDeposit');
    btn.disabled = true;
    try {
      const data = await api('/api/wallet/deposit/check', { method: 'POST', body: JSON.stringify({ paymentHash: state.currentDepositHash }) });
      state.user.balance = data.balance;
      if (data.bonus) { state.user.bonus = data.bonus; renderBonusPill(data.bonus); }
      syncAuthUI();
      $('#walletBalance').textContent = fmtSats(data.balance);
      if (data.credited) {
        $('#depositStatusText').textContent = `Pagamento ricevuto! Accreditati ${fmtSats(data.creditedAmount || 0)}. Saldo aggiornato.`;
      } else {
        const extra = (data.receivedSats != null) ? ` (ricevuti: ${fmtSats(data.receivedSats)})` : '';
        $('#depositStatusText').textContent = 'Pagamento non ancora ricevuto.' + extra;
      }
      await loadWallet();
    } catch (err) {
      $('#depositStatusText').textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  async function demoDeposit() {
    if (!state.user) { openAuth('login'); return; }
    const amount = Math.round(Number($('#depositAmount').value));
    const errEl = $('#depositError');
    errEl.textContent = '';
    if (!Number.isFinite(amount) || amount < 1) { errEl.textContent = 'Minimo 1 sat.'; return; }
    const btn = $('#btnDemoDeposit');
    btn.disabled = true;
    try {
      const data = await api('/api/wallet/deposit/demo', { method: 'POST', body: JSON.stringify({ amountSats: amount }) });
      state.user.balance = data.balance;
      if (data.bonus) { state.user.bonus = data.bonus; renderBonusPill(data.bonus); }
      syncAuthUI();
      $('#walletBalance').textContent = fmtSats(data.balance);
      toast(`Deposito demo: +${fmtSats(amount)}.`);
      await loadWallet();
    } catch (err) {
      errEl.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  async function withdraw() {
    if (!state.user) { openAuth('login'); return; }
    const dest = $('#withdrawInvoice').value.trim();
    const amountSats = Math.round(Number($('#withdrawAmount').value || 0));
    const errEl = $('#withdrawError');
    errEl.textContent = '';
    if (!dest) { errEl.textContent = 'Incolla una invoice BOLT11 o un indirizzo Bitcoin.'; return; }
    const btn = $('#btnWithdraw');
    btn.disabled = true;
    try {
      const payload = { bolt11: dest };
      if (amountSats > 0) payload.amountSats = amountSats;
      const data = await api('/api/wallet/withdraw', { method: 'POST', body: JSON.stringify(payload) });
      state.user.balance = data.balance;
      if (data.bonus) { state.user.bonus = data.bonus; renderBonusPill(data.bonus); }
      syncAuthUI();
      $('#walletBalance').textContent = fmtSats(data.balance);
      $('#withdrawInvoice').value = '';
      $('#withdrawAmount').value = '';
      toast(`Prelievo inviato: ${fmtSats(data.withdrawal.amountSats)}.`);
      await loadWallet();
    } catch (err) {
      errEl.textContent = err.message;
      await loadWallet();
    } finally {
      btn.disabled = false;
    }
  }

  // ---------- views / wiring ----------
  function setView(view) {
    state.view = view;
    $$('.nav-link').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + view));
    if (view === 'mine') { loadMyBets(); loadMySlips(); loadLeaderboard(); }
    if (view === 'live') loadEvents();
  }

  function wire() {
    $('#btnShowLogin').addEventListener('click', () => openAuth('login'));
    $('#btnShowRegister').addEventListener('click', () => openAuth('register'));
    $('#btnLogout').addEventListener('click', logout);
    $('#authForm').addEventListener('submit', submitAuth);
    $('#authSwitchBtn').addEventListener('click', () => {
      state.authMode = state.authMode === 'login' ? 'register' : 'login';
      const isLogin = state.authMode === 'login';
      $('#authTitle').textContent = isLogin ? 'Accedi' : 'Crea un conto';
      $('#authSubtitle').textContent = isLogin ? 'Accedi al tuo conto TokenBet.' : 'Registrati con username e password, poi deposita BTC via Lightning.';
      $('#authSubmit').textContent = isLogin ? 'Accedi' : 'Registrati';
    const refField = $('#authReferralField'); if (refField) refField.classList.toggle('hidden', isLogin);
      $('#authSwitchText').textContent = isLogin ? 'Non hai un conto?' : 'Hai già un conto?';
      $('#authSwitchBtn').textContent = isLogin ? 'Registrati' : 'Accedi';
      $('#authError').textContent = '';
    });

    $$('.nav-link').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
    $('#brandHome').addEventListener('click', () => setView('sport'));

    $('#btnSync').addEventListener('click', syncReal);
    $('#btnWallet').addEventListener('click', openWallet);
    const bp = $('#bonusPill');
    if (bp) bp.addEventListener('click', () => openBonusModal());
    const wb = $('#welcomeBanner');
    if (wb) {
      if (localStorage.getItem('tb_welcome_dismissed') === '1') wb.classList.add('hidden');
      const wc = $('#welcomeClose');
      if (wc) wc.addEventListener('click', () => {
        wb.classList.add('hidden');
        localStorage.setItem('tb_welcome_dismissed', '1');
      });
      const wcta = $('#welcomeCta');
      if (wcta) wcta.addEventListener('click', () => {
        if (state.user) openBonusModal();
        else openAuth('register');
      });
    }
    $('#btnCreateDeposit').addEventListener('click', createDeposit);
    const onchainBtn = $('#btnCreateOnchainDeposit');
    if (onchainBtn) onchainBtn.addEventListener('click', createOnchainDeposit);
    $('#btnCheckDeposit').addEventListener('click', checkDeposit);
    $('#btnDemoDeposit').addEventListener('click', demoDeposit);
    $('#btnWithdraw').addEventListener('click', withdraw);
    const myBetsWrap = $('#myBetsContainer');
    if (myBetsWrap) myBetsWrap.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-cashout]');
      if (!btn) return;
      e.preventDefault();
      cashoutBet(btn.dataset.cashout);
    });
    $('#btnCopyInvoice').addEventListener('click', async () => {
      const v = $('#depositInvoice').value;
      if (!v) return;
      try { await navigator.clipboard.writeText(v); toast('Copiato.'); } catch { toast('Copia non riuscita.', 'error'); }
    });

    $$('[data-filter-sport]').forEach((b) => {
      b.addEventListener('click', () => {
        state.sport = b.getAttribute('data-filter-sport');
        state.league = null;
        $$('[data-filter-sport]').forEach((x) => x.classList.toggle('active', x === b));
        renderLeagues();
        setView('sport');
        loadEvents();
      });
    });

    let searchTimer;
    $('#searchInput').addEventListener('input', (e) => {
      state.query = e.target.value.trim();
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => { setView('sport'); loadEvents(); }, 250);
    });
    $('#statusFilter').addEventListener('change', (e) => {
      state.status = e.target.value;
      setView('sport');
      loadEvents();
    });
    const sortFilter = $('#sortFilter');
    if (sortFilter) sortFilter.addEventListener('change', (e) => { state.sort = e.target.value; setView('sport'); loadEvents(); });
    const whenFilter = $('#whenFilter');
    if (whenFilter) whenFilter.addEventListener('change', (e) => { state.when = e.target.value; setView('sport'); loadEvents(); });

    $('#stakeInput').addEventListener('input', updateSlipTotals);
    $('#btnPlaceBet').addEventListener('click', placeBet);

    document.addEventListener('click', (e) => {
      const close = e.target.getAttribute && e.target.getAttribute('data-close');
      if (close) closeModal(close);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') ['authModal','eventModal','detailModal','walletModal','bonusModal'].forEach(closeModal);
    });
  }

  let pollTimer = null;
  async function refreshLive() {
    try {
      await Promise.all([loadEvents(), loadFeatured()]);
      if (state.user) {
        const me = await api('/api/me').catch(() => null);
        if (me?.user) { state.user = me.user; syncAuthUI(); }
      }
      if (state.view === 'mine') { await loadMyBets(); await loadMySlips(); await loadLeaderboard(); }
    } catch {
      // silent
    }
  }

  function startPolling() {
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshLive(); });
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(refreshLive, 10000);
  }

  async function init() {
    wire();
    await Promise.all([loadConfig(), loadMe()]);
    await Promise.all([loadLeagues(), loadEvents(), loadFeatured(), loadMyBets(), loadMySlips(), loadLeaderboard()]);

    // auto-sync real events on first run
    const hasReal = state.events.some((e) => e.source === 'real');
    if (state.user) await loadBonus();
    if (!hasReal) await syncReal();

    startPolling();
  }

  init().catch((err) => {
    console.error('init error', err);
    const c = document.querySelector('#eventsContainer');
    if (c) c.innerHTML = '<div class="empty-state">Errore init: ' + (err && err.message || err) + '</div>';
  });
})();
