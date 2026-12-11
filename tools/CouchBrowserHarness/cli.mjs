import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium, openPhone } from './browser.mjs';

const { values: args, positionals: [op] } = parseArgs({ allowPositionals: true, options: {
    run: { type: 'string' }, players: { type: 'string', default: '2' }, slot: { type: 'string' }, port: { type: 'string', default: '8080' },
    revision: { type: 'string' }, ref: { type: 'string' }, text: { type: 'string' },
    timeout: { type: 'string', default: '15' }, budget: { type: 'string', default: '3600' }, dialog: { type: 'string' },
} });
if (!args.run || !['serve', 'observe', 'wait', 'click', 'tap', 'fill'].includes(op))
    throw new Error('Usage: cli.mjs serve --run NEW_DIR [--players 2] | observe|wait|click|tap|fill --run DIR --slot N [--revision N] [--ref N]');
const dir = resolve(args.run);
const socketPath = slot => join(dir, `phone-${slot}.sock`);
if (Buffer.byteLength(socketPath(4)) > 100) throw new Error('Use a shorter local artifact path');
function integer(value, min, max, name) {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`Invalid ${name}`);
    return n;
}

function validate(request) {
    if (!['observe', 'wait', 'click', 'tap', 'fill'].includes(request.op)) throw new Error('Unsupported operation');
    if (request.op !== 'observe') integer(request.revision, 1, Number.MAX_SAFE_INTEGER, 'revision');
    if (request.op === 'wait') integer(request.timeout, 1, 45, 'timeout');
    if (['click', 'tap', 'fill'].includes(request.op)) integer(request.ref, 1, 10000, 'ref');
    if (request.op === 'fill' && (typeof request.text !== 'string' || request.text.length > 120)) throw new Error('Supply text (max 120 characters)');
    if (request.dialog !== undefined && !['accept', 'dismiss'].includes(request.dialog)) throw new Error('Invalid dialog intent');
}

async function serve() {
    const players = integer(args.players, 2, 4, 'players');
    const budget = integer(args.budget, 1, 14400, 'budget');
    const port = integer(args.port, 1, 65535, 'port');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, 'run.lock'), '', { flag: 'wx', mode: 0o600 });
    const browser = await chromium.launch();
    const peers = [];
    const servers = [];
    const connections = new Set();
    let stop;
    const stopping = new Promise(resolve => { stop = resolve; });
    const timer = setTimeout(stop, budget * 1000);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    browser.on('disconnected', stop);
    try {
        // The first context connects before the others so the real lobby assigns its host normally.
        for (let slot = 0; slot < players; slot++) {
            const phone = await openPhone(browser, `http://localhost:${port}/`);
            peers.push(phone);
            if (slot === 0) await phone.page.locator('.couch-lobby, .screen-title').first().waitFor({ timeout: 10000 });
            const server = createServer(connection => {
                connections.add(connection);
                connection.setEncoding('utf8');
                connection.on('close', () => connections.delete(connection));
                connection.on('error', () => {});
                let data = '';
                connection.on('data', async chunk => {
                    data += chunk;
                    if (data.length > 8192) return connection.destroy();
                    if (!data.includes('\n')) return;
                    connection.pause();
                    let reply;
                    try {
                        const request = JSON.parse(data.split('\n')[0]);
                        validate(request);
                        reply = await phone.execute(request);
                        await appendFile(join(dir, `phone-${slot}.jsonl`), JSON.stringify({ at: new Date(), op: request.op,
                            revision: request.revision, ref: request.ref, ...reply }) + '\n', { mode: 0o600 });
                    } catch (error) { reply = { status: 'error', message: String(error.message).slice(0, 600) }; }
                    connection.end(JSON.stringify(reply) + '\n');
                });
            });
            await new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(socketPath(slot), resolve);
            });
            servers.push(server);
        }
        console.log(JSON.stringify({ status: 'ready', players, run: dir }));
        await stopping;
    } finally {
        clearTimeout(timer);
        for (const connection of connections) connection.destroy();
        for (const server of servers) server.close();
        await Promise.allSettled(peers.map(phone => phone.context.close()));
        await browser.close();
    }
}

async function client() {
    const slot = integer(args.slot, 0, 3, 'slot');
    const request = { op, revision: Number(args.revision), ref: Number(args.ref), text: args.text,
        timeout: Number(args.timeout), dialog: args.dialog };
    validate(request);
    await new Promise((resolve, reject) => {
        const connection = createConnection(socketPath(slot));
        connection.setEncoding('utf8');
        connection.setTimeout(55000, () => connection.destroy(new Error('No browser reply; inspect before retrying')));
        connection.on('connect', () => connection.write(JSON.stringify(request) + '\n'));
        connection.on('data', chunk => process.stdout.write(chunk));
        connection.on('error', reject);
        connection.on('end', resolve);
    });
}

if (op === 'serve') await serve();
else await client();
