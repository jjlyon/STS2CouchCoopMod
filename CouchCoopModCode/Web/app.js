let ws;
let state = null;
let selectedCard = null;
let selectedCardInstance = null;
let selectedPotion = null;
let lastStateType = null;
let session = null;
let lobby = null;
let lobbyNotice = '';
let resumePending = false;
let qrOverlay = null;
let selectedPlayerCount = Number(localStorage.getItem('couch_player_count') || 2);
let selectedSeed = localStorage.getItem('couch_run_seed') || '';
let selectedCharacterId = localStorage.getItem('couch_character_id') || 'Ironclad';
let autoReturnedGameOver = false;
let renderTimer = null;
let pendingRender = false;
let deferRenderUntil = 0;
const renderedMarkup = new WeakMap();
let referenceView = null;
let referenceCard = null;
let deckSort = 'default';
let referenceZoom = 1;
let potionDetail = null;
let combatGesture = null;
let submittedCard = null;

const COMBAT_TYPES = ['monster', 'elite', 'boss'];
const TARGET_ENEMY_TYPES = ['anyenemy', 'any_enemy', 'single_enemy'];
const DEFAULT_CHARACTERS = [
    { id: 'Ironclad', name: 'Ironclad' },
    { id: 'Silent', name: 'Silent' },
    { id: 'Defect', name: 'Defect' },
    { id: 'Necrobinder', name: 'Necrobinder' },
    { id: 'Regent', name: 'Regent' }
];

function connect() {
    ws = new WebSocket(`ws://${location.host}/ws`);
    ws.onopen = () => {
        document.getElementById('connecting').style.display = 'none';
        document.getElementById('game').style.display = 'flex';
        setConnectionLabel('');
        setActionNotice('');
        const name = localStorage.getItem('couch_player_name') || defaultPlayerName();
        const savedSessionId = localStorage.getItem('couch_session_id');
        if (savedSessionId)
            ws.send(JSON.stringify({ type: 'rejoin', session_id: savedSessionId }));
        else
            ws.send(JSON.stringify({ type: 'join', name, character_id: selectedCharacterId }));
    };
    ws.onclose = () => {
        cancelCombatGesture();
        submittedCard = null;
        resumePending = false;
        qrOverlay = null;
        renderQrOverlayButton();
        if (state) {
            setConnectionLabel('Reconnecting...');
        } else {
            document.getElementById('connecting').style.display = '';
            document.getElementById('connecting').querySelector('p').textContent = 'Reconnecting...';
            document.getElementById('game').style.display = 'none';
        }
        setTimeout(connect, 2000);
    };
    ws.onerror = () => ws.close();
    ws.onmessage = (e) => {
        try {
            const message = JSON.parse(e.data);
            if (message.type === 'qr_overlay') {
                if (Number.isInteger(message.revision) && typeof message.visible === 'boolean'
                    && (!qrOverlay || message.revision > qrOverlay.revision)) {
                    qrOverlay = message;
                    renderQrOverlayButton();
                }
                return;
            }
            if (message.type === 'session') {
                session = message;
                localStorage.setItem('couch_session_id', session.session_id);
                if (session.name && !isEditingElement('player-name'))
                    localStorage.setItem('couch_player_name', session.name);
                if (session.character_id) {
                    selectedCharacterId = session.character_id;
                    localStorage.setItem('couch_character_id', selectedCharacterId);
                }
                lobbyNotice = '';
                scheduleRender();
                return;
            }
            if (message.type === 'lobby') {
                lobby = message;
                syncPlayerCountFromLobby();
                scheduleRender();
                return;
            }
            if (message.type === 'notice') {
                if (message.command === 'resume_couch') resumePending = false;
                lobbyNotice = message.message || '';
                setConnectionLabel(lobbyNotice);
                scheduleRender();
                return;
            }
            if (message.type === 'error') {
                if (message.command === 'resume_couch') resumePending = false;
                lobbyNotice = message.message || 'Error';
                setConnectionLabel(message.message || 'Error');
                scheduleRender();
                return;
            }
            if (message.type === 'action_result') {
                if (message.request_id !== `phone-${nextActionRequest}`) return;
                const ok = message.transport_ok && message.result?.status === 'ok';
                if (!ok && submittedCard?.requestId === message.request_id) {
                    submittedCard = null;
                    scheduleRender();
                }
                if (message.transport_ok && message.result?.status === 'error'
                    && cardRewardSubmission?.requestId === message.request_id) {
                    cardRewardSubmission = null;
                    scheduleRender();
                }
                setActionNotice(ok ? (message.result?.target_player_name ? message.result.message : '') : message.result?.error || message.result?.message || 'Action did not complete. Check the current state before trying again.');
                return;
            }

            const nextState = message.type === 'state' ? message.state : message;
            if (lastStateType !== null && nextState?.state_type !== lastStateType)
                clearTransientSelection();
            state = nextState;
            if (cardRewardSubmission && state?.card_reward?.choice_id !== cardRewardSubmission.choiceId)
                cardRewardSubmission = null;
            lastStateType = state?.state_type;
            if (state?.state_type !== 'game_over')
                autoReturnedGameOver = false;
            scheduleRender();
        } catch { /* ignore non-json */ }
    };
}

let renderedChoiceId = null;
let nextActionRequest = 0;
let cardRewardSubmission = null;

function renderQrOverlayButton() {
    const button = document.getElementById('qr-overlay-button');
    button.disabled = qrOverlay === null;
    button.textContent = qrOverlay?.visible ? 'Hide QR on TV' : 'Show QR on TV';
}

function requestQrOverlay() {
    if (qrOverlay && ws?.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ type: 'set_qr_overlay', visible: !qrOverlay.visible }));
}

function send(action) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    deferRenderUntil = Math.max(deferRenderUntil, Date.now() + 350);
    if (action.type)
        ws.send(JSON.stringify(action));
    else {
        setActionNotice('');
        ws.send(JSON.stringify({ type: 'action', request_id: `phone-${++nextActionRequest}`, ...(renderedChoiceId == null ? {} : { choice_id: renderedChoiceId }), ...action }));
    }
}

document.addEventListener('pointerdown', () => {
    deferRenderUntil = Math.max(deferRenderUntil, Date.now() + 350);
}, true);

function scheduleRender() {
    pendingRender = true;
    if (renderTimer !== null) return;
    renderTimer = setTimeout(flushScheduledRender, 60);
}

function flushScheduledRender() {
    renderTimer = null;
    if (!pendingRender) return;

    const now = Date.now();
    if (shouldDeferRender(now)) {
        const waitMs = Math.max(80, Math.min(250, deferRenderUntil - now + 20));
        renderTimer = setTimeout(flushScheduledRender, waitMs);
        return;
    }

    pendingRender = false;
    render();
}

function shouldDeferRender(now) {
    if (combatGesture) return true;
    if (now < deferRenderUntil) return true;
    const active = document.activeElement;
    return active?.matches?.('input, textarea, select');
}

function isEditingElement(id) {
    return document.activeElement?.id === id;
}

function inputValueOr(id, fallback) {
    const input = document.getElementById(id);
    return input ? input.value : fallback;
}

function setConnectionLabel(text) {
    const bar = document.getElementById('status-bar');
    bar.dataset.connection = text || '';
}

function setActionNotice(text) {
    document.getElementById('action-notice').textContent = text;
}

function clearTransientSelection() {
    cancelCombatGesture();
    selectedCard = null;
    selectedCardInstance = null;
    selectedPotion = null;
}

