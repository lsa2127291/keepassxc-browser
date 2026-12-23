'use strict';

// AC-012/013. Run the real content scripts in isolated Chromium documents.
// This tests native gesture/submit timing, not the worker or a desktop write.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('@playwright/test');

const extension = path.resolve(__dirname, '../../keepassxc-browser');
let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

class Registration {
    static async open(t, options = {}) {
        const page = await browser.newPage();
        const errors = [];
        page.on('pageerror', () => errors.push(1));
        t.after(async () => {
            await page.close();
            assert.equal(errors.length, 0);
        });
        await page.route('**/*', route => route.request().resourceType() === 'document'
            ? route.fulfill({ contentType: 'text/html', body: `<!doctype html><form>
                <input aria-label="Account" autocomplete="username">
                <input aria-label="Password" type="password" autocomplete="new-password">
                <input aria-label="Repeat" type="password" autocomplete="new-password">
                <button><span>Register</span></button>
            </form>` })
            : route.fulfill({ contentType: 'text/css', body: '' }));
        await page.goto('https://registration.test/join');
        await page.evaluate(config => {
            // Expose the fixture shadow roots to Playwright role locators only.
            const attach = Element.prototype.attachShadow;
            Element.prototype.attachShadow = function() {
                return attach.call(this, { mode: 'open' });
            };

            const form = document.forms[0];
            const [ account, password, repeat ] = form.elements;
            window.stats = { submits: 0, actions: [], beforeClear: 0, minimal: false, sameOperation: true };
            window.prepare = () => {
                account.value = crypto.randomUUID();
                password.value = crypto.randomUUID();
                repeat.value = password.value;
            };
            window.prepare();

            // This page listener is installed first. It erases fields immediately.
            form.addEventListener('submit', event => {
                event.preventDefault();
                stats.submits++;
                if (stats.actions.at(-1) === 'pending_submit') {
                    stats.beforeClear++;
                }
                form.reset();
            });

            let id;
            window.browser = {
                runtime: {
                    id: 'fixture',
                    getURL: file => new URL(file, location.href).href,
                    onMessage: { addListener: handler => { window.receive = handler; } },
                    sendMessage({ action, args }) {
                        if (action === 'load_settings') {
                            return { showLoginNotifications: true, sitePreferences: [] };
                        }
                        if (action === 'is_firefox') {
                            return false;
                        }
                        if (action === 'get_status') {
                            // Hold desktop initialization until the document is gone.
                            window.ready = true;
                            return new Promise(() => {});
                        }
                        stats.actions.push(action === 'pending_banner' ? args.choice : action);
                        if (action === 'pending_submit') {
                            id = args.id;
                            const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
                            stats.minimal = Object.keys(args).sort().join() === 'formId,id,kind,password,username' &&
                                args.kind === 'register' && uuid.test(args.formId) && uuid.test(id) &&
                                new Set([ id, args.formId, account.value, password.value ]).size === 4 &&
                                Boolean(id && account.value && password.value) &&
                                args.username === account.value && args.password === password.value;
                            if (config.pause) {
                                return new Promise(resolve => { window.release = resolve; });
                            }
                            return { accepted: !config.rejected, banner: config.banner };
                        }
                        if (action === 'pending_banner') {
                            stats.sameOperation &&= Boolean(id) && id === args.id &&
                                Object.keys(args).sort().join() === 'choice,id';
                            if (config.delayShown && args.choice === 'shown') {
                                return new Promise(resolve => { window.release = resolve; });
                            }
                            if (config.transferred && args.choice === 'shown') {
                                return { ok: false };
                            }
                            return { ok: true, name: 'Fixture', fingerprint: '0123' };
                        }
                    }
                }
            };
            window.hide = () => window.receive({ action: 'pending_hide', args: { id } }, { id: 'fixture' });
        }, options);
        for (const file of [ 'common/global', 'content/ui', 'content/banner', 'content/form', 'content/keepassxc-browser' ]) {
            await page.addScriptTag({ path: path.join(extension, file + '.js') });
        }
        await page.waitForFunction(() => window.ready);
        // Mirror the upstream handlers, including the duplicate click callback.
        await page.evaluate(() => {
            const form = document.forms[0];
            form.addEventListener('submit', kpxcForm.onSubmit);
            form.querySelector('button').addEventListener('click', kpxcForm.onSubmit);
        });
        return new Registration(page);
    }

    constructor(page) {
        this.page = page;
        this.submit = page.getByRole('button', { name: 'Register' });
        this.add = page.getByRole('button', { name: '确认新增' });
        this.checked = page.getByRole('checkbox');
        this.alert = page.getByRole('alert');
    }

    stats() {
        return this.page.evaluate(() => window.stats);
    }
}

