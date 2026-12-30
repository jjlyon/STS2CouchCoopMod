import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium, openPhone } from './browser.mjs';

test('two phone contexts drive the real frontend through lobby, combat, and private rewards', async () => {
    const browser = await chromium.launch();
    const sockets = [];
    const ready = new Set();
    const commands = [];
    const slots = [{ slot: 0, claimed: true, character_id: 'Ironclad' }, { slot: 1, claimed: false }];
    const card = { id: 'STRIKE_IRONCLAD', name: 'Strike', type: 'Attack', frame_palette: 'card_frame_red', cost: 1, description: 'Deal 6 damage.',
        can_play: true, target_type: 'AnyEnemy', card_instance_id: 41 };
    const defend = { ...card, name: 'Defend', type: 'Skill', target_type: 'Self', card_instance_id: 42, description: 'Gain 5 Block.' };
    const ally = { ...defend, name: 'Aid', target_type: 'AnyAlly', card_instance_id: 43, star_cost: '0', energy_color: 'regent', description: 'Gain [regent_energy_icon.png] and [star_icon.png].' };
    const send = (slot, data) => sockets[slot].send(JSON.stringify(data));
    const state = (slot, state) => send(slot, { type: 'state', state });
    const both = fn => [0, 1].forEach(fn);
    const votes = new Set();
    const map = slot => state(slot, { state_type: 'map', player: { deck: [card, ally], deck_count: 2 }, reference_map: {
        visited: [{ col: 1, row: 0 }], next_options: [{ col: 0, row: 1 }],
        nodes: [{ col: 1, row: 0, type: 'ancient', children: [[0, 1]] }, { col: 0, row: 1, type: 'monster', children: [] }],
    }, map: {
        votes: [...votes].map(slot => ({ slot, character_id: 'Ironclad', voted: true, vote_col: 0, vote_row: 1 })),
        visited: [{ col: 1, row: 0 }],
        next_options: [{ col: 0, row: 1, type: 'monster', index: 0 }, { col: 1, row: 2, type: 'RestSite', index: 1 }],
        nodes: [
            { col: 1, row: 0, type: 'ancient', children: [[0, 1]] },
            { col: 0, row: 1, type: 'monster', children: [[1, 2]] },
            { col: 2, row: 1, type: 'shop', children: [] },
            { col: 1, row: 2, type: 'RestSite', children: [] },
            { col: 2, row: 2, type: 'Unknown', children: [] },
        ],
    } });
    const proceeded = new Set();
    let resumeRequests = 0;
    let testingShop = false;
    let qrVisibility = { visible: false, revision: 0 };
    const sendQr = slot => send(slot, { type: 'qr_overlay', ...qrVisibility });
    let struck = false;
    const played = new Set();
    const combat = slot => state(slot, { state_type: 'monster', run: { floor: 1 },
        player: { hp: 75, max_hp: 75, gold: 0, energy: slot === 0 && struck ? 2 : 3, max_energy: 3,
            can_end_turn: !ready.has(slot), is_ready_to_end_turn: ready.has(slot), hand: slot === 0 ? [card, defend, ally].filter(c => !played.has(c.card_instance_id)) : [] },
        player_targets: [{ name: 'Guest', character: 'The Regent', character_id: 'regent', entity_id: 'player_2', hp: 70, max_hp: 70 }],
        battle: { enemies: [{ name: 'Test Beetle', entity_id: 'BEETLE_0', hp: struck ? 6 : 12, max_hp: 12,
            intents: [{ type: 'Attack', label: '12' }], status: [{ id: 'STRENGTH_POWER', name: 'Strength', amount: 2 }] }] } });
    const rewards = (slot, claimed = false) => state(slot, { state_type: 'rewards',
        rewards: { can_proceed: claimed, items: claimed ? [] : [{ index: 0, gold_amount: 12 + slot }] } });
    const cardReward = (slot, choiceId, name, type = 'Attack') => state(slot, { state_type: 'card_reward', card_reward: {
        remote_choice: true, choice_id: choiceId, is_ready: true,
        cards: [{ index: 0, name, type, frame_palette: type === 'Power' ? 'card_frame_green' : 'card_frame_colorless',
            rarity: type === 'Power' ? 'Rare' : 'Uncommon', cost: 1 }],
        alternatives: [{ option_id: 'Skip', title: 'Skip', is_enabled: true }],
    } });
    const lobby = () => sockets.forEach((_, slot) => send(slot, { type: 'lobby', couch_initialized: true,
        host_session_id: slot === 0 ? 'fixture-0' : null, player_count: 2, slots }));
    const mainMenu = slot => state(slot, { state_type: 'menu', menu_screen: 'main' });

    const fixture = slot => async page => {
        await page.route('http://fixture.local/**', async route => {
            const file = new URL(route.request().url()).pathname.slice(1) || 'index.html';
            if (['art/card/strike_ironclad', 'art/enemy/beetle', 'art/intent/attack-3', 'art/power/strength_power', 'art/map/rest', 'art/map/unknown'].includes(file)) return route.fulfill({ contentType: 'image/svg+xml',
                body: '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" fill="red"/></svg>' });
            const mime = { 'index.html': 'text/html', 'app.js': 'text/javascript', 'styles.css': 'text/css' }[file];
            if (!mime) return route.abort();
            return route.fulfill({ contentType: mime, body: await readFile(new URL(`../../CouchCoopModCode/Web/${file}`, import.meta.url)) });
        });
        await page.routeWebSocket('ws://fixture.local/ws', ws => {
            sockets[slot] = ws;
            sendQr(slot);
            function session() {
                send(slot, { type: 'session', session_id: `fixture-${slot}`, player_slot: slots[slot].claimed ? slot : null,
                    is_host: slot === 0, character_id: slots[slot].character_id });
            }
            ws.onMessage(raw => {
                const msg = JSON.parse(raw);
                commands.push({ slot, ...msg, ...(msg.action === 'use_potion' ? { phoneSlot: slot } : {}) });
                if (msg.type === 'set_qr_overlay') {
                    qrVisibility = { visible: msg.visible, revision: qrVisibility.revision + 1 };
                    sockets.forEach((_, i) => sendQr(i));
                }
                if (msg.type === 'join') { session(); lobby(); mainMenu(slot); }
                if (msg.type === 'claim_slot' && msg.slot === slot) {
                    slots[slot] = { slot, claimed: true, character_id: msg.character_id, name: 'Guest' };
                    session(); lobby();
                }
                if (msg.type === 'start_couch' && slot === 0) both(map);
                if (msg.type === 'resume_couch' && slot === 0) resumeRequests++;
                if (msg.action === 'choose_map_node') {
                    votes.add(slot);
                    if (votes.size === 2) { votes.clear(); both(combat); }
                    else both(map);
                }
                if (msg.action === 'play_card') { played.add(msg.card_instance_id); struck ||= msg.card_instance_id === 41; both(combat); }
                if (msg.action === 'end_turn') { ready.add(slot); if (ready.size === 2) both(s => rewards(s)); else both(combat); }
                if (msg.action === 'claim_reward') rewards(slot, true);
                if (msg.action === 'proceed' && !testingShop) { proceeded.add(slot); if (proceeded.size === 2) both(map); }
            });
        });
    };

    const observe = async phone => (await phone.execute({ op: 'observe' })).view;
    async function until(phone, predicate) {
        let view = await observe(phone);
        const deadline = Date.now() + 5000;
        while (!predicate(view) && Date.now() < deadline) {
            view = (await phone.execute({ op: 'wait', revision: view.revision, timeout: 1 })).view;
        }
        assert.ok(predicate(view), JSON.stringify(view));
        assert.deepEqual(view.errors, []);
        return view;
    }
    const find = (view, pattern) => view.controls.find(control => pattern.test(control.label));
    const click = async (phone, view, pattern, op = 'click') => {
        const control = find(view, pattern);
        assert.ok(control?.enabled, `Missing enabled control ${pattern}`);
        let reply = await phone.execute({ op, revision: view.revision, ref: control.ref });
        if (reply.status === 'stale') {
            const current = find(reply.view, pattern);
            assert.ok(current?.enabled);
            reply = await phone.execute({ op, revision: reply.view.revision, ref: current.ref });
        }
        assert.equal(reply.status, 'input_sent', JSON.stringify(reply));
    };
    try {
        const host = await openPhone(browser, 'http://fixture.local/', fixture(0));
        const guest = await openPhone(browser, 'http://fixture.local/', fixture(1));
        let g = await until(guest, view => !!find(view, /^Player 2 Open/));
        assert.equal(find(g, /Start Local Run/).enabled, false);
        assert.equal(find(g, /Resume Couch Session/), undefined);
        await click(guest, g, /^Show QR on TV$/, 'tap');
        let h = await until(host, view => find(view, /^Hide QR on TV$/)?.enabled);
        await click(host, h, /^Hide QR on TV$/);
        g = await until(guest, view => find(view, /^Show QR on TV$/)?.enabled);
        assert.ok(commands.some(msg => msg.slot === 1 && msg.type === 'set_qr_overlay' && msg.visible === true));
        assert.ok(find(g, /^Player 2 Open/));
        await click(guest, g, /^Player 2 Open/, 'tap');
        g = await until(guest, view => /Player 2/.test(view.status) || /Claimed by you/.test(view.content));
        h = await until(host, view => !!find(view, /^Player 2 Guest/));
        await click(host, h, /^Resume Couch Session$/);
        h = await until(host, view => !!find(view, /^Resuming…$/));
        assert.equal(find(h, /^Resuming…$/).enabled, false);
        assert.equal(find(h, /Start Local Run/).enabled, false);
        send(0, { type: 'error', command: 'resume_couch', message: 'No saved couch session was found.' });
        h = await until(host, view => view.content.includes('No saved couch session was found.')
            && find(view, /^Resume Couch Session$/)?.enabled);
        await click(host, h, /Start Local Run/);
        h = await until(host, view => view.screen === 'Choose Your Path');
        const stale = await guest.execute({ op: 'click', revision: g.revision, ref: 1 });
        assert.equal(stale.status, 'stale');
        g = await until(guest, view => view.screen === 'Choose Your Path');
        // Missing art leaves the original map marker and action intact.
        await host.page.locator('.map-cell[aria-label="Monster"] .map-art').waitFor({ state: 'detached' });
        await host.page.locator('.map-cell .map-fallback').filter({ hasText: /^M$/ }).waitFor();
        assert.equal(await host.page.locator('.map-cell[aria-label="RestSite"] .map-art').getAttribute('src'), '/art/map/rest');
        assert.equal(await host.page.locator('.choices .choice').filter({ hasText: 'RestSite' }).locator('.map-art').getAttribute('src'), '/art/map/rest');
        assert.equal(await host.page.locator('.map-cell[aria-label="Unknown"] .map-art').getAttribute('src'), '/art/map/unknown');
        assert.equal(await host.page.locator('.map-links path').count(), 2);
        assert.equal(await host.page.locator('.map-links path.available').count(), 1);
        assert.ok(await host.page.getByRole('button', { name: 'Shop', exact: true }).isDisabled());
        const beforeReferences = commands.length;
        await host.page.getByRole('button', { name: 'Map', exact: true }).click();
        assert.equal(await host.page.locator('dialog .map-cell[onclick]').count(), 0);
        assert.equal(await guest.page.locator('dialog[open]').count(), 0);
        await host.page.getByRole('button', { name: '‹ Back' }).click();
        await host.page.locator('#run-nav').getByRole('button', { name: /Deck 2/ }).click();
        await host.page.getByRole('button', { name: 'Inspect Aid' }).click();
        assert.equal(await host.page.locator('dialog .star-cost').innerText(), '0');
        assert.equal(await host.page.locator('dialog .card-desc img').count(), 2);
        assert.ok(await host.page.locator('dialog .card').evaluate(el => {
            const star = el.querySelector('.star-cost').getBoundingClientRect();
            const energy = el.querySelector('.energy-cost').getBoundingClientRect();
            return star.x < energy.x && star.y > energy.y;
        }));
        await host.page.getByRole('button', { name: '‹ Back' }).click();
        assert.equal(commands.length, beforeReferences);
        await click(host, h, /Monster/);
        g = await until(guest, view => !!find(view, /Monster; votes: Player 1/));
        assert.equal(await guest.page.locator('.map-cell .vote-badge').innerText(), 'P1');
        assert.equal(await guest.page.locator('.choices .vote-badge').innerText(), 'P1');
        await click(guest, g, /Monster/);
        h = await until(host, view => !!find(view, /^Strike$/));
        const strike = host.page.locator('.combat-hand').getByRole('button', { name: 'Strike' });
        assert.equal(await strike.locator('.card-portrait').evaluate(async img => {
            await img.decode();
            return img.naturalWidth;
        }), 2);
        assert.match(await strike.evaluate(card => getComputedStyle(card).backgroundImage), /\/art\/frame\/attack\/red/);
        assert.ok(await strike.evaluate(card => {
            const frame = card.getBoundingClientRect();
            const ribbon = card.querySelector('.card-heading').getBoundingClientRect();
            const trim = card.querySelector('.card-artwork');
            return ribbon.left < frame.left && ribbon.right > frame.right
                && ribbon.top - frame.top < frame.width * .02
                && trim.getBoundingClientRect().width > frame.width * .90
                && getComputedStyle(trim).backgroundColor === 'rgba(0, 0, 0, 0)';
        }));
        assert.equal(find(h, /Test Beetle/).enabled, false);
        assert.equal(await host.page.locator('.enemy img').evaluateAll(async images => {
            await Promise.all(images.map(img => img.decode()));
            return images.filter(img => img.naturalWidth > 0).length;
        }), 3);
        assert.match(await host.page.locator('.hp-fill').evaluate(bar => getComputedStyle(bar).backgroundImage), /^linear-gradient/);
        const touch = await host.context.newCDPSession(host.page);
        const touchAt = (type, x, y) => touch.send('Input.dispatchTouchEvent', { type,
            touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
        const dragFrom = async name => {
            const bounds = await host.page.locator('.combat-hand').getByRole('button', { name }).boundingBox();
            const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
            await touchAt('touchStart', x, y);
            await touchAt('touchMove', x, y - 30);
            return { x, y };
        };
        const dropOn = async locator => {
            const { x, y, width, height } = await locator.boundingBox();
            await touchAt('touchMove', x + width / 2, y + height / 2);
            await host.page.locator('.drop-hover').waitFor({ timeout: 2500 });
            await touchAt('touchEnd');
        };
        const origin = await dragFrom('Strike');
        assert.match(await host.page.locator('.drag-preview').innerText(), /Deal 6 damage/);
        await touchAt('touchMove', origin.x, origin.y);
        await touchAt('touchEnd');
        assert.equal(commands.some(msg => msg.action === 'play_card'), false);
        await dragFrom('Strike');
        await dropOn(host.page.locator('.target-row .enemy'));
        h = await until(host, view => /6\/12/.test(view.content));
        assert.equal(await host.page.locator('.hp-fill').evaluate(bar => bar.style.width), '50%');
        assert.equal(find(h, /Strike/), undefined);
        assert.ok(commands.some(msg => msg.action === 'play_card' && msg.card_instance_id === 41 && msg.target === 'BEETLE_0'));
        await dragFrom('Defend');
        await dropOn(host.page.locator('.combat-drop-zone'));
        await until(host, view => !find(view, /^Defend$/));
        assert.ok(commands.some(msg => msg.card_instance_id === 42 && !('target' in msg)));
        await dragFrom('Aid');
        assert.equal(await host.page.locator('.target-row [data-enemy-target]').count(), 0);
        await dropOn(host.page.locator('.target-row [data-player-target="player_2"]'));
        h = await until(host, view => !find(view, /^Aid$/));
        assert.ok(commands.some(msg => msg.card_instance_id === 43 && msg.target === 'player_2'));
        await click(host, h, /^End Turn$/);
        await until(host, view => !!find(view, /^Undo End Turn$/));
        g = await until(guest, view => !!find(view, /^End Turn$/));
        await click(guest, g, /^End Turn$/);
        h = await until(host, view => view.screen === 'Rewards');
        g = await until(guest, view => view.screen === 'Rewards');
        assert.equal(find(h, /^Proceed$/).enabled, false);
        assert.equal(find(g, /Gold: 12/), undefined);
        assert.equal(find(h, /Gold: 13/), undefined);
        await click(host, h, /Gold: 12/);
        await click(guest, g, /Gold: 13/);
        h = await until(host, view => find(view, /^Proceed$/)?.enabled);
        g = await until(guest, view => find(view, /^Proceed$/)?.enabled);
        await click(host, h, /^Proceed$/);
        await click(guest, g, /^Proceed$/);
        await until(host, view => view.screen === 'Choose Your Path');
        await until(guest, view => view.screen === 'Choose Your Path');

        // A private choice can report its effect before the final event page.
        // Neither option should be clickable again during that interval.
        const event = { event_name: 'This or That?', is_shared: false, body: 'Choose your reward.' };
        const options = [{ index: 0, title: 'This' }, { index: 1, title: 'That' }];
        state(1, { state_type: 'event', event: { ...event, options } });
        g = await until(guest, view => find(view, /^That$/)?.enabled);
        await click(guest, g, /^That$/);
        state(1, { state_type: 'event', event: { ...event,
            options: [options[0], { ...options[1], was_chosen: true }] } });
        g = await until(guest, view => view.content.includes('Choice submitted.'));
        assert.equal(find(g, /^This$/).enabled, false);
        assert.equal(find(g, /^That$/).enabled, false);
        assert.equal(find(g, /^Continue$/), undefined);
        state(1, { state_type: 'event', event: { ...event, can_proceed: true, waiting_for_all_players: true } });
        g = await until(guest, view => !!find(view, /^Continue$/));
        assert.equal(find(g, /^Continue$/).enabled, false);
        state(1, { state_type: 'event', event: { ...event, can_proceed: true } });
        g = await until(guest, view => find(view, /^Continue$/)?.enabled);
        await click(guest, g, /^Continue$/);
        await until(guest, view => view.screen === 'Choose Your Path');

        // A private event can replace its options with a fresh page, reusing indexes.
        const dollRoom = { event_name: 'Doll Room', is_shared: false };
        const dollEntry = [{ index: 0, title: 'Choose between two' }];
        state(0, { state_type: 'event', event: { ...dollRoom, event_page_id: 51, options: dollEntry } });
        h = await until(host, view => find(view, /^Choose between two$/)?.enabled);
        await click(host, h, /^Choose between two$/);
        state(0, { state_type: 'event', event: { ...dollRoom, event_page_id: 51, is_resolving: true, options: dollEntry } });
        await until(host, view => find(view, /^Choose between two$/)?.enabled === false);
        const dolls = [{ index: 0, title: 'Daughter of the Wind' }, { index: 1, title: 'Mr. Struggles' }];
        state(0, { state_type: 'event', event: { ...dollRoom, event_page_id: 52, is_choice_submitted: false, options: dolls } });
        h = await until(host, view => find(view, /^Daughter of the Wind$/)?.enabled);
        assert.equal(find(h, /^Mr. Struggles$/).enabled, true);
        await click(host, h, /^Daughter of the Wind$/);
        state(0, { state_type: 'event', event: { ...dollRoom, event_page_id: 52, is_choice_submitted: true, options: dolls } });
        h = await until(host, view => view.content.includes('Choice submitted.'));
        assert.equal(find(h, /^Mr. Struggles$/).enabled, false);
        assert.deepEqual(commands.filter(msg => msg.slot === 0 && msg.action === 'choose_event_option')
            .map(({ event_page_id, index }) => [event_page_id, index]), [[51, 0], [52, 0]]);
        const guestVote = { slot: 1, character_id: 'Ironclad' };
        state(0, { state_type: 'event', event: { ...dollRoom, is_shared: true, event_page_id: 53,
            options: dolls, votes: [{ ...guestVote, vote_option: 1 }] } });
        await until(host, view => !!find(view, /Mr\. Struggles P2/));
        state(0, { state_type: 'event', event: { ...dollRoom, is_shared: true, event_page_id: 53,
            options: dolls, votes: [{ ...guestVote, vote_option: 0 }] } });
        h = await until(host, view => !!find(view, /Daughter of the Wind P2/));
        assert.equal(find(h, /Mr\. Struggles P2/), undefined);
        state(0, { state_type: 'treasure', treasure: {
            relics: [{ index: 0, vote_index: 2, name: 'Treasure Relic' }],
            bids: [{ ...guestVote, vote_received: true, relic_index: 2 }],
        } });
        await until(host, view => !!find(view, /Treasure Relic P2/));

        // One slot's private removal doesn't replace the other slot's shop.
        testingShop = true;
        const removal = { prompt: 'Remove a card', remote_choice: true, choice_id: 61,
            cards: [{ ...card, name: 'Private Removal Card' }] };
        const inventory = { can_proceed: true, purchase_busy: false,
            items: [{ index: 0, name: 'Shop Test Card', price: 25, can_afford: true, is_stocked: true }] };
        const foulPotion = { id: 'FOUL_POTION', name: 'Foul Potion', slot: 0, target_type: 'TargetedNoCreature',
            can_use: true, targets_shopkeeper: true };
        state(0, { state_type: 'card_select', card_select: removal });
        const guestShop = potion => state(1, { state_type: 'shop', shop: inventory,
            player: { max_potion_slots: 1, potions: [potion] } });
        guestShop({ ...foulPotion, can_use: false, use_block_reason: 'Close the inventory on the TV.' });
        await until(host, view => !!find(view, /Private Removal Card/));
        g = await until(guest, view => find(view, /Shop Test Card/)?.enabled);
        assert.equal(find(g, /Private Removal Card/), undefined);
        await click(guest, g, /^Foul Potion$/);
        g = await until(guest, view => view.content.includes('Close the inventory on the TV.'));
        assert.equal(find(g, /^Throw at Shopkeeper$/).enabled, false);
        guestShop(foulPotion);
        g = await until(guest, view => find(view, /^Throw at Shopkeeper$/)?.enabled);
        await click(guest, g, /^Throw at Shopkeeper$/);
        g = await until(guest, view => find(view, /Shop Test Card/)?.enabled);
        assert.ok(commands.some(msg => msg.phoneSlot === 1 && msg.action === 'use_potion' && msg.slot === 0 && !('target' in msg)));
        await click(guest, g, /Shop Test Card/);
        state(1, { state_type: 'shop', shop: { ...inventory,
            items: [{ ...inventory.items[0], is_stocked: false }] } });
        g = await until(guest, view => find(view, /Shop Test Card/)?.enabled === false);
        await click(guest, g, /^Leave$/);
        state(1, { state_type: 'shop_waiting', message: 'Waiting for the other local players to leave the shop.' });
        await until(guest, view => view.screen === 'Shop Waiting');
        h = await until(host, view => find(view, /Private Removal Card/)?.enabled);
        await click(host, h, /Private Removal Card/);
        assert.ok(commands.some(msg => msg.slot === 1 && msg.action === 'shop_purchase'));
        assert.ok(commands.some(msg => msg.slot === 0 && msg.action === 'select_card' && msg.choice_id === 61));

        state(1, { state_type: 'hand_select', hand_select: { prompt: 'Choose a card to Discard.',
            remote_choice: true, choice_id: 62, cards: [{ ...card, name: 'Discard Test Card' }] } });
        g = await until(guest, view => find(view, /Discard Test Card/)?.enabled);
        await click(guest, g, /Discard Test Card/);
        rewards(1);
        g = await until(guest, view => view.screen === 'Rewards' && find(view, /Gold: 13/)?.enabled);
        assert.equal(find(g, /Discard Test Card/), undefined);
        await click(guest, g, /Gold: 13/);
        await until(guest, view => find(view, /^Proceed$/)?.enabled);
        assert.ok(commands.some(msg => msg.slot === 1 && msg.action === 'select_card' && msg.choice_id === 62));
        assert.equal(commands.findLast(msg => msg.slot === 1 && msg.action === 'claim_reward').choice_id, undefined);

        cardReward(0, 41, 'Private Host Card');
        cardReward(1, 42, 'Private Guest Card', 'Power');
        h = await until(host, view => find(view, /Private Host Card/)?.enabled);
        g = await until(guest, view => find(view, /Private Guest Card/)?.enabled);
        assert.match(await host.page.locator('.card.attack').evaluate(card => getComputedStyle(card).backgroundImage), /\/art\/frame\/attack\/colorless/);
        const powerCard = await guest.page.locator('.card.power').evaluate(card => {
            const face = card.querySelector('.card-face').getBoundingClientRect();
            return {
                faceFillsCard: face.width >= card.clientWidth - 1 && face.height > 0,
                frame: getComputedStyle(card).backgroundImage,
                trim: getComputedStyle(card.querySelector('.card-artwork'), '::after').backgroundImage,
                banner: getComputedStyle(card.querySelector('.card-heading')).backgroundImage,
            };
        });
        assert.ok(powerCard.faceFillsCard);
        assert.match(powerCard.frame, /\/art\/frame\/power\/green\?v=2"/);
        assert.match(powerCard.trim, /\/art\/portrait-border\/power\/rare\?v=2"/);
        assert.match(powerCard.banner, /\/art\/card-banner\/rare\?v=2"/);
        assert.match(await host.page.locator('.card-heading').evaluate(heading => getComputedStyle(heading).backgroundImage), /\/art\/card-banner\/uncommon/);
        assert.equal(find(h, /Private Guest Card/), undefined);
        assert.equal(find(g, /Private Host Card/), undefined);
        await click(guest, g, /Private Guest Card/, 'tap');
        g = await until(guest, view => view.content.includes('Resolving your card reward'));
        assert.equal(find(g, /Private Guest Card/).enabled, false);
        assert.equal(find(g, /^Skip$/).enabled, false);
        await click(host, h, /^Skip$/);
        h = await until(host, view => !find(view, /^Skip$/)?.enabled);
        assert.equal(find(h, /Private Host Card/).enabled, false);
        assert.deepEqual(commands.filter(msg => msg.action?.startsWith('select_card_reward'))
            .map(({ slot, action, choice_id, card_index, option_id }) => ({ slot, action, choice_id, card_index, option_id })), [
            { slot: 1, action: 'select_card_reward', choice_id: 42, card_index: 0, option_id: undefined },
            { slot: 0, action: 'select_card_reward_alternative', choice_id: 41, card_index: undefined, option_id: 'Skip' },
        ]);
        cardReward(1, 43, 'New Guest Card');
        await until(guest, view => find(view, /New Guest Card/)?.enabled);
        assert.equal(find(await observe(host), /^Skip$/).enabled, false);

        both(mainMenu);
        h = await until(host, view => find(view, /^Resume Couch Session$/)?.enabled);
        await click(host, h, /^Resume Couch Session$/, 'tap');
        await until(host, view => !!find(view, /^Resuming…$/));
        send(0, { type: 'notice', command: 'resume_couch', message: 'Resumed saved couch session.' });
        both(map);
        assert.equal(find(await until(host, view => view.screen === 'Choose Your Path'), /^Resume Couch Session$/), undefined);
        await until(guest, view => view.screen === 'Choose Your Path');
        assert.equal(resumeRequests, 2);
        assert.deepEqual(commands.filter(msg => msg.type === 'resume_couch'), [
            { slot: 0, type: 'resume_couch' }, { slot: 0, type: 'resume_couch' },
        ]);
    } finally { await browser.close(); }
});

test('covered controls are not force-clicked', async () => {
    const browser = await chromium.launch();
    try {
        const phone = await openPhone(browser, 'http://fixture.local/', page => page.route('http://fixture.local/', route => route.fulfill({
            contentType: 'text/html',
            body: `<main id="content"><button onclick="this.textContent='Clicked'">Continue</button></main>
                <div style="position:fixed;inset:0;z-index:1"></div>`,
        })));
        const { view } = await phone.execute({ op: 'observe' });
        assert.equal(view.controls[0].enabled, true);
        const reply = await phone.execute({ op: 'click', revision: view.revision, ref: view.controls[0].ref });
        assert.equal(reply.status, 'input_unverified');
        assert.equal(reply.view.controls[0].label, 'Continue');
    } finally { await browser.close(); }
});