function escapeHtml(value) {
    return cleanText(value)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

function attr(value) {
    return String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

function cleanText(value) {
    return String(value ?? '')
        .replace(/\[[^\]]*_energy_icon\.png\]/gi, 'E')
        .replace(/\[[^\]]*\.png\]/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function renderDescription(value) {
    const text = String(value ?? '').replace(/\[img(?:=[^\]]*)?\][^\[]*\/([^/\[]+\.png)\[\/img\]/gi, '[$1]');
    return text.split(/(\[[a-z_]+_energy_icon\.png\]|\[star_icon\.png\])/gi).map((token, i) => {
        if (i % 2 === 0) return attr(token.replace(/\[[^\]]+\]/g, ''));
        if (token.toLowerCase() === '[star_icon.png]') return resourceArt('ui', 'star', 'Star');
        const color = token.slice(1, -'_energy_icon.png]'.length).toLowerCase();
        return resourceArt('energy-inline', energyColor(color), 'Energy');
    }).join('');
}

function energyColor(color) {
    return ['ironclad', 'silent', 'regent', 'necrobinder', 'defect', 'fool', 'watcher'].includes(color) ? color : 'colorless';
}

function resourceArt(group, key, label) {
    return `<img class="resource-icon" src="/art/${group}/${key}" alt="${label}" title="${label}" draggable="false">`;
}

function titleCase(value) {
    return String(value || 'unknown')
        .replaceAll('_', ' ')
        .replace(/\b\w/g, c => c.toUpperCase());
}

function defaultPlayerName() {
    return `Player ${Math.floor(Math.random() * 90) + 10}`;
}

function isCombatState() {
    return COMBAT_TYPES.includes(state?.state_type);
}

// --- Rendering ---

function render() {
    renderedChoiceId = null;
    if (!session || !state || shouldShowCouchLobby()) {
        setMarkup('run-nav', '');
        closeReference();
        renderCouchLobby();
        return;
    }
    if (!state) return;
    document.getElementById('game').dataset.scene = state.state_type;
    document.getElementById('game').classList.toggle('combat-scene', isCombatState());
    const prompt = state[state.state_type];
    if (prompt?.remote_choice) renderedChoiceId = prompt.choice_id;
    renderStatusBar();

    if (COMBAT_TYPES.includes(state.state_type))
        renderCombat();
    else if (state.state_type === 'map')
        renderMap();
    else if (state.state_type === 'event')
        renderEvent();
    else if (state.state_type === 'rest_site')
        renderRestSite();
    else if (state.state_type === 'rewards')
        renderRewards();
    else if (state.state_type === 'card_reward')
        renderCardReward();
    else if (state.state_type === 'card_results')
        renderCardResults();
    else if (state.state_type === 'shop')
        renderShop(state.shop || {}, 'Shop');
    else if (state.state_type === 'fake_merchant')
        renderFakeMerchant();
    else if (state.state_type === 'hand_select')
        renderHandSelect();
    else if (state.state_type === 'card_select')
        renderCardSelect();
    else if (state.state_type === 'bundle_select')
        renderBundleSelect();
    else if (state.state_type === 'relic_select')
        renderRelicSelect();
    else if (state.state_type === 'player_select')
        renderPlayerSelect();
    else if (state.state_type === 'crystal_sphere')
        renderCrystalSphere();
    else if (state.state_type === 'treasure')
        renderTreasure();
    else if (state.state_type === 'menu')
        renderMenu();
    else if (state.state_type === 'game_over')
        renderGameOver();
    else if (state.state_type === 'overlay')
        renderOverlay();
    else
        renderGeneric();
    renderRunNav();
    if (referenceView) renderReference();
}

function shouldShowCouchLobby() {
    if (!session) return true;
    if (state?.state_type === 'menu')
        return lobby?.couch_initialized === true;
    if (state?.state_type === 'couch_lobby') return true;
    if (session.player_slot === null || session.player_slot === undefined) return true;
    return false;
}

function canShowCouchResume() {
    return session?.is_host === true && session?.role !== 'spectator'
        && lobby?.couch_initialized === true && lobby.host_session_id === session.session_id
        && state?.state_type === 'menu' && state?.menu_screen === 'main';
}

function renderCouchLobby() {
    const game = document.getElementById('game');
    if (game.style.display === 'none') return;
    game.dataset.scene = 'lobby';
    game.classList.remove('combat-scene');
    renderStatusBar();
    const slots = getVisibleLobbySlots();
    const currentSlot = session?.player_slot;
    const savedPlayerName = session?.name || localStorage.getItem('couch_player_name') || defaultPlayerName();
    const playerName = inputValueOr('player-name', savedPlayerName);
    selectedSeed = inputValueOr('run-seed', selectedSeed).slice(0, 32);
    const hasSlot = currentSlot !== null && currentSlot !== undefined;
    const slotLabel = hasSlot ? `Player ${Number(currentSlot) + 1}${session?.is_host ? ' / Host' : ''}` : 'No slot';
    const canStart = slots.filter(s => s.claimed).length > 0 || hasSlot;
    const isHost = session?.is_host === true;
    const characters = getLobbyCharacters();
    const selectedCharacter = characters.find(c => c.id === selectedCharacterId && !c.locked)
        || characters.find(c => !c.locked)
        || characters[0];
    selectedCharacterId = selectedCharacter?.id || selectedCharacterId;
    setMarkup('content', `
        <section class="couch-lobby">
            <div class="screen-title">Couch Co-op Lobby</div>
            <div class="lobby-card">
                <label class="field-label" for="player-name">Name</label>
                <div class="name-row">
                    <input id="player-name" class="text-input" maxlength="24" value="${attr(playerName)}" autocomplete="off">
                    <button class="icon-btn" title="Save name" onclick="savePlayerName()">Save</button>
                </div>
                <div class="lobby-status">
                    <span>${escapeHtml(slotLabel)}</span>
                    <span>${escapeHtml(selectedCharacter?.name || selectedCharacterId)}</span>
                </div>
            </div>
            ${lobbyNotice ? `<div class="notice">${escapeHtml(lobbyNotice)}</div>` : ''}
            <div class="character-pick-row" role="group" aria-label="Character">
                ${characters.map(c => `
                    <button class="character-pick ${selectedCharacterId === c.id ? 'active' : ''} ${c.locked ? 'locked' : ''}"
                        ${c.locked ? 'disabled' : ''}
                        onclick="selectLobbyCharacter('${attr(c.id)}')">
                        ${art('character', c.id, 'character-art')}
                        <strong>${escapeHtml(c.name || c.id)}</strong>
                        <span>${escapeHtml(characterSubtitle(c))}</span>
                    </button>
                `).join('')}
            </div>
            <div class="player-count-row" role="group" aria-label="Player count">
                ${[2, 3, 4].map(count => `
                    <button class="seg-btn ${selectedPlayerCount === count ? 'active' : ''}" ${isHost ? '' : 'disabled'} onclick="setPlayerCount(${count})">${count}P</button>
                `).join('')}
            </div>
            ${isHost ? `
                <div class="lobby-card">
                    <label class="field-label" for="run-seed">Seed</label>
                    <input id="run-seed" class="text-input" maxlength="32" value="${attr(selectedSeed)}" autocomplete="off" placeholder="Random" oninput="selectedSeed=this.value">
                </div>
            ` : ''}
            <div class="slot-grid">
                ${slots.map(s => `
                    <button class="slot-card ${s.claimed ? 'claimed' : ''} ${hasSlot && Number(currentSlot) === Number(s.slot) ? 'mine' : ''}"
                        ${s.claimed && (!hasSlot || Number(currentSlot) !== Number(s.slot)) ? 'disabled' : ''}
                        onclick="claimSlot(${Number(s.slot)})">
                        <strong>Player ${Number(s.slot) + 1}</strong>
                        <span>${slotSubtitle(s, hasSlot, currentSlot)}</span>
                        ${s.character_id ? `<em>${escapeHtml(characterName(s.character_id))}</em>` : ''}
                    </button>
                `).join('')}
            </div>
            ${canShowCouchResume() ? `<button class="btn start-run" ${resumePending ? 'disabled' : ''} onclick="resumeCouchSession()">${resumePending ? 'Resuming…' : 'Resume Couch Session'}</button>` : ''}
            <button class="btn start-run" ${canStart && isHost && !resumePending ? '' : 'disabled'} onclick="startCouchRun()">Start Local Run</button>
            ${lobby?.players?.length ? `
                <div class="phone-list">
                    ${lobby.players.map(p => `
                        <div class="phone-row">
                            <span>${escapeHtml(p.name || 'Player')}</span>
                            <span>${escapeHtml(phoneRoleLabel(p))}${p.character_id ? ` / ${escapeHtml(characterName(p.character_id))}` : ''}</span>
                        </div>
                    `).join('')}
                </div>
            ` : ''}
        </section>
    `);
    setActionBar();
}

function getVisibleLobbySlots() {
    const known = lobby?.slots || [];
    const bySlot = new Map(known.map(s => [Number(s.slot), s]));
    const count = normalizedPlayerCount(lobby?.player_count ?? selectedPlayerCount);
    return Array.from({ length: count }, (_, slot) => bySlot.get(slot) || { slot, claimed: false });
}

function normalizedPlayerCount(count) {
    return Math.max(2, Math.min(4, Number(count) || 2));
}

function syncPlayerCountFromLobby() {
    if (lobby?.couch_initialized !== true) return;

    const lobbyPlayerCount = normalizedPlayerCount(lobby?.player_count);
    if (selectedPlayerCount === lobbyPlayerCount) return;

    selectedPlayerCount = lobbyPlayerCount;
    localStorage.setItem('couch_player_count', String(selectedPlayerCount));
}

function slotSubtitle(slot, hasSlot, currentSlot) {
    if (hasSlot && Number(currentSlot) === Number(slot.slot)) return 'Claimed by you';
    if (slot.claimed) return escapeHtml(slot.name || 'Claimed');
    return 'Open';
}

function getLobbyCharacters() {
    const byId = new Map(DEFAULT_CHARACTERS.map(c => [c.id, c]));
    for (const character of state?.characters || []) {
        if (!character?.id) continue;
        byId.set(character.id, {
            ...byId.get(character.id),
            ...character,
            name: character.name || byId.get(character.id)?.name || character.id
        });
    }
    return [...byId.values()];
}

function characterName(characterId) {
    return getLobbyCharacters().find(c => c.id === characterId)?.name || titleCase(characterId);
}

function characterSubtitle(character) {
    if (character.locked) return 'Locked';
    const parts = [];
    if (character.hp !== undefined) parts.push(`${character.hp} HP`);
    if (character.energy !== undefined) parts.push(`${character.energy} energy`);
    return parts.join(' / ') || 'Ready';
}

function phoneRoleLabel(player) {
    if (player.role === 'spectator') return 'Spectator';
    if (player.player_slot !== null && player.player_slot !== undefined) return `Player ${Number(player.player_slot) + 1}`;
    return 'Unclaimed';
}

function savePlayerName() {
    const input = document.getElementById('player-name');
    const name = (input?.value ?? session?.name ?? localStorage.getItem('couch_player_name') ?? '').trim().slice(0, 24) || defaultPlayerName();
    localStorage.setItem('couch_player_name', name);
    send({ type: 'join', name, character_id: selectedCharacterId });
}

function selectLobbyCharacter(characterId) {
    selectedCharacterId = characterId;
    localStorage.setItem('couch_character_id', selectedCharacterId);
    send({ type: 'join', name: localStorage.getItem('couch_player_name') || defaultPlayerName(), character_id: selectedCharacterId });
    if (session?.player_slot !== null && session?.player_slot !== undefined)
        send({ type: 'claim_slot', slot: Number(session.player_slot), character_id: selectedCharacterId });
    renderCouchLobby();
}

function setPlayerCount(count) {
    selectedPlayerCount = normalizedPlayerCount(count);
    localStorage.setItem('couch_player_count', String(selectedPlayerCount));
    if (session?.is_host === true && lobby?.couch_initialized === true)
        send({ type: 'init_couch', player_count: selectedPlayerCount });
    renderCouchLobby();
}

function saveRunSeed() {
    const input = document.getElementById('run-seed');
    selectedSeed = (input?.value || '').trim().slice(0, 32);
    if (selectedSeed)
        localStorage.setItem('couch_run_seed', selectedSeed);
    else
        localStorage.removeItem('couch_run_seed');
    return selectedSeed;
}

function initCouchSession() {
    savePlayerName();
    saveRunSeed();
    send({ type: 'init_couch', player_count: selectedPlayerCount });
}

function claimSlot(slot) {
    savePlayerName();
    send({ type: 'claim_slot', slot, character_id: selectedCharacterId });
}

function resumeCouchSession() {
    if (!canShowCouchResume() || resumePending || ws?.readyState !== WebSocket.OPEN) return;
    resumePending = true;
    lobbyNotice = '';
    send({ type: 'resume_couch' });
    renderCouchLobby();
}

function startCouchRun() {
    savePlayerName();
    const seed = saveRunSeed();
    const message = { type: 'start_couch', player_count: selectedPlayerCount };
    message.characters = getVisibleLobbySlots().map(s => s.character_id || (session?.player_slot === s.slot ? selectedCharacterId : ''));
    if (seed)
        message.seed = seed;
    send(message);
}

// Art is decorative: existing labels, state and control bindings stand on their own.
function art(group, id, cssClass = 'ui-art') {
    const key = String(id ?? '').toLowerCase();
    if (!/^[a-z0-9_]+(?:-[a-z0-9_]+)*$/.test(key)) return '';
    return `<img class="phone-art ${cssClass}" src="/art/${group}/${key}" alt="" decoding="async" draggable="false">`;
}

document.addEventListener('error', event => {
    if (event.target instanceof HTMLImageElement && event.target.classList.contains('phone-art')) {
        if (event.target.classList.contains('card-portrait') && !event.target.src.endsWith('/placeholder')) {
            event.target.src = '/art/card/placeholder';
        } else {
            event.target.remove();
        }
    }
}, true);

document.addEventListener('load', event => {
    if (event.target instanceof HTMLImageElement && event.target.classList.contains('map-art'))
        event.target.classList.add('loaded');
}, true);

function renderStatusBar() {
    const p = state?.player;
    const bar = document.getElementById('status-bar');
    const connection = bar.dataset.connection ? `<span class="conn">${escapeHtml(bar.dataset.connection)}</span>` : '';

    if (!p) {
        bar.innerHTML = `
            <span class="screen-chip">${escapeHtml(titleCase(state?.menu_screen || state?.state_type || 'Lobby'))}</span>
            ${session?.player_slot !== undefined && session?.player_slot !== null ? `<span class="floor">P${Number(session.player_slot) + 1}</span>` : ''}
            ${connection}
        `;
        return;
    }

    const energy = p.energy !== undefined ? `<span class="energy">${resourceArt('energy-inline', energyColor(p.energy_color), 'Energy')}${escapeHtml(p.energy)}/${escapeHtml(p.max_energy)}</span>` : '';
    const stars = p.stars !== undefined ? `<span class="stars">${art('ui', 'star')}${escapeHtml(p.stars)} stars</span>` : '';
    const block = p.block ? `<span class="block">${escapeHtml(p.block)} BLK</span>` : '';
    bar.innerHTML = `
        ${p.name ? `<span class="status-player-name">${escapeHtml(p.name)}</span>` : ''}
        <span class="hp">${art('ui', 'heart')}${escapeHtml(p.hp)}/${escapeHtml(p.max_hp)} HP</span>
        ${energy}
        ${stars}
        ${block}
        <span class="gold">${art('ui', 'gold')}${escapeHtml(p.gold)}g</span>
        ${connection}
        ${session?.player_slot !== undefined && session?.player_slot !== null ? `<span>P${Number(session.player_slot) + 1}</span>` : ''}
        <span class="floor">${art('ui', 'floor')}F${escapeHtml(state.run?.floor || '?')}</span>
    `;
}

function setMainContent(markup, includePanels = true) {
    const panels = includePanels ? renderPlayerPanels() : '';
    return setMarkup('content', `${panels}${markup}`);
}

function setActionBar(markup = '') {
    setMarkup('action-bar', markup);
}

function setMarkup(id, markup) {
    const element = document.getElementById(id);
    if (renderedMarkup.get(element) === markup) return false;
    element.innerHTML = markup;
    renderedMarkup.set(element, markup);
    return true;
}

function renderPlayerPanels() {
    if (!state.player) return '';
    const potions = state.player.potions || [];
    const targeting = potions.find(p => p.slot === selectedPotion);
    return `<section class="potion-belt" aria-label="Potion slots">${renderPotionSlots(potions)}</section>
        ${!isCombatState() && targeting ? `${renderPlayerTargets(targeting)}<button class="mini-btn" onclick="cancelTargeting()">Cancel targeting</button>` : ''}`;
}

function renderPotionSlots(potions) {
    return Array.from({ length: state.player?.max_potion_slots ?? potions.length }, (_, i) => {
        const potion = potions.find(p => p.slot === i);
        return potion ? `<button class="mini-btn potion-quick" aria-label="${attr(potion.name)}" title="${attr(potion.name)}" onclick="openReference('potions', ${i})">${art('potion', potion.id)}<span>${escapeHtml(potion.name)}</span></button>`
            : '<span class="potion-quick empty-slot" title="Empty potion slot">Empty</span>';
    }).join('');
}

const PILE_LABELS = { deck: 'Deck', draw_pile: 'Draw', discard_pile: 'Discard', exhaust_pile: 'Exhaust' };

function renderRunNav() {
    const p = state?.player;
    if (!p || ['menu', 'game_over'].includes(state.state_type)) {
        setMarkup('run-nav', '');
        closeReference();
        return;
    }
    setMarkup('run-nav', `
        <button class="mini-btn" onclick="openReference('deck')">${art('ui', 'deck')} Deck ${p.deck_count ?? ''}</button>
        <button class="mini-btn" onclick="openReference('relics')">Relics ${p.relics?.length ?? 0}</button>
        <button class="mini-btn" onclick="openReference('potions')">Potions ${p.potions?.length ?? 0}/${p.max_potion_slots ?? 0}</button>
        <button class="mini-btn" onclick="openReference('map')" ${state.reference_map?.nodes?.length ? '' : 'disabled'}>Map</button>`);
}

function openReference(view, slot = null) {
    const dialog = document.getElementById('reference-dialog');
    const changed = referenceView !== view;
    referenceView = view;
    referenceCard = null;
    potionDetail = slot;
    dialog.classList.toggle('potion-sheet', view === 'potions');
    if (!dialog.open) dialog.showModal();
    renderReference();
    if (changed) document.getElementById('reference-body').scrollTop = 0;
    if (view === 'map' && changed) recenterReferenceMap();
}

function closeReference() {
    referenceView = null;
    referenceCard = null;
    potionDetail = null;
    const dialog = document.getElementById('reference-dialog');
    if (dialog.open) {
        dialog.close();
        setMarkup('reference-tabs', '');
        setMarkup('reference-body', '');
    }
}

document.getElementById('reference-dialog').addEventListener('cancel', event => {
    event.preventDefault();
    if (referenceCard !== null) inspectReferenceCard(null);
    else closeReference();
});

function inspectReferenceCard(index) {
    const body = document.getElementById('reference-body');
    if (index !== null) body.dataset.listScroll = body.scrollTop;
    referenceCard = index;
    renderReference();
    body.scrollTop = index === null ? Number(body.dataset.listScroll || 0) : 0;
    if (index !== null) document.getElementById('close-card-inspect')?.focus({ preventScroll: true });
}

function recenterReferenceMap() {
    const body = document.getElementById('reference-body');
    const point = body.querySelector('.map-cell.current');
    body.scrollTop = point ? point.offsetTop - body.clientHeight * .65 : body.scrollHeight;
    body.scrollLeft = (body.scrollWidth - body.clientWidth) / 2;
}

function zoomReferenceMap(delta) {
    referenceZoom = Math.min(2, Math.max(1, referenceZoom + delta));
    renderReference();
    recenterReferenceMap();
}

function renderReference() {
    const p = state?.player;
    if (!p) return closeReference();
    if (Object.hasOwn(PILE_LABELS, referenceView) && referenceView !== 'deck' && !Array.isArray(p[referenceView])) {
        referenceView = 'deck';
        referenceCard = null;
    }
    let tabs = '';
    let body = '';
    let title = PILE_LABELS[referenceView] || titleCase(referenceView);
    if (Object.hasOwn(PILE_LABELS, referenceView)) {
        tabs = Object.entries(PILE_LABELS).filter(([key]) => key === 'deck' || Array.isArray(p[key]))
            .map(([key, label]) => `<button class="mini-btn" aria-pressed="${referenceView === key}" onclick="openReference('${key}')">${label} ${p[key + '_count'] ?? 0}</button>`).join('');
        const cards = [...(p[referenceView] || [])];
        if (deckSort !== 'default') cards.sort((a, b) => deckSort === 'cost' ? (Number(a.cost) || 0) - (Number(b.cost) || 0) : String(a[deckSort] ?? '').localeCompare(String(b[deckSort] ?? '')));
        if (referenceCard !== null && cards[referenceCard]) {
            body = `<button class="mini-btn" id="close-card-inspect" onclick="inspectReferenceCard(null)">‹ All cards</button><div class="reference-card-inspect">${renderCard(cards[referenceCard], -1, { forcePlayable: true })}</div>`;
        } else {
            body = `<label class="reference-sort">Sort <select onchange="deckSort=this.value; this.blur(); renderReference()">${['default', 'name', 'cost', 'type', 'rarity'].map(key => `<option ${deckSort === key ? 'selected' : ''} value="${key}">${titleCase(key)}</option>`).join('')}</select></label>
                ${cards.length ? `<div class="reference-cards">${cards.map((card, i) => `<button class="inspect-card" onclick="inspectReferenceCard(${i})" aria-label="Inspect ${attr(card.name)}">${renderCard(card, -1, { forcePlayable: true })}</button>`).join('')}</div>` : '<p class="subtle-line">No cards.</p>'}`;
        }
    } else if (referenceView === 'relics') {
        const relics = p.relics || [];
        body = relics.length ? `<div class="reference-relics">${relics.map(r => `<article><strong>${art('relic', r.id)}${escapeHtml(r.name)}${r.counter != null ? ` · ${escapeHtml(r.counter)}` : ''}</strong><p>${renderDescription(r.description)}</p></article>`).join('')}</div>` : '<p>No relics.</p>';
    } else if (referenceView === 'potions') {
        const potions = p.potions || [];
        const potion = potions.find(q => q.slot === potionDetail) || (potionDetail === null ? potions[0] : null);
        tabs = renderPotionSlots(potions);
        if (potion) {
            title = potion.name;
            body = `<p class="potion-description">${art('potion', potion.id)}${renderDescription(potion.description)}</p>
                ${potion.use_block_reason ? `<p class="subtle-line">${escapeHtml(potion.use_block_reason)}</p>` : ''}
                <div class="mini-actions"><button class="btn" ${potion.can_use === false || renderedChoiceId != null ? 'disabled' : ''} onclick="usePotion(${Number(potion.slot)})">${potion.targets_shopkeeper ? 'Throw at Shopkeeper' : 'Use'}</button>
                <button class="mini-btn danger" ${renderedChoiceId != null ? 'disabled' : ''} onclick="discardPotion(${Number(potion.slot)})">Discard</button></div>`;
        } else body = '<p>Empty potion slot.</p>';
    } else if (referenceView === 'map') {
        const map = state.reference_map || {};
        tabs = `<button class="mini-btn" onclick="recenterReferenceMap()">Recenter</button><button class="mini-btn" aria-label="Zoom out" onclick="zoomReferenceMap(-.25)">−</button><button class="mini-btn" aria-label="Zoom in" onclick="zoomReferenceMap(.25)">+</button>`;
        const bosses = (map.bosses || []).map(b => b.name).filter(Boolean).join(' / ');
        body = `${bosses ? `<p class="subtle-line reference-boss">Boss: ${escapeHtml(bosses)}</p>` : ''}<div class="reference-map-board" style="--map-zoom:${referenceZoom}">${renderMapBoard(map.nodes || [], map.next_options || [], new Map(), map, true)}</div>`;
    }
    setMarkup('reference-title', escapeHtml(title));
    setMarkup('reference-tabs', tabs);
    setMarkup('reference-body', body);
}

// --- Combat ---

function renderCombat() {
    const enemies = state.battle?.enemies || state.enemies || [];
    const hand = state.player?.hand || [];
    if (selectedCard !== null && (hand[selectedCard]?.card_instance_id !== selectedCardInstance || !hand[selectedCard]?.can_play)) {
        selectedCard = null;
        selectedCardInstance = null;
    }
    const targeting = selectedPotion !== null ? state.player?.potions?.find(p => p.slot === selectedPotion) : hand[selectedCard];
    const playerMode = requiresPlayerTarget(targeting);
    const playZone = selectedCard !== null && targeting && !playerMode && !requiresEnemyTarget(targeting);
    const playerPowers = renderPowers(state.player?.status);

    const changed = setMainContent(`
        ${playerPowers ? `<div class="player-powers" aria-label="Your status effects">${playerPowers}</div>` : ''}
        <div class="battlefield">
            <div class="target-row" aria-label="${playerMode ? 'Player targets' : 'Enemies'}">
                ${playerMode ? renderPlayerTargets(targeting, true) : enemies.map(e => renderEnemy(e, targeting)).join('')}
            </div>
            <div class="combat-play-area">
                ${playZone ? `<button class="btn combat-drop-zone" onclick="playSelectedUntargetedCard()">Play ${escapeHtml(targeting.name)}</button>` : targeting ? `<div class="target-banner">Choose ${playerMode ? 'a player' : 'an enemy'} for ${escapeHtml(targeting.name)}</div>` : ''}
                ${selectedCard !== null && !combatGesture ? `<div class="tap-preview">${renderCard(targeting, -1, {forcePlayable: true})}</div>` : ''}
            </div>
        </div>
        <div class="combat-hand" aria-label="Hand" style="--hand-count:${Math.max(1, hand.length)}">
            ${hand.map((c, i) => renderCard(c, i, { combatHand: true })).join('') || '<span class="subtle-line">Empty hand</span>'}
        </div>
    `);

    const isReady = state.player?.is_ready_to_end_turn === true;
    const canEnd = state.player?.can_end_turn !== false;
    setActionBar(`
        <div class="combat-pile-shortcuts">${Object.entries(PILE_LABELS).filter(([key]) => key !== 'deck' && Array.isArray(state.player?.[key])).map(([key, label]) => `<button class="mini-btn" onclick="openReference('${key}')">${label} ${state.player[key + '_count']}</button>`).join('')}</div>
        ${selectedCard !== null || selectedPotion !== null ? `<button class="btn cancel" onclick="cancelTargeting()">Cancel</button>` : ''}
        <button class="btn end-turn" ${canEnd || isReady ? '' : 'disabled'} onclick="${isReady ? 'undoEndTurn()' : 'endTurn()'}">${isReady ? 'Undo End Turn' : 'End Turn'}</button>
    `);

    if (!changed) return;
    const content = document.getElementById('content');
    if (!combatGesture) content.scrollTop = 0;
}

function renderEnemy(e, targeting) {
    const hpPct = e.max_hp ? Math.max(0, Math.min(100, Math.round((e.hp / e.max_hp) * 100))) : 0;
    const intents = (e.intents || []).map(renderIntent).join('');
    const powers = renderPowers(e.powers || e.status);
    const monsterId = e.monster_id || String(e.entity_id ?? '').replace(/_\d+$/, '');
    const targetId = e.entity_id || e.combat_id;
    const targetable = requiresEnemyTarget(targeting) && e.hp > 0 && e.is_hittable !== false
        && (!targeting.target_previews || Object.hasOwn(targeting.target_previews, `combat_${e.combat_id}`));

    return `
        <button type="button" class="enemy ${targetable ? 'targetable' : ''}" data-enemy-target="${attr(targetId)}" ${targetable ? 'onclick="targetCreature(this.dataset.enemyTarget, false)"' : 'aria-disabled="true"'}>
            <div class="enemy-name">${escapeHtml(e.name)}</div>
            ${intents ? `<div class="enemy-intents">${intents}</div>` : ''}
            ${art('enemy', monsterId, 'enemy-portrait')}
            <div class="hp-bar"><div class="hp-fill" style="width:${hpPct}%"></div></div>
            <div class="enemy-stats">
                <span>${escapeHtml(e.hp)}/${escapeHtml(e.max_hp)}</span>
                ${e.block ? `<span class="block">${art('ui', 'block')}${escapeHtml(e.block)} BLK</span>` : ''}
            </div>
            ${powers ? `<div class="enemy-powers">${powers}</div>` : ''}
        </button>
    `;
}

function renderIntent(intent) {
    const type = String(intent.type || 'unknown').toLowerCase();
    let icon = type;
    if (type === 'attack') {
        const match = String(intent.label ?? '').match(/^(\d+)(?:\s*[x×]\s*(\d+))?/i);
        const damage = match ? Number(match[1]) * Number(match[2] || 1) : 0;
        icon = `attack-${damage >= 40 ? 5 : damage >= 20 ? 4 : damage >= 10 ? 3 : damage >= 5 ? 2 : 1}`;
    } else if (type === 'deathblow') icon = 'attack-5';
    else if (type === 'debuffstrong') icon = 'debuff';
    else if (type === 'block') icon = 'defend';
    return `<span class="intent intent-${attr(type)}" title="${attr(intent.title || intent.type)}">${type === 'hidden' ? '' : art('intent', icon)}${escapeHtml(intent.label || intent.type)}</span>`;
}

function renderPowers(powers) {
    return (powers || []).map(p => `<span class="status-effect">${art('power', p.id)}${escapeHtml(p.name)} ${escapeHtml(p.amount || '')}</span>`).join('');
}

function renderCard(c, index, options = {}) {
    const selected = selectedCard === index ? 'selected' : '';
    const playable = options.forcePlayable || c.can_play ? 'playable' : 'unplayable';
    const typeClass = String(c.type || '').toLowerCase();

    const tag = options.combatHand ? 'button' : 'div';
    return `<${tag} class="card ${selected} ${playable} ${attr(typeClass)}" ${cardFrameStyle(c)} data-index="${index}" data-instance-id="${attr(c.card_instance_id)}" ${options.combatHand ? `type="button" aria-label="${attr(c.name)}" onclick="if (event.detail === 0) selectCard(${index}, state.player?.hand?.[${index}])"` : ''}>
        ${renderCardFace(c)}
        <div class="card-desc">${renderDescription(c.description)}</div>
    </${tag}>`;
}

function cardFrameStyle(card) {
    const type = String(card.type || '').toLowerCase();
    const shape = ['attack', 'power', 'quest'].includes(type) ? type : 'skill';
    const colors = { colorless: '#696773', red: '#973e41', green: '#427452', blue: '#416b9b', pink: '#975676',
        orange: '#aa6639', yellow: '#93773b', curse: '#53465e', quest: '#856448' };
    const key = String(card.frame_palette || '').replace(/^card_frame_/, '');
    const palette = Object.hasOwn(colors, key) ? key : 'colorless';
    const rarityKey = String(card.rarity || '').toLowerCase();
    const rarity = ['uncommon', 'rare', 'curse', 'status', 'event', 'quest', 'ancient'].includes(rarityKey) ? rarityKey : 'common';
    const trim = shape === 'quest' ? 'skill' : shape;
    const frame = rarity === 'ancient' ? 'ancient' : `${shape}/${palette}`;
    // Keep in sync with the CSS fallbacks. Old URLs may still cache cropped images.
    const artRevision = '?v=2';
    const border = rarity === 'ancient' ? 'none' : `url('/art/portrait-border/${trim}/${rarity}${artRevision}')`;
    return `data-rarity="${rarity}" style="--frame:url('/art/frame/${frame}${artRevision}');--frame-color:${colors[palette]};--card-banner:url('/art/card-banner/${rarity}${artRevision}');--portrait-border:${border}"`;
}

function renderCardFace(c) {
    const upgraded = c.is_upgraded ? ' upgraded' : '';
    return `<div class="card-face">
        <div class="card-heading">
            <div class="card-name${upgraded}">${escapeHtml(c.name)}</div>
        </div>
        ${c.show_energy_cost !== false ? `<div class="card-cost energy-cost">${resourceArt('energy', energyColor(c.energy_color), 'Energy')}${escapeHtml(c.cost ?? '?')}</div>` : ''}
        ${c.star_cost != null ? `<div class="card-cost star-cost">${resourceArt('ui', 'star-cost', 'Stars')}${escapeHtml(c.star_cost)}</div>` : ''}
        <div class="card-artwork">${art('card', c.id || 'placeholder', 'card-portrait')}</div>
    </div>`;
}

function selectCard(index, card) {
    if (!card || !card.can_play || !isCombatState()) return;

    selectedPotion = null;
    if (selectedCard === index && selectedCardInstance === card.card_instance_id) {
        deselectCard();
        return;
    }

    selectedCard = index;
    selectedCardInstance = card.card_instance_id;
    renderCombat();
}

function requiresEnemyTarget(item) {
    const targetType = String(item?.target_type || '').toLowerCase();
    return TARGET_ENEMY_TYPES.includes(targetType);
}

function requiresPlayerTarget(item) {
    const type = String(item?.target_type || '').replaceAll('_', '').toLowerCase();
    return type === 'anyally' || type === 'anyplayer';
}

function renderPlayerTargets(item, combat = false) {
    if (!requiresPlayerTarget(item)) return '';
    const players = (state.player_targets || []).filter(p => canTargetPlayer(item, p));
    const buttons = players.map(p => `
        <button class="${combat ? 'enemy targetable player-target' : 'btn choice'}" data-player-target="${attr(p.entity_id)}" onclick="targetCreature(this.dataset.playerTarget, true)">
            <div class="enemy-name">${escapeHtml(p.name || p.character)}${p.is_self ? ' (you)' : ''}</div>
            ${art('character', p.character_id, 'player-target-art')}
            <div class="enemy-stats">${escapeHtml(p.character)} · ${escapeHtml(`${p.hp}/${p.max_hp} HP`)}${p.block ? ` · ${escapeHtml(p.block)} BLK` : ''}</div>
        </button>`).join('') || '<span class="subtle-line">No eligible players.</span>';
    return combat ? buttons : `<div class="choices">${buttons}</div>`;
}

function canTargetPlayer(item, player) {
    const otherOnly = String(item.target_type).replaceAll('_', '').toLowerCase() === 'anyally';
    return player.hp > 0 && (!otherOnly || !player.is_self)
        && (!item.target_previews || Object.hasOwn(item.target_previews, player.entity_id));
}

function validCombatDrop(item, drop) {
    if (!drop) return false;
    if (drop.zone) return !requiresEnemyTarget(item) && !requiresPlayerTarget(item);
    if (drop.isPlayer) return requiresPlayerTarget(item)
        && (state.player_targets || []).some(p => String(p.entity_id) === drop.targetId && canTargetPlayer(item, p));
    return requiresEnemyTarget(item) && (state.battle?.enemies || state.enemies || []).some(e =>
        String(e.entity_id || e.combat_id) === drop.targetId && e.hp > 0 && e.is_hittable !== false
        && (!item.target_previews || Object.hasOwn(item.target_previews, `combat_${e.combat_id}`)));
}

const combatContent = document.getElementById('content');
combatContent.addEventListener('pointerdown', event => {
    const element = event.target.closest('.combat-hand .card');
    if (!element || !event.isPrimary || event.button !== 0 || combatGesture || !isCombatState()) return;
    const index = Number(element.dataset.index);
    const card = state.player?.hand?.[index];
    if (!card || String(card.card_instance_id) !== element.dataset.instanceId) return;
    event.preventDefault();
    const preview = document.createElement('div');
    preview.className = 'drag-preview';
    preview.setAttribute('aria-hidden', 'true');
    document.body.append(preview);
    combatGesture = { pointer: event.pointerId, x: event.clientX, y: event.clientY, index, instance: card.card_instance_id, preview, dragging: false };
    combatContent.setPointerCapture(event.pointerId);
    updateCombatGesture(event);
});
combatContent.addEventListener('pointermove', updateCombatGesture);
combatContent.addEventListener('pointerup', event => {
    const g = combatGesture;
    if (!g || g.pointer !== event.pointerId) return;
    const card = state.player?.hand?.[g.index];
    const drop = g.dragging && card?.card_instance_id === g.instance && card.can_play ? combatDropAt(event) : null;
    const valid = drop && validCombatDrop(card, drop);
    cancelCombatGesture(g.dragging && !valid);
    if (valid) {
        selectedCard = g.index;
        selectedCardInstance = g.instance;
        playCard(g.index, drop.targetId);
    } else if (!g.dragging && card?.card_instance_id === g.instance && card.can_play) {
        selectCard(g.index, card);
    } else if (isCombatState()) {
        clearTransientSelection();
        renderCombat();
    }
    scheduleRender();
});
for (const type of ['pointercancel', 'lostpointercapture']) {
    combatContent.addEventListener(type, event => {
        if (combatGesture?.pointer === event.pointerId) cancelHandInteraction();
    });
}
window.addEventListener('blur', cancelHandInteraction);

function cancelHandInteraction() {
    if (!combatGesture) return;
    clearTransientSelection();
    scheduleRender();
}

function cancelCombatGesture(returnToHand = false) {
    const g = combatGesture;
    if (!g) return;
    combatGesture = null;
    combatContent.querySelector('.drop-hover')?.classList.remove('drop-hover');
    combatContent.querySelector('.drag-origin')?.classList.remove('drag-origin');
    if (combatContent.hasPointerCapture(g.pointer)) combatContent.releasePointerCapture(g.pointer);
    const origin = combatContent.querySelector(`.combat-hand .card[data-index="${g.index}"]`)?.getBoundingClientRect();
    if (returnToHand && origin && !window.matchMedia('(prefers-reduced-motion: reduce)').matches && g.preview.animate) {
        const from = g.preview.getBoundingClientRect();
        const animation = g.preview.animate([{opacity: 1}, {opacity: 0, transform: `translate(${origin.left - from.left}px, ${origin.top - from.top}px) scale(.48)`}], {duration: 170, easing: 'ease-out'});
        animation.onfinish = () => g.preview.remove();
        animation.oncancel = () => g.preview.remove();
    } else g.preview.remove();
}

function combatDropAt(event) {
    const tile = document.elementFromPoint(event.clientX, event.clientY)?.closest('.target-row [data-enemy-target], .target-row [data-player-target], .combat-drop-zone');
    if (!tile) return null;
    const { playerTarget, enemyTarget } = tile.dataset;
    return { tile, targetId: playerTarget ?? enemyTarget, isPlayer: playerTarget !== undefined, zone: tile.classList.contains('combat-drop-zone') };
}

function updateCombatGesture(event) {
    const g = combatGesture;
    if (!g || g.pointer !== event.pointerId) return;
    const hand = state.player?.hand || [];
    if (!g.dragging && g.y - event.clientY < 18) {
        const tile = document.elementFromPoint(event.clientX, event.clientY)?.closest('.combat-hand .card');
        if (tile && hand[tile.dataset.index] && tile.dataset.instanceId === String(hand[tile.dataset.index].card_instance_id)) {
            g.index = Number(tile.dataset.index);
            g.instance = hand[g.index].card_instance_id;
        }
    }
    const card = hand[g.index];
    if (card?.card_instance_id !== g.instance) return cancelHandInteraction();
    if (!g.dragging && card.can_play && g.y - event.clientY >= 18) {
        g.dragging = true;
        selectedPotion = null;
        selectedCard = g.index;
        selectedCardInstance = g.instance;
        renderCombat();
    }
    combatContent.querySelector('.drag-origin')?.classList.remove('drag-origin');
    const originTile = combatContent.querySelector(`.combat-hand .card[data-index="${g.index}"]`);
    originTile?.classList.add('drag-origin');
    combatContent.querySelector('.drop-hover')?.classList.remove('drop-hover');
    const drop = g.dragging ? combatDropAt(event) : null;
    const over = validCombatDrop(card, drop) ? drop : null;
    over?.tile.classList.add('drop-hover');
    const player = over?.isPlayer ? state.player_targets?.find(p => p.entity_id === over.targetId) : null;
    const enemy = over && !over.isPlayer && !over.zone ? (state.battle?.enemies || state.enemies || []).find(e => String(e.entity_id || e.combat_id) === over.targetId) : null;
    const description = card.target_previews?.[player?.entity_id ?? `combat_${enemy?.combat_id}`] ?? card.description;
    const label = player?.name || player?.character || enemy?.name;
    const markup = `${label ? `<strong class="drag-target-label">${escapeHtml(label)}</strong>` : ''}${renderCard({ ...card, description }, -1, {forcePlayable: true})}`;
    if (g.markup !== markup) {
        g.markup = markup;
        g.preview.innerHTML = markup;
    }
    const width = g.preview.offsetWidth;
    const height = g.preview.offsetHeight;
    const clampX = x => Math.max(6, Math.min(window.innerWidth - width - 6, x));
    const x = g.dragging ? clampX(event.clientX < window.innerWidth / 2 ? event.clientX + 22 : event.clientX - width - 22) : clampX(event.clientX - width / 2);
    const y = g.dragging ? event.clientY + 20 : (originTile?.getBoundingClientRect().top ?? g.y) - height - 8;
    g.preview.style.left = `${x}px`;
    g.preview.style.top = `${Math.max(6, Math.min(window.innerHeight - height - 8, y))}px`;
}

function deselectCard() {
    selectedCard = null;
    selectedCardInstance = null;
    renderCombat();
}

function cancelTargeting() {
    clearTransientSelection();
    render();
}

function targetCreature(targetId, isPlayer) {
    const item = selectedPotion !== null ? state.player?.potions?.find(p => p.slot === selectedPotion) : state.player?.hand?.[selectedCard];
    if (!(isPlayer ? requiresPlayerTarget(item) : requiresEnemyTarget(item))) return;
    if (!validCombatDrop(item, { targetId, isPlayer })) return;
    if (selectedPotion !== null) {
        send({ action: 'use_potion', slot: selectedPotion, target: String(targetId) });
        selectedPotion = null;
        render();
        return;
    }
    if (selectedCard === null) return;
    playCard(selectedCard, targetId);
}

function playCard(cardIndex, targetId) {
    const card = state.player?.hand?.[cardIndex];
    if (!isCombatState() || !card?.can_play || card.card_instance_id !== selectedCardInstance || ws?.readyState !== WebSocket.OPEN) return;
    if (submittedCard?.instance === selectedCardInstance && Date.now() < submittedCard.until) return;
    const action = { action: 'play_card', card_index: cardIndex, card_instance_id: selectedCardInstance };
    if (targetId !== null && targetId !== undefined)
        action.target = String(targetId);
    send(action);
    submittedCard = { instance: selectedCardInstance, requestId: `phone-${nextActionRequest}`, until: Date.now() + 2500 };
    selectedCard = null;
    selectedCardInstance = null;
    renderCombat();
}

function playSelectedUntargetedCard() {
    const card = state.player?.hand?.[selectedCard];
    if (card && validCombatDrop(card, { zone: true })) playCard(selectedCard, null);
}

function endTurn() {
    send({ action: 'end_turn' });
}

function undoEndTurn() {
    send({ action: 'undo_end_turn' });
}

function usePotion(slot) {
    const potion = (state.player?.potions || []).find(p => p.slot === slot);
    if (!potion || potion.can_use === false || renderedChoiceId != null) return;
    closeReference();
    selectedCard = null;
    selectedCardInstance = null;
    if (requiresPlayerTarget(potion) || (requiresEnemyTarget(potion) && isCombatState())) {
        selectedPotion = slot;
        render();
        return;
    }
    send({ action: 'use_potion', slot });
}

function discardPotion(slot) {
    const potion = (state.player?.potions || []).find(p => p.slot === slot);
    if (!potion) return;
    if (confirm(`Discard ${potion.name}?`)) {
        closeReference();
        send({ action: 'discard_potion', slot });
    }
}

// --- Map ---

function renderMap() {
    const map = state.map || {};
    const travelable = map.next_options || [];
    const votesByPoint = new Map();
    for (const vote of map.votes || []) {
        if (vote.voted !== true || !Number.isInteger(vote.vote_col) || !Number.isInteger(vote.vote_row)) continue;
        const key = `${vote.vote_col},${vote.vote_row}`;
        if (!votesByPoint.has(key)) votesByPoint.set(key, []);
        votesByPoint.get(key).push(vote);
    }
    const bossNames = (map.bosses || []).map(b => b.name).filter(Boolean).join(' / ');
    const nodes = map.nodes || [];

    setMainContent(`
        <div class="screen-title">Choose Your Path</div>
        ${bossNames ? `<div class="subtle-line">Boss: ${escapeHtml(bossNames)}</div>` : ''}
        ${renderMapBoard(nodes, travelable, votesByPoint)}
        <div class="choices">
            ${travelable.map((node, i) => `
                <button class="btn choice" onclick="chooseMapNode(${Number(node.index ?? i)})">
                    <span class="choice-icon">${mapIcon(node.type)}</span>
                    <span>${escapeHtml(titleCase(node.type))}</span>
                    ${node.leads_to?.length ? `<span class="lookahead">${escapeHtml(node.leads_to.map(n => titleCase(n.type)).join(' / '))}</span>` : ''}
                    ${renderVoteBadges(votesByPoint.get(`${node.col},${node.row}`))}
                </button>
            `).join('')}
        </div>
    `);
    setActionBar('');
}

function renderMapBoard(nodes, travelable, votesByPoint, map = state.map, readOnly = false) {
    if (!nodes.length) return '';
    const travelKeyToIndex = new Map(travelable.map((n, i) => [`${n.col},${n.row}`, n.index ?? i]));
    const visitedKeys = (map?.visited || []).map(n => `${n.col},${n.row}`);
    const visited = new Set(visitedKeys);
    const nextVisited = new Map(visitedKeys.slice(0, -1).map((key, i) => [key, visitedKeys[i + 1]]));
    const points = new Map();
    for (const node of nodes) {
        const { col, row } = node;
        if (Number.isSafeInteger(row) && Number.isSafeInteger(col)) points.set(`${col},${row}`, { ...node });
    }
    const ordered = [...points.values()].sort((a, b) => b.row - a.row || a.col - b.col);
    if (!ordered.length) return '';
    const maxRow = ordered[0].row;
    const minRow = ordered.at(-1).row;
    const maxCol = Math.max(1, ...ordered.map(node => node.col));
    const width = 360;
    const inset = 34;
    const rowSpacing = 54;
    const height = (maxRow - minRow) * rowSpacing + inset * 2;
    for (const node of ordered) {
        // Keep the original lanes and floors, but give each ink stamp a stable offset.
        const jitterX = ((node.col * 13 + node.row * 19) % 23) - 11;
        const jitterY = ((node.col * 11 + node.row * 17) % 19) - 9;
        node.x = inset + node.col / maxCol * (width - inset * 2) + jitterX;
        node.y = inset + (maxRow - node.row) * rowSpacing + jitterY;
    }

    const paths = [];
    for (const node of ordered) {
        const key = `${node.col},${node.row}`;
        for (const [col, row] of node.children || []) {
            const childKey = `${col},${row}`;
            const child = points.get(childKey);
            if (!child) continue;
            const midY = (node.y + child.y) / 2;
            const gap = Math.sign(child.y - node.y) * 10;
            const routeClass = nextVisited.get(key) === childKey ? 'traversed'
                : visitedKeys.at(-1) === key && travelKeyToIndex.has(childKey) ? 'available' : '';
            paths.push(`<path class="map-link ${routeClass}" d="M ${node.x} ${node.y + gap} C ${node.x} ${midY}, ${child.x} ${midY}, ${child.x} ${child.y - gap}"/>`);
        }
    }
    return `
        <div class="map-board" style="aspect-ratio:${width}/${height}">
            <svg class="map-links" viewBox="0 0 ${width} ${height}" aria-hidden="true">${paths.join('')}</svg>
            ${ordered.map(node => {
                const key = `${node.col},${node.row}`;
                const index = travelKeyToIndex.get(key);
                const selectable = index !== undefined;
                const label = node.name || titleCase(node.type);
                const votes = selectable ? votesByPoint.get(key) : null;
                const voters = votes?.filter(isSlotVote).map(vote => lobby?.slots?.find(s => s.slot === vote.slot)?.name || `Player ${vote.slot + 1}`);
                const cap = ['ancient', 'boss'].includes(String(node.type).toLowerCase()) ? ' map-cap' : '';
                const tag = readOnly ? 'div' : 'button';
                return `<${tag} class="map-cell${cap}${selectable ? ' travelable' : ''}${visited.has(key) ? ' visited' : ''}${visitedKeys.at(-1) === key ? ' current' : ''}"
                    style="left:${node.x / width * 100}%;top:${node.y / height * 100}%"
                    ${readOnly ? 'role="img"' : selectable ? `onclick="chooseMapNode(${Number(index)})"` : 'disabled'}
                    title="${attr(label)}" aria-label="${attr(voters?.length ? `${label}; votes: ${voters.join(', ')}` : label)}">
                    ${mapIcon(node.type)}
                    ${renderVoteBadges(votes)}
                </${tag}>`;
            }).join('')}
        </div>
    `;
}

function mapIcon(type) {
    const icons = {
        monster: ['monster', 'M'], elite: ['elite', 'E'], boss: ['elite', 'B'],
        restsite: ['rest', 'R'], rest_site: ['rest', 'R'], shop: ['shop', '$'], event: ['unknown', '?'],
        treasure: ['chest', 'T'], ancient: ['ancient', 'A'], unknown: ['unknown', '?']
    };
    const [id, label] = icons[String(type || '').toLowerCase()] || icons.unknown;
    return `${art('map', id, 'map-art')}<span class="map-fallback">${label}</span>`;
}

function chooseMapNode(index) {
    send({ action: 'choose_map_node', index });
}

function isSlotVote(vote) {
    return Number.isInteger(vote.slot) && vote.slot >= 0 && vote.slot < 4;
}

function renderVoteBadges(votes) {
    const voters = (votes || []).filter(isSlotVote).sort((a, b) => a.slot - b.slot);
    if (!voters.length) return '';
    return `<span class="vote-badges">${voters.map(vote => {
        const mine = vote.slot === session?.player_slot;
        const name = lobby?.slots?.find(slot => slot.slot === vote.slot)?.name;
        const label = `Player ${vote.slot + 1}${name ? `: ${name}` : ''}${mine ? ' (you)' : ''}`;
        return `<span class="vote-badge vote-player-${vote.slot + 1}${mine ? ' mine' : ''}" title="${attr(label)}">${art('character', vote.character_id, 'vote-art')}<span>P${vote.slot + 1}</span></span>`;
    }).join('')}</span>`;
}

// --- Events ---

function renderEvent() {
    const evt = state.event || {};
    const options = evt.options || [];
    const hasPrivateChoice = !evt.is_shared && (evt.is_choice_submitted ?? options.some(o => o.was_chosen && !o.is_proceed));
    const body = evt.body && !String(evt.body).includes('.pages.DONE.description')
        ? evt.body
        : (evt.can_proceed ? 'Done. Waiting to continue.' : '');

    setMainContent(`
        <div class="screen-title">${escapeHtml(evt.event_name || 'Event')}</div>
        ${art('event', evt.event_id, 'event-art')}
        <div class="event-body">${escapeHtml(body)}</div>
        ${evt.waiting_for_all_players ? `<div class="notice">Waiting for the other players.</div>` : ''}
        ${evt.is_resolving ? '<div class="notice">Resolving your choice…</div>' :
            hasPrivateChoice && !evt.can_proceed && !options.some(o => o.is_proceed) ? '<div class="notice">Choice submitted. Waiting for the event to finish.</div>' : ''}
        <div class="choices">
            ${options.map(o => {
                const disabled = o.is_locked || (o.is_proceed ? evt.waiting_for_all_players : evt.is_resolving || hasPrivateChoice);
                return `
                <button class="btn choice event-choice ${disabled ? 'disabled' : ''}"
                    ${disabled ? 'disabled' : ''}
                    onclick="chooseEventOption(${Number(o.index)}, ${Number.isSafeInteger(evt.event_page_id) ? evt.event_page_id : 'null'})">
                    <span>${escapeHtml(o.title || o.description || `Option ${o.index}`)}</span>
                    ${o.title && o.description ? `<span class="choice-desc">${escapeHtml(o.description)}</span>` : ''}
                    ${o.relic_name ? `<span class="choice-desc">${escapeHtml(o.relic_name)}: ${escapeHtml(o.relic_description || '')}</span>` : ''}
                    ${evt.is_shared ? renderVoteBadges((evt.votes || []).filter(vote => vote.vote_option === o.index)) : ''}
                </button>
            `; }).join('')}
        </div>
    `);

    setActionBar(evt.in_dialogue
        ? `<button class="btn" onclick="send({action:'advance_dialogue'})">Continue</button>`
        : (evt.can_proceed
            ? `<button class="btn" ${evt.waiting_for_all_players ? 'disabled' : ''} onclick="send({action:'proceed'})">Continue</button>`
            : ''));
}

function chooseEventOption(index, pageId) {
    send({ action: 'choose_event_option', index, ...(pageId === null ? {} : { event_page_id: pageId }) });
}

// --- Rest Site ---

function renderRestSite() {
    const rest = state.rest_site || {};
    const options = rest.options || [];

    setMainContent(`
        <div class="screen-title">Rest Site</div>
        <div class="choices">
            ${options.map(o => `
                <button class="btn choice ${o.is_enabled === false ? 'disabled' : ''}"
                    ${o.is_enabled === false ? 'disabled' : ''}
                    onclick="send({action:'choose_rest_option',index:${Number(o.index)}})">
                    <span>${art('rest', o.id, 'choice-art')}${escapeHtml(o.name || o.id)}</span>
                    ${o.description ? `<span class="choice-desc">${escapeHtml(o.description)}</span>` : ''}
                </button>
            `).join('')}
        </div>
    `);
    setActionBar(rest.can_proceed
        ? `<button class="btn" ${rest.waiting_for_all_players ? 'disabled' : ''} onclick="send({action:'proceed'})">Proceed</button>`
        : '');
}

// --- Rewards ---

function renderRewards() {
    const rewardsState = state.rewards || {};
    const rewards = rewardsState.items || [];

    setMainContent(`
        <div class="screen-title">Rewards</div>
        ${rewardsState.message ? `<div class="notice">${escapeHtml(rewardsState.message)}</div>` : ''}
        <div class="choices">
            ${rewards.map((r, i) => `
                <button class="btn choice" ${rewardsState.is_resolving ? 'disabled' : ''} onclick="send({action:'claim_reward',index:${Number(r.index ?? i)}})">
                    <span>${itemArt(r)}${escapeHtml(rewardLabel(r))}</span>
                    ${rewardDescription(r) ? `<span class="choice-desc">${escapeHtml(rewardDescription(r))}</span>` : ''}
                </button>
            `).join('')}
        </div>
    `);
    setActionBar(`<button class="btn" ${rewardsState.can_proceed === false ? 'disabled' : ''} onclick="send({action:'proceed'})">Proceed</button>`);
}

function rewardLabel(r) {
    if (r.gold_amount) return `Gold: ${r.gold_amount}`;
    if (r.potion_name) return `Potion: ${r.potion_name}`;
    if (r.relic_name) return `Relic: ${r.relic_name}`;
    if (r.card_name) return `Card: ${r.card_name}`;
    return `${titleCase(r.type)} ${r.name || r.description || ''}`.trim();
}

function rewardDescription(r) {
    return r.relic_description || r.potion_description || r.card_description || r.description || '';
}

function itemArt(item) {
    if (item.card_id) return art('card', item.card_id, 'choice-art');
    if (item.relic_id) return art('relic', item.relic_id, 'choice-art');
    if (item.potion_id) return art('potion', item.potion_id, 'choice-art');
    if (item.gold_amount) return art('ui', 'gold', 'choice-art');
    return '';
}

// --- Card Reward ---

function submitCardReward(control, action) {
    if (!ws || ws.readyState !== WebSocket.OPEN || state?.state_type !== 'card_reward') return;
    const reward = state.card_reward;
    if (reward?.is_ready === false) return;
    if (control.dataset.rewardChoice) {
        const choiceId = Number(control.dataset.rewardChoice);
        if (reward?.choice_id !== choiceId || cardRewardSubmission?.choiceId === choiceId) return;
        cardRewardSubmission = { choiceId, requestId: `phone-${nextActionRequest + 1}` };
        send({ ...action, choice_id: choiceId });
        renderCardReward();
    } else if (!reward?.remote_choice) {
        send(action);
    }
}

function renderCardReward() {
    const reward = state.card_reward || {};
    const cards = reward.cards || [];
    const choice = reward.remote_choice && Number.isInteger(reward.choice_id) ? reward.choice_id : '';
    const ready = reward.is_ready !== false && (!reward.remote_choice
        || (choice !== '' && cardRewardSubmission?.choiceId !== choice));

    setMainContent(`
        <div class="screen-title">Choose a Card</div>
        ${ready ? '' : '<div class="notice">Resolving your card reward…</div>'}
        <div class="hand">
            ${cards.map((c, i) => `
                <div class="card ${ready ? 'playable' : 'unplayable'} ${attr(String(c.type || '').toLowerCase())}" ${cardFrameStyle(c)} data-reward-choice="${choice}"
                    ${ready ? `onclick="submitCardReward(this, {action:'select_card_reward',card_index:${Number(c.index ?? i)}})"` : 'aria-disabled="true"'}>
                    ${renderCardFace(c)}
                    <div class="card-desc">${renderDescription(c.description)}</div>
                </div>
            `).join('')}
        </div>
    `);
    setActionBar((reward.alternatives || []).map(option => `
        <button class="btn" data-reward-choice="${choice}" data-reward-option="${attr(option.option_id)}"
            onclick="submitCardReward(this, {action:'select_card_reward_alternative', option_id:this.dataset.rewardOption})"
            ${ready && option.is_enabled ? '' : 'disabled'}>${escapeHtml(option.title)}</button>
    `).join(''));
}

function renderCardResults() {
    const results = state.card_results || {};
    setMainContent(`<div class="screen-title">${escapeHtml(results.title || 'Transformed cards')}</div>
        <div class="hand">${(results.cards || []).map(renderSmallCard).join('')}</div>`);
    setActionBar(`<button class="btn" onclick="send({action:'dismiss_card_results'})">Continue</button>`);
}

// --- Shop / Fake Merchant ---

function renderShop(shop, title) {
    const items = shop.items || [];

    setMainContent(`
        <div class="screen-title">${escapeHtml(title)}</div>
        ${shop.purchase_busy ? '<div class="notice">A purchase is resolving.</div>' : ''}
        ${shop.error ? `<div class="notice">${escapeHtml(shop.error)}</div>` : ''}
        <div class="choices">
            ${items.map((item, i) => {
                const disabled = shop.purchase_busy || item.can_afford === false || item.is_stocked === false;
                return `
                    <button class="btn choice ${disabled ? 'disabled' : ''}"
                        ${disabled ? 'disabled' : ''}
                        onclick="send({action:'shop_purchase',index:${Number(item.index ?? i)}})">
                        <span>${itemArt(item)}${escapeHtml(shopItemName(item))}${item.price !== undefined ? ` - ${escapeHtml(item.price)}g` : ''}</span>
                        ${shopItemDescription(item)}
                    </button>
                `;
            }).join('')}
        </div>
    `);
    const canLeave = state.state_type === 'fake_merchant' || shop.can_proceed !== false;
    const leaveLabel = state.state_type === 'fake_merchant' && shop.can_proceed === false ? 'Close Shop' : 'Leave';
    setActionBar(`<button class="btn" ${canLeave ? '' : 'disabled'} onclick="send({action:'proceed'})">${leaveLabel}</button>`);
}

function renderFakeMerchant() {
    const fm = state.fake_merchant || {};
    if (fm.started_fight) {
        setMainContent(`
            <div class="screen-title">${escapeHtml(fm.event_name || 'Fake Merchant')}</div>
            <div class="notice">${escapeHtml(fm.message || 'Proceed when ready.')}</div>
        `);
        setActionBar(`<button class="btn" onclick="send({action:'proceed'})">Proceed</button>`);
        return;
    }
    renderShop(fm.shop || {}, fm.event_name || 'Fake Merchant');
}

function shopItemName(item) {
    return item.name || item.card_name || item.relic_name || item.potion_name || titleCase(item.category) || 'Item';
}

function shopItemDescription(item) {
    const description = item.card_description || item.relic_description || item.potion_description || '';
    const badges = [
        item.category ? titleCase(item.category) : '',
        item.on_sale ? 'Sale' : '',
        item.is_stocked === false ? 'Sold out' : '',
        item.can_afford === false ? 'Need gold' : ''
    ].filter(Boolean).join(' / ');
    return `${badges ? `<span class="choice-desc">${renderDescription(badges)}</span>` : ''}${description ? `<span class="choice-desc">${renderDescription(description)}</span>` : ''}`;
}

// --- Selection Screens ---

function renderHandSelect() {
    const hs = state.hand_select || {};
    const cards = hs.cards || state.player?.hand || [];
    const selected = hs.selected_cards || cards.filter(c => c.selected);

    setMainContent(`
        <div class="screen-title">${escapeHtml(hs.prompt || 'Select a card')}</div>
        ${selected.length ? `<div class="subtle-line">Selected: ${escapeHtml(selected.map(c => c.name).join(', '))}</div>` : ''}
        <div class="hand">
            ${cards.map((c, i) => `
                <div class="card playable ${c.selected ? 'selected' : ''} ${attr(String(c.type || '').toLowerCase())}" ${cardFrameStyle(c)} onclick="selectHandPromptCard(${Number(c.index ?? i)})">
                    ${renderCardFace(c)}
                    ${c.sly_eligible ? '<div class="subtle-line">Sly: plays when discarded</div>' : ''}
                    <div class="card-desc">${renderDescription(c.description)}</div>
                    ${renderPickerPreview(c.preview)}
                </div>
            `).join('')}
        </div>
    `);
    setActionBar(`
        ${hs.can_cancel ? `<button class="btn cancel" onclick="cancelHandPromptSelection()">Cancel</button>` : ''}
        <button class="btn" ${hs.can_confirm === false ? 'disabled' : ''} onclick="confirmHandPromptSelection()">Confirm</button>
    `);
}

function selectHandPromptCard(index) {
    const hs = state.hand_select || {};
    if (hs.remote_choice)
        send({ action: 'select_card', index });
    else
        send({ action: 'combat_select_card', card_index: index });
}

function confirmHandPromptSelection() {
    const hs = state.hand_select || {};
    send({ action: hs.remote_choice ? 'confirm_selection' : 'combat_confirm_selection' });
}

function cancelHandPromptSelection() {
    send({ action: 'cancel_selection' });
}

function renderCardSelect() {
    const cs = state.card_select || {};
    const cards = cs.cards || [];

    setMainContent(`
        <div class="screen-title">${escapeHtml(cs.prompt || titleCase(cs.screen_type || 'Select a card'))}</div>
        ${cs.preview_showing ? `<div class="subtle-line">Preview ready. Confirm or cancel.</div>` : ''}
        <div class="hand">
            ${cards.map((c, i) => `
                <div class="card playable ${c.selected ? 'selected' : ''} ${attr(String(c.type || '').toLowerCase())}" ${cardFrameStyle(c)} onclick="send({action:'select_card',index:${Number(c.index ?? i)}})">
                    ${renderCardFace(c)}
                    <div class="card-desc">${renderDescription(c.description)}</div>
                    ${renderPickerPreview(c.preview)}
                </div>
            `).join('')}
        </div>
    `);
    setActionBar(`
        ${cs.can_cancel ? `<button class="btn cancel" onclick="send({action:'cancel_selection'})">${cs.screen_type === 'choose' || cs.min_select === 0 ? 'Skip' : 'Cancel'}</button>` : ''}
        ${cs.can_confirm ? `<button class="btn" onclick="send({action:'confirm_selection'})">Confirm</button>` : ''}
    `);
}

function renderPickerPreview(preview) {
    if (!preview) return '';
    return `<div class="card-preview"><strong>Preview: ${escapeHtml(preview.name)}</strong>
        ${preview.cost == null ? '' : ` (${escapeHtml(preview.cost)} energy)`}
        <div>${renderDescription(preview.description)}</div>
        ${preview.effect ? `<div>${escapeHtml(preview.effect)}: ${escapeHtml(preview.effect_description || '')}</div>` : ''}
        ${preview.options?.length ? `<div class="preview-options">Possible results: ${preview.options.map(c => escapeHtml(c.name)).join(', ')}</div>` : ''}</div>`;
}

function renderBundleSelect() {
    const bs = state.bundle_select || {};
    const bundles = bs.bundles || [];

    setMainContent(`
        <div class="screen-title">${escapeHtml(bs.prompt || 'Choose a bundle')}</div>
        ${bs.preview_cards?.length ? `<div class="preview-strip">${bs.preview_cards.map(c => renderSmallCard(c)).join('')}</div>` : ''}
        <div class="bundle-list">
            ${bundles.map((bundle, i) => `
                <button class="bundle btn choice" onclick="send({action:'select_bundle',index:${Number(bundle.index ?? i)}})">
                    <span>Bundle ${Number(bundle.index ?? i) + 1}</span>
                    <span class="choice-desc">${escapeHtml((bundle.cards || []).map(c => c.name).join(', '))}</span>
                </button>
            `).join('')}
        </div>
    `);
    setActionBar(`
        ${bs.can_cancel ? `<button class="btn cancel" onclick="send({action:'cancel_bundle_selection'})">Cancel</button>` : ''}
        ${bs.can_confirm ? `<button class="btn" onclick="send({action:'confirm_bundle_selection'})">Confirm</button>` : ''}
    `);
}

function renderSmallCard(c) {
    return `
        <div class="small-card">
            <strong>${art('card', c.id, 'compact-art')}${escapeHtml(c.name)}</strong>
            <p>${renderDescription(c.description)}</p>
        </div>
    `;
}

function renderRelicSelect() {
    const rs = state.relic_select || {};
    const relics = rs.relics || [];

    setMainContent(`
        <div class="screen-title">${escapeHtml(rs.prompt || 'Choose a relic')}</div>
        <div class="choices">
            ${relics.map((r, i) => `
                <button class="btn choice relic-choice" onclick="send({action:'select_relic',index:${Number(r.index ?? i)}})">
                    <span>${art('relic', r.id, 'choice-art')}${escapeHtml(r.name)}</span>
                    <span class="choice-desc">${escapeHtml(r.rarity || '')}</span>
                    <span class="choice-desc">${renderDescription(r.description)}</span>
                </button>
            `).join('')}
        </div>
    `);
    setActionBar(rs.can_skip ? `<button class="btn cancel" onclick="send({action:'skip_relic_selection'})">Skip</button>` : '');
}

function renderPlayerSelect() {
    const ps = state.player_select || {};
    const players = ps.players || [];

    setMainContent(`
        <div class="screen-title">${escapeHtml(ps.prompt || 'Choose a player')}</div>
        <div class="choices">
            ${players.map((p, i) => `
                <button class="btn choice" onclick="send({action:'select_player',index:${Number(p.index ?? i)}})">
                    <span>${escapeHtml(p.name || p.character || `Player ${Number(p.index ?? i) + 1}`)}${String(p.id) === String(state.player_id) ? ' (you)' : ''}</span>
                    <span class="choice-desc">${escapeHtml(p.character || '')} · ${escapeHtml(`${p.hp ?? '?'}/${p.max_hp ?? '?'} HP`)}</span>
                </button>
            `).join('')}
        </div>
    `);
    setActionBar(ps.can_skip ? `<button class="btn cancel" onclick="send({action:'cancel_selection'})">Skip</button>` : '');
}

function renderTreasure() {
    const tr = state.treasure || {};
    const relics = tr.relics || [];
    const bids = (tr.bids || []).filter(vote => vote.vote_received === true);

    setMainContent(`
        <div class="screen-title">Treasure</div>
        ${tr.message ? `<div class="notice">${escapeHtml(tr.message)}</div>` : ''}
        <div class="choices">
            ${relics.map((r, i) => `
                <button class="btn choice relic-choice" onclick="send({action:'claim_treasure_relic',index:${Number(r.index ?? i)}})">
                    <span>${art('relic', r.id, 'choice-art')}${escapeHtml(r.name)}</span>
                    <span class="choice-desc">${escapeHtml(r.rarity || '')}</span>
                    <span class="choice-desc">${escapeHtml(r.description || '')}</span>
                    ${renderVoteBadges(bids.filter(vote => vote.relic_index === (r.vote_index ?? r.index ?? i)))}
                </button>
            `).join('')}
        </div>
    `);
    setActionBar(tr.can_proceed ? `<button class="btn" onclick="send({action:'proceed'})">Proceed</button>` : '');
}

// --- Crystal Sphere ---

function renderCrystalSphere() {
    const sphere = state.crystal_sphere || {};
    const width = sphere.grid_width || 0;
    const cells = sphere.cells || [];

    setMainContent(`
        <div class="screen-title">${escapeHtml(sphere.instructions_title || 'Crystal Sphere')}</div>
        ${sphere.instructions_description ? `<div class="event-body">${escapeHtml(sphere.instructions_description)}</div>` : ''}
        ${sphere.divinations_left_text ? `<div class="subtle-line">${escapeHtml(sphere.divinations_left_text)}</div>` : ''}
        <div class="tool-row">
            <button class="btn ${sphere.tool === 'small' ? 'active' : ''}" ${sphere.can_use_small_tool ? '' : 'disabled'} onclick="send({action:'crystal_sphere_set_tool',tool:'small'})">Small</button>
            <button class="btn ${sphere.tool === 'big' ? 'active' : ''}" ${sphere.can_use_big_tool ? '' : 'disabled'} onclick="send({action:'crystal_sphere_set_tool',tool:'big'})">Big</button>
        </div>
        <div class="sphere-grid" style="grid-template-columns: repeat(${Number(width || 1)}, minmax(34px, 1fr));">
            ${cells.map(cell => `
                <button class="sphere-cell ${cell.is_hidden ? 'hidden-cell' : 'revealed-cell'} ${cell.is_clickable ? 'clickable-cell' : ''} ${cell.is_good ? 'good-cell' : ''}"
                    ${cell.is_clickable ? '' : 'disabled'}
                    onclick="send({action:'crystal_sphere_click_cell',x:${Number(cell.x)},y:${Number(cell.y)}})">
                    ${cell.is_hidden ? '' : escapeHtml(cell.item_type ? itemShortName(cell.item_type) : '')}
                </button>
            `).join('')}
        </div>
        ${sphere.revealed_items?.length ? `<div class="subtle-line">Revealed: ${escapeHtml(sphere.revealed_items.map(i => itemShortName(i.item_type)).join(', '))}</div>` : ''}
    `);
    setActionBar(sphere.can_proceed ? `<button class="btn" onclick="send({action:'crystal_sphere_proceed'})">${escapeHtml(sphere.proceed_label || 'Proceed')}</button>` : '');
}

function itemShortName(name) {
    return String(name || '').replace(/^CrystalSphere/, '').replace(/Item$/, '') || '?';
}

// --- Menu / Overlays ---

function renderMenu() {
    const screen = state.menu_screen || 'menu';
    const characterIds = new Set((state.characters || []).map(c => c.id));
    const options = normalizeOptions(state.options || []).filter(o => !characterIds.has(o.name || o.option || ''));
    const characters = state.characters || [];

    setMainContent(`
        <div class="screen-title">${escapeHtml(titleCase(screen))}</div>
        ${state.message ? `<div class="notice">${escapeHtml(state.message)}</div>` : ''}
        ${characters.length ? renderCharacters(characters) : ''}
        ${state.epochs ? renderEpochSummary() : ''}
        ${state.friends ? renderFriendSummary() : ''}
        ${state.lobby ? renderLobbySummary(state.lobby) : ''}
        ${renderLocalCoopEntry()}
        <div class="choices">
            ${options.map(o => renderMenuOption(o)).join('')}
        </div>
    `, false);
    setActionBar('');
}

function renderLocalCoopEntry() {
    if (lobby?.couch_initialized) return '';
    return `
        <section class="lobby-card">
            <div class="lobby-status">
                <span>Local Co-op</span>
                <span>${selectedPlayerCount} players</span>
            </div>
            <div class="player-count-row" role="group" aria-label="Local co-op player count">
                ${[2, 3, 4].map(count => `
                    <button class="seg-btn ${selectedPlayerCount === count ? 'active' : ''}" onclick="setPlayerCount(${count})">${count}P</button>
                `).join('')}
            </div>
            <label class="field-label" for="run-seed">Seed</label>
            <input id="run-seed" class="text-input" maxlength="32" value="${attr(selectedSeed)}" autocomplete="off" placeholder="Random" oninput="selectedSeed=this.value">
            <button class="btn start-run" onclick="initCouchSession()">Start Local Co-op</button>
        </section>
    `;
}

function normalizeOptions(options) {
    return options.map(o => typeof o === 'string' ? { name: o, enabled: true } : o);
}

function renderMenuOption(option) {
    const name = option.name || option.option || '';
    const enabled = option.enabled !== false;
    return `
        <button class="btn choice ${enabled ? '' : 'disabled'}"
            ${enabled ? '' : 'disabled'}
            onclick="menuSelect('${attr(name)}')">
            <span>${escapeHtml(titleCase(name))}</span>
            ${option.reason ? `<span class="choice-desc">${escapeHtml(titleCase(option.reason))}</span>` : ''}
        </button>
    `;
}

function menuSelect(option) {
    send({ action: 'menu_select', option });
}

function renderCharacters(characters) {
    return `
        <div class="character-grid">
            ${characters.map(c => `
                <button class="character-card ${c.locked ? 'locked' : ''}" ${c.locked ? 'disabled' : ''} onclick="menuSelect('${attr(c.id)}')">
                    ${art('character', c.id, 'character-art')}
                    <strong>${escapeHtml(c.name || c.id)}</strong>
                    <span>${escapeHtml(c.hp)} HP / ${escapeHtml(c.gold)}g / ${escapeHtml(c.energy)} energy</span>
                    <p>${escapeHtml(c.description || '')}</p>
                    ${c.starting_relics?.length ? `<p>Relic: ${escapeHtml(c.starting_relics.map(r => r.name).join(', '))}</p>` : ''}
                    ${c.starting_deck?.length ? `<p>Deck: ${escapeHtml(c.starting_deck.join(', '))}</p>` : ''}
                </button>
            `).join('')}
        </div>
    `;
}

function renderEpochSummary() {
    return `<div class="subtle-line">Timeline: ${escapeHtml(state.revealed_count || 0)} revealed, ${escapeHtml(state.obtained_unrevealed_count || 0)} pending, ${escapeHtml(state.locked_count || 0)} locked</div>`;
}

function renderFriendSummary() {
    if (state.loading) return '<div class="subtle-line">Loading friends...</div>';
    if (state.no_friends) return '<div class="subtle-line">No joinable friends found.</div>';
    return '';
}

function renderLobbySummary(lobby) {
    return `<div class="subtle-line">Lobby: ${escapeHtml(lobby.player_count || 0)}/${escapeHtml(lobby.max_players || '?')} players, ${lobby.all_ready ? 'ready' : 'waiting'}</div>`;
}

function renderGameOver() {
    if (!autoReturnedGameOver) {
        autoReturnedGameOver = true;
        setTimeout(() => menuSelect('main_menu'), 250);
    }
    setMainContent(`
        <div class="screen-title">Run Ended</div>
        <div class="notice">${escapeHtml(state.game_over?.message || 'Run ended. Returning to main menu...')}</div>
    `, false);
    setActionBar(`<button class="btn" onclick="menuSelect('main_menu')">Main Menu</button>`);
}

function renderOverlay() {
    const overlay = state.overlay || {};
    setMainContent(`
        <div class="screen-title">${escapeHtml(titleCase(overlay.screen_type || 'Overlay'))}</div>
        <div class="notice">${escapeHtml(overlay.message || 'Manual interaction may be required in-game.')}</div>
    `);
    setActionBar('');
}

function renderGeneric() {
    setMainContent(`
        <div class="screen-title">${escapeHtml(titleCase(state.state_type || 'Unknown'))}</div>
        <div class="notice">${escapeHtml(state.message || 'Waiting for an actionable game state.')}</div>
        <details class="debug-details">
            <summary>Raw state</summary>
            <pre class="debug">${escapeHtml(JSON.stringify(state, null, 2))}</pre>
        </details>
    `);
    setActionBar('');
}

connect();