for (const way of [ 'click', 'Enter' ]) {
    test('AC-012 ' + way + ' hands off once before clearing, without waiting for the worker', async t => {
        const form = await Registration.open(t, { pause: true });
        if (way === 'click') {
            await form.submit.click();
        } else {
            await form.page.getByLabel('Repeat').press('Enter');
        }
        assert.deepEqual(await form.stats(), {
            submits: 1, actions: [ 'pending_submit' ], beforeClear: 1, minimal: true, sameOperation: true
        });
        await form.page.evaluate(() => release({ accepted: true, banner: false }));
        assert.equal(await form.add.count(), 0);
    });
}

test('AC-012 input, cancelled button and scripted submit do not enter either flow', async t => {
    const form = await Registration.open(t);
    assert.deepEqual((await form.stats()).actions, []);
    await form.page.evaluate(() => {
        const target = document.forms[0];
        const button = target.querySelector('button');
        target.requestSubmit(button);
        button.click();
        target.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
        window.prepare();
        button.addEventListener('click', e => e.preventDefault());
    });
    await form.submit.click();
    assert.equal((await form.stats()).submits, 3);
    assert.deepEqual((await form.stats()).actions, []);
});

test('AC-012 mismatch and ambiguous fields report anonymous failure, never block the page', async t => {
    const form = await Registration.open(t);
    await form.page.evaluate(() => { document.forms[0].elements[2].value = crypto.randomUUID(); });
    await form.submit.click();
    assert.match(await form.alert.textContent(), /两次输入的密码不一致/);
    await form.page.evaluate(() => {
        prepare();
        document.forms[0].elements[2].autocomplete = 'one-time-code';
    });
    await form.submit.click();
    const stats = await form.stats();
    assert.equal(stats.submits, 2);
    assert.deepEqual(stats.actions, [ 'pending_error', 'pending_error' ]);
    assert.match(await form.alert.textContent(), /本次未暂存/);
});

test('AC-012 ignored settings and unauthorized frames leave both routes empty', async t => {
    const form = await Registration.open(t);
    for (const rule of [ 'ignoreNormal', 'ignoreFull', 'off', 'denied' ]) {
        await form.page.evaluate(rule => {
            prepare();
            kpxc.settings.sitePreferences = [ { url: location.origin + '/*', ignore: rule } ];
            kpxc.settings.showLoginNotifications = rule !== 'off';
            kpxcForm.frameAllowed = rule !== 'denied';
        }, rule);
        await form.submit.click();
    }
    assert.equal((await form.stats()).submits, 4);
    assert.deepEqual((await form.stats()).actions, []);
    assert.equal(await form.alert.count(), 0);
});

test('AC-010 rejected handoff warns locally and offers no confirmation', async t => {
    const form = await Registration.open(t, { rejected: true, banner: true });
    await form.submit.click();
    assert.match(await form.alert.textContent(), /本次未暂存/);
    assert.deepEqual((await form.stats()).actions, [ 'pending_submit' ]);
    assert.equal(await form.add.count(), 0);
});

test('AC-013 normal prompt requires both verification and a trusted explicit decision', async t => {
    const form = await Registration.open(t, { banner: true });
    await form.submit.click();
    assert.equal(await form.add.count(), 1);
    assert.equal(await form.add.isDisabled(), true);
    await form.checked.check();
    await form.add.evaluate(button => button.click());
    assert.deepEqual((await form.stats()).actions, [ 'pending_submit', 'shown' ]);
    await form.add.click();
    assert.equal(await form.add.count(), 0);
    const stats = await form.stats();
    assert.equal(stats.sameOperation, true);
    assert.deepEqual(stats.actions, [ 'pending_submit', 'shown', 'add' ]);
});

test('AC-013 disconnect revokes the prompt even before shown returns', async t => {
    const form = await Registration.open(t, { banner: true, delayShown: true });
    await form.submit.click();
    await form.page.evaluate(async () => {
        await hide();
        release({ ok: true, name: 'Fixture', fingerprint: '0123' });
    });
    assert.deepEqual((await form.stats()).actions, [ 'pending_submit', 'shown' ]);
    assert.equal(await form.add.count(), 0);
});

test('AC-020 a match or transfer during shown opens no prompt and sends no duplicate command', async t => {
    const form = await Registration.open(t, { banner: true, transferred: true });
    await form.submit.click();
    assert.deepEqual((await form.stats()).actions, [ 'pending_submit', 'shown' ]);
    assert.equal(await form.add.count(), 0);
});

test('AC-013 disconnect removes a visible prompt, SPA removal transfers it once', async t => {
    const form = await Registration.open(t, { banner: true });
    await form.submit.click();
    await form.checked.check();
    await form.page.evaluate(() => hide());
    assert.equal(await form.add.count(), 0);
    await form.page.evaluate(() => prepare());
    await form.submit.click();
    await form.page.evaluate(() => kpxcBanner.registration.wrapper.remove());
    assert.deepEqual((await form.stats()).actions, [ 'pending_submit', 'shown', 'pending_submit', 'shown', 'defer' ]);
    assert.equal(await form.add.count(), 0);
});
