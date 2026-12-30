import { chromium, devices } from 'playwright';

// Include the phone's existing click tiles as well as semantic controls. Don't inspect handlers.
const controls = 'button, a[href], input:not([type=hidden]), select, textarea, summary, [role=button], .hand .card, .enemy';

export async function readDom(page, refs = false) {
    const raw = await page.evaluateHandle(selector => {
        const modal = document.querySelector('dialog:modal');
        const visible = el => el?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && !el.closest('[inert], [aria-hidden=true]') && (!modal || modal.contains(el));
        const compact = text => (text ?? '').replace(/\s+/g, ' ').trim();
        const text = (el, limit) => visible(el) ? el.innerText.trim().slice(0, limit) : '';
        const elements = [...document.querySelectorAll(selector)].filter(visible);
        return { elements, view: {
            screen: text(modal?.querySelector('h2') || document.querySelector('.screen-title'), 200),
            status: text(document.querySelector('#status-bar'), 500),
            notice: text(document.querySelector('#action-notice'), 500),
            content: text(modal?.querySelector('#reference-body') || document.querySelector('#content'), 4000) || text(document.querySelector('#connecting'), 4000),
            controls: elements.map((el, i) => ({
                ref: i + 1,
                kind: el.getAttribute('role') || (el.matches('.card') ? 'card' : el.matches('.enemy') ? 'enemy' : el.tagName.toLowerCase()),
                label: compact(el.getAttribute('aria-label') || [...(el.labels ?? [])].map(label => label.innerText).join(' ') || el.innerText || el.title || el.placeholder).slice(0, 600),
                enabled: !el.matches(':disabled, [aria-disabled=true], .disabled, .card.unplayable, .hand .card:not(.playable), .enemy:not(.targetable)'),
                selected: el.matches('[aria-selected=true], [aria-pressed=true], .selected, .active, .mine'),
                ...(el.matches('input:not([type=password]), textarea, select') ? { value: el.value } : {}),
            })),
        } };
    }, controls);
    try {
        const view = await raw.getProperty('view');
        const snapshot = await view.jsonValue();
        await view.dispose();
        return { snapshot, elements: refs ? await raw.getProperty('elements') : null };
    } finally { await raw.dispose(); }
}

export async function openPhone(browser, url, configureFixture) {
    const context = await browser.newContext({ ...devices['Pixel 7'], acceptDownloads: false });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => {
        errors.push(error.message.slice(0, 500));
        if (errors.length > 15) errors.shift();
    });
    // Dialogs default to dismissal. An explicit intent applies only during that input.
    let dialogIntent;
    let dialogs = [];
    page.on('dialog', async dialog => {
        dialogs.push(dialog.message().slice(0, 300));
        try { await (dialogIntent === 'accept' ? dialog.accept() : dialog.dismiss()); }
        catch { /* Page closed while dismissing. */ }
    });
    await configureFixture?.(page);
    try { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 10000 }); }
    catch (error) { await context.close(); throw error; }
    let revision = 0;
    let current;
    let fingerprint;
    let busy = false;

    async function observe() {
        const next = await readDom(page, true);
        const key = JSON.stringify(next.snapshot);
        if (key !== fingerprint) revision++;
        fingerprint = key;
        await current?.elements.dispose();
        current = next;
        return { revision, ...next.snapshot, errors: [...errors] };
    }

    return { context, page, async execute(request) {
        if (busy) return { status: 'busy' };
        busy = true;
        try {
            const view = await observe();
            if (request.op === 'observe') return { status: 'ok', view };
            if (request.op === 'wait') {
                const until = Date.now() + (request.timeout ?? 15) * 1000;
                let latest = view;
                while (latest.revision <= request.revision && Date.now() < until) {
                    await new Promise(resolve => setTimeout(resolve, 200));
                    latest = await observe();
                }
                return { status: latest.revision > request.revision ? 'changed' : 'waiting', view: latest };
            }
            if (request.revision !== view.revision) return { status: 'stale', view };
            const control = view.controls.find(item => item.ref === request.ref);
            if (!control?.enabled) return { status: 'unavailable', view };
            const handle = (await current.elements.getProperty(String(request.ref - 1))).asElement();
            if (!handle) return { status: 'stale', view };
            try {
                dialogIntent = request.dialog;
                dialogs = [];
                if (request.op === 'fill' && ['input', 'textarea'].includes(control.kind))
                    await handle.fill(request.text, { timeout: 3000 });
                else if (request.op === 'tap') await handle.tap({ timeout: 3000 });
                else if (request.op === 'click') await handle.click({ timeout: 3000 });
                else return { status: 'unavailable', view };
                return { status: 'input_sent', dialogs, view: await observe() };
            } catch (error) {
                // Don't retry: a reported input failure isn't proof that no event fired.
                return { status: 'input_unverified', message: String(error.message).slice(0, 600), view: await observe() };
            } finally {
                dialogIntent = undefined;
                await handle.dispose();
            }
        } finally { busy = false; }
    } };
}

export { chromium };
