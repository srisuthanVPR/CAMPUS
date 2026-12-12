const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const net = require('node:net');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');

const mongoPort = process.env.TEST_MONGODB_PORT || '27017';
assert.match(mongoPort, /^\d+$/);
const mongoUri = `mongodb://127.0.0.1:${mongoPort}/campus_ci_${randomUUID().replaceAll('-', '')}`;
const root = path.resolve(__dirname, '..');
let database;
let server;
let serverClosed;
let origin;
let serverLog = '';

before(async () => {
    database = mongoose.createConnection(mongoUri, { serverSelectionTimeoutMS: 5000 });
    await database.asPromise();

    const listener = net.createServer();
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const { port } = listener.address();
    await new Promise(resolve => listener.close(resolve));
    origin = `http://127.0.0.1:${port}`;

    server = spawn(process.execPath, ['server.js'], {
        cwd: root,
        env: {
            ...process.env,
            NODE_ENV: 'test',
            PORT: String(port),
            MONGODB_URI: mongoUri,
            JWT_SECRET: randomBytes(32).toString('hex'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    serverClosed = new Promise(resolve => server.once('close', resolve));
    server.on('error', error => { serverLog += error.message; });
    for (const stream of [server.stdout, server.stderr]) {
        stream.on('data', chunk => { serverLog += chunk; });
    }

    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && server.exitCode === null) {
        if (await database.collection('challenges').countDocuments() > 0) return;
        await delay(100);
    }
    assert.fail(`The app did not finish seeding its test database.\n${serverLog}`);
});

after(async () => {
    if (server) {
        server.kill();
        await serverClosed;
    }
    if (database) {
        try {
            if (database.readyState === 1) await database.dropDatabase();
        } finally {
            await database.close();
        }
    }
});

async function request(url, expectedStatus, { method = 'GET', token, body } = {}) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(origin + url, {
        method,
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, expectedStatus, `${method} ${url}`);
    return response;
}

async function loginAs(role) {
    const username = `ci-${role}`;
    const password = randomBytes(24).toString('hex');
    await database.collection('users').insertOne({
        username,
        password: await bcrypt.hash(password, 10),
        role,
        name: `CI ${role}`,
        email: `${username}@campus.example`,
        isActive: true,
    });
    const response = await request('/api/auth/login', 200, {
        method: 'POST',
        body: { username, password },
    });
    const login = await response.json();
    assert.equal(login.user.role, role);
    assert.ok(login.token);
    return login.token;
}

test('serves the dashboard and reports API health', async () => {
    const page = await request('/', 200);
    assert.match(await page.text(), /Campus Sustainability Dashboard/);
    const health = await request('/api/health', 200);
    assert.equal((await health.json()).status, 'OK');
});

test('lists seeded events and challenges from MongoDB', async () => {
    for (const collection of ['events', 'challenges']) {
        const response = await request(`/api/${collection}`, 200);
        const data = await response.json();
        assert.equal(data.success, true);
        assert.ok(Array.isArray(data[collection]) && data[collection].length > 0);
    }
});

test('enforces authentication and admin permissions for event management', async () => {
    await request('/api/auth/profile', 401);
    await request('/api/auth/login', 401, {
        method: 'POST',
        body: { username: 'missing-user', password: randomBytes(16).toString('hex') },
    });
    const student = await loginAs('student');
    const admin = await loginAs('admin');
    const profile = await request('/api/auth/profile', 200, { token: student });
    assert.equal((await profile.json()).user.username, 'ci-student');

    const body = {
        name: 'Campus CI workshop',
        type: 'workshop',
        date: new Date().toISOString(),
        time: '10:00',
        location: 'Campus hall',
        description: 'Integration test event',
    };
    await request('/api/events', 403, { method: 'POST', token: student, body });
    await request('/api/events', 400, { method: 'POST', token: admin, body: {} });
    const created = await request('/api/events', 201, { method: 'POST', token: admin, body });
    const { event } = await created.json();
    assert.equal(event.name, body.name);
    assert.equal(event.createdBy.username, 'ci-admin');
    const eventUrl = `/api/events/${event._id}`;
    const update = await request(eventUrl, 200, { method: 'PUT', token: admin, body: { attendees: 3 } });
    assert.equal((await update.json()).event.attendees, 3);
    await request(eventUrl, 200, { method: 'DELETE', token: admin });
    const list = await request('/api/events', 200);
    assert.ok(!(await list.json()).events.some(item => item._id === event._id));
});
