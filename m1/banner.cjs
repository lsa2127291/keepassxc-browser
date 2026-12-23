'use strict';

const { wait, stablePoint } = require('./browser.cjs');

// Inspect only the isolated fixture's loaded extension. The production prompt
// keeps its closed shadow root. No script invokes its handlers or sets fields.
async function originalPrompt(lab, page) {
    const cdp = await lab.context.newCDPSession(page);
    async function controls() {
        const { nodes } = await cdp.send('DOM.getFlattenedDocument', { depth: -1, pierce: true });
        const prompts = nodes.filter(n => n.attributes?.includes('kpxc-banner-container'));
        if (!prompts.length) return null;
        const [prompt] = prompts;
        if (prompts.length !== 1 || !nodes.some(n => n.shadowRoots?.some(
            root => root.nodeId === prompt.parentId && root.shadowRootType === 'closed'))) {
            throw Error('Expected one closed registration prompt');
        }
        const group = nodes.find(n => n.parentId === prompt.nodeId && n.attributes?.includes('banner-buttons'));
        const children = nodes.filter(n => n.parentId === group?.nodeId);
        const label = children.find(n => n.nodeName === 'LABEL');
        const checkbox = nodes.find(n => n.parentId === label?.nodeId &&
            n.nodeName === 'INPUT' && n.attributes.includes('checkbox'));
        const button = text => children.find(n => n.nodeName === 'BUTTON' &&
            nodes.some(child => child.parentId === n.nodeId && child.nodeValue === text));
        return { checkbox, add: button('确认新增'), discard: button('放弃'), defer: button('稍后核对') };
    }

    async function click(key, twice = false) {
        let point;
        await wait(async () => {
            const control = (await controls())?.[key];
            if (!control || control.attributes.includes('disabled')) return false;
            const { nodeId } = control;
            await cdp.send('DOM.scrollIntoViewIfNeeded', { nodeId });
            const { object } = await cdp.send('DOM.resolveNode', { nodeId });
            const stable = await stablePoint(cdp, object);
            if (!stable) return false;
            const { model: { border } } = await cdp.send('DOM.getBoxModel', { nodeId });
            point = { x: Math.round((border[0] + border[4]) / 2), y: Math.round((border[1] + border[5]) / 2) };
            if (point.x !== Math.round(stable.x) || point.y !== Math.round(stable.y)) return false;
            const hit = await cdp.send('DOM.getNodeForLocation', point);
            return hit.backendNodeId === control.backendNodeId;
        });
        if (twice) await page.mouse.dblclick(point.x, point.y);
        else await page.mouse.click(point.x, point.y);
    }

    try {
        await cdp.send('DOM.enable');
        await wait(async () => {
            const view = await controls();
            return !!(view?.checkbox && view.add?.attributes.includes('disabled') && view.discard && view.defer);
        });
    } catch (error) {
        await cdp.detach();
        throw error;
    }
    return {
        async add() {
            await click('checkbox');
            await click('add', true);
        },
        discard: () => click('discard'),
        defer: () => click('defer'),
        async gone() {
            try {
                await wait(async () => (await controls()) === null);
            } finally {
                await cdp.detach();
            }
        }
    };
}

module.exports = { originalPrompt };
